'use client';

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useUser } from '@/contexts/UserContext';
import { usePathname } from 'next/navigation';
import { countUnreadChats, isActiveNotification, type InboxItem } from './notificationFeed';

const endpoint = '/api/notifications?scope=active';
const chatEndpoint = '/api/notifications?scope=dispatch-chat';
const emptyItems: InboxItem[] = [];
const changeEvents = ['marketPendingChanged', 'supportTicketsChanged', 'dispatchOrdersChanged'];
type Feed = {
  items: InboxItem[]; loaded: boolean; warning: string; now: number;
  refresh: () => void;
  ignore: (keys: string[]) => Promise<void>;
  markRead: (ids: string[], orderId?: string) => Promise<void>;
  markRendered: (orderId: string, messageIds: string[]) => void;
};
const FeedContext = createContext<Feed>({ items: emptyItems, loaded: false, warning: '', now: 0,
  refresh: () => {}, ignore: async () => {}, markRead: async () => {}, markRendered: () => {} });

function NotificationProvider({ userId, children }: { userId?: string; children: ReactNode }) {
  const [items, setItems] = useState<InboxItem[]>(emptyItems);
  const [loaded, setLoaded] = useState(false);
  const [warning, setWarning] = useState('');
  const [now, setNow] = useState(Date.now);
  const refreshRef = useRef<() => void>(() => {});
  const refresh = useCallback(() => refreshRef.current(), []);
  const ignored = useRef(new Set<string>());
  const receipts = useRef(new Set<string>());
  const notifier = useRef<BroadcastChannel | null>(null);
  const { refreshUser } = useUser();
  const quietPage = /^\/(home|market|profile|plugin)\/?$/.test(usePathname());
  const quiet = useRef(quietPage);
  const reschedule = useRef<() => void>(() => {});
  useEffect(() => {
    quiet.current = quietPage;
    reschedule.current();
  }, [quietPage]);
  useEffect(() => {
    if (!userId) return;
    let disposed = false, polling = false, dirty = false;
    let controller: AbortController | undefined;
    let timer: number | undefined;
    let lastRead = 0;
    let tag: string | null = null;
    let idle = false;
    let hasDeadline = false;
    let deliveryKeys: string | undefined;
    const channel = typeof BroadcastChannel === 'undefined' ? null : new BroadcastChannel('zaomeng-inbox-' + userId);
    notifier.current = channel;

    // Keep in-flight requests and the ETag across navigation, changing only the next poll time.
    function schedule() {
      if (disposed || document.hidden || polling) return;
      window.clearTimeout(timer);
      const interval = idle && quiet.current ? 30000 : 10000;
      timer = window.setTimeout(poll, dirty ? 25 : Math.max(0, lastRead + interval - Date.now()));
    }

    async function poll() {
      if (disposed || document.hidden || polling) return;
      window.clearTimeout(timer);
      polling = true;
      dirty = false;
      controller = new AbortController();
      try {
        const response = await fetch(endpoint, { cache:'no-store', signal:controller.signal,
          headers: tag ? {'If-None-Match':tag} : undefined });
        if (disposed) return;
        if (response.status === 304 && tag) { setWarning(''); return; }
        tag = null;
        idle = false;
        if (response.status === 401) { setItems(emptyItems); void refreshUser(); return; }
        if (!response.ok) throw new Error();
        const { data } = await response.json();
        if (disposed) return;
        if (data.userId !== userId) { setItems(emptyItems); void refreshUser(); return; }
        if (!Array.isArray(data.items)) throw new Error();
        if (!data.partial) tag = response.headers.get('ETag');
        const incoming = (data.items as InboxItem[]).filter(item => !ignored.current.has(item.key))
          .map(item => receipts.current.has(item.key) ? { ...item, read:true } : item)
          .filter(isActiveNotification);
        idle = !data.partial && !incoming.length;
        hasDeadline = incoming.some(item => item.actionable && item.deadline);
        setItems(incoming);
        setWarning(data.partial ? '部分通知暂时无法加载' : '');
        if (!data.partial) {
          const keys = incoming.filter(item => item.reviewDelivery && !item.handled).map(item => item.key).sort().join(',');
          if (deliveryKeys !== undefined && deliveryKeys !== keys) window.dispatchEvent(new Event('dispatchDeliveriesChanged'));
          deliveryKeys = keys;
        }
      } catch {
        idle = false;
        if (!disposed && !controller.signal.aborted) setWarning('通知暂时无法加载');
      } finally {
        polling = false;
        if (!disposed) {
          lastRead = Date.now();
          if (hasDeadline) setNow(lastRead);
          setLoaded(true);
          schedule();
        }
      }
    }
    const request = () => {
      if (document.hidden) return;
      dirty = true;
      schedule();
    };
    const resume = () => { if (!document.hidden && !polling && Date.now() - lastRead > 750) request(); };
    const visibility = () => { if (document.hidden) window.clearTimeout(timer); else if (!polling) request(); };
    const changed = () => { request(); channel?.postMessage('changed'); };
    const storageChanged = (event: StorageEvent) => {
      if (event.key !== 'user') return;
      let cachedId: string | undefined;
      try { cachedId = JSON.parse(event.newValue || 'null')?.id; } catch { /* Verify an invalid cache with the server. */ }
      if (cachedId !== userId) { tag = null; setItems(emptyItems); void refreshUser(); }
    };
    refreshRef.current = request;
    reschedule.current = schedule;
    if (channel) channel.onmessage = request;
    void poll();
    window.addEventListener('focus', resume);
    window.addEventListener('storage', storageChanged);
    document.addEventListener('visibilitychange', visibility);
    for (const name of changeEvents) window.addEventListener(name, changed);
    return () => {
      disposed = true; controller?.abort(); window.clearTimeout(timer);
      reschedule.current = () => {};
      refreshRef.current = () => {}; channel?.close(); notifier.current = null;
      window.removeEventListener('focus', resume);
      window.removeEventListener('storage', storageChanged);
      document.removeEventListener('visibilitychange', visibility);
      for (const name of changeEvents) window.removeEventListener(name, changed);
    };
  }, [userId, refreshUser]);

  const markRead = useCallback(async (ids: string[], orderId?: string) => {
    if (!userId) return;
    for (let offset = 0; offset < ids.length; offset += 200) {
      const batch = ids.slice(offset, offset + 200);
      const response = await fetch(orderId ? chatEndpoint : endpoint, {
        method:'PATCH', headers:{ 'Content-Type':'application/json' }, keepalive:true,
        body: JSON.stringify(orderId ? { orderId, messageIds:batch } : { keys:batch }),
      });
      if (!response.ok) throw new Error('已读状态保存失败');
      const result = await response.json();
      if (!Array.isArray(result.keys)) throw new Error('已读状态保存失败');
      const saved = receipts.current;
      for (const key of result.keys) saved.add(key);
      setItems(current => current.map(item => saved.has(item.key) && !item.read ? { ...item, read:true } : item)
        .filter(isActiveNotification));
      while (saved.size > 2048) saved.delete(saved.values().next().value!);
      notifier.current?.postMessage('changed');
    }
  }, [userId]);

  // The order window and the review window may render the same conversation.
  // Share pending and saved receipts within this account, not across logins.
  const observed = useRef(new Set<string>());
  const markRendered = useCallback((orderId: string, messageIds: string[]) => {
    if (!userId || document.hidden) return;
    const seen = observed.current;
    const key = (id:string) => JSON.stringify([orderId,id]);
    const fresh = messageIds.filter(id => !seen.has(key(id)));
    if (!fresh.length) return;
    fresh.forEach(id => seen.add(key(id)));
    while (seen.size > 2048) seen.delete(seen.values().next().value!);
    void markRead(fresh, orderId).catch(() => fresh.forEach(id => seen.delete(key(id))));
  }, [userId, markRead]);

  const ignore = useCallback(async (keys: string[]) => {
    for (let offset = 0; offset < keys.length; offset += 200) {
      const batch = keys.slice(offset, offset + 200);
      const response = await fetch(endpoint, { method: 'PATCH', headers: { 'Content-Type':'application/json' },
        body: JSON.stringify({ keys: batch, action: 'ignore' }) });
      if (!response.ok) throw new Error();
      const result = await response.json();
      if (!Array.isArray(result.keys)) throw new Error();
      for (const key of result.keys) ignored.current.add(key);
      setItems(current => current.filter(item => !ignored.current.has(item.key)));
      notifier.current?.postMessage('changed');
      refresh();
    }
  }, [refresh]);
  const feed = useMemo(() => ({ items, loaded, now, warning, refresh, markRead, markRendered, ignore }), [items, loaded, now, warning, refresh, markRead, markRendered, ignore]);
  return <FeedContext.Provider value={feed}>{children}</FeedContext.Provider>;
}

export function DispatchChatUnreadProvider({ children }: { children: ReactNode }) {
  const { user, isLoading } = useUser();
  // Keep pressed links mounted across the first session check. Later identity changes
  // must reset the entire account subtree before it can render the previous user's data.
  const [initialId, setInitialId] = useState<string | null>();
  const id = user?.id ?? null;
  if (initialId === undefined && !isLoading) setInitialId(id);
  const scope = initialId === undefined || initialId === id ? 'initial' : id === null ? 'guest' : `member:${id}`;
  return <NotificationProvider key={scope} userId={user?.id}>{children}</NotificationProvider>;
}

export function useNotificationInbox() { return useContext(FeedContext); }

export function useDispatchChatUnread(userId?: string) {
  const {items: inbox, loaded: ready, markRead, markRendered} = useNotificationInbox();
  const loaded = !!userId && ready;
  const items = useMemo(() => loaded ? inbox.filter(item => item.chat && !item.read) : emptyItems, [inbox, loaded]);
  const unreadByOrder = useMemo(() => countUnreadChats(items), [items]);
  return { items, loaded, unreadByOrder, markRendered, markRead };
}
