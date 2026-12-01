'use client';

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useUser } from '@/contexts/UserContext';
import { countUnreadChats, type InboxItem } from './notificationFeed';

const chatEndpoint = '/api/notifications?scope=dispatch-chat';
const emptyItems: InboxItem[] = [];

type ChatState = {
  userId?: string;
  items: InboxItem[];
  persist: (ids: string[], orderId?: string) => Promise<void>;
};
const emptyState: ChatState = { items: emptyItems, persist: async () => {} };
const ChatContext = createContext<ChatState>(emptyState);

export function DispatchChatUnreadProvider({ children }: { children: ReactNode }) {
  const { user } = useUser();
  const userId = user?.id;
  const [snapshot, setSnapshot] = useState<{ userId: string; items: InboxItem[] }>();
  const sequence = useRef(0);
  const lastDelivery = useRef<string | undefined>(undefined);

  const refresh = useCallback(async () => {
    if (!userId || document.hidden) return;
    const version = ++sequence.current;
    try {
      const res = await fetch(chatEndpoint + '&deliveries=1', { cache: 'no-store' });
      if (!res.ok) return;
      const { data } = await res.json();
      if (version === sequence.current && data.userId === userId) {
        if (typeof data.deliverySignal === 'string' && lastDelivery.current !== data.deliverySignal) {
          lastDelivery.current = data.deliverySignal;
          window.dispatchEvent(new Event('dispatchDeliveriesChanged'));
        }
        setSnapshot({ userId, items: data.items });
      }
    } catch { /* Retain unread indicators until the next successful poll. */ }
  }, [userId]);

  useEffect(() => {
    if (!userId) return;
    let disposed = false;
    let timer: number;
    const poll = async () => {
      await refresh();
      if (!disposed) timer = window.setTimeout(poll, 5000);
    };
    void poll();
    window.addEventListener('focus', refresh);
    window.addEventListener('dispatchOrdersChanged', refresh);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      ++sequence.current;
      lastDelivery.current = undefined;
      disposed = true;
      clearTimeout(timer);
      window.removeEventListener('focus', refresh);
      window.removeEventListener('dispatchOrdersChanged', refresh);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [userId, refresh]);

  const persist = useCallback(async (ids: string[], orderId?: string) => {
    if (!userId) return;
    for (let offset = 0; offset < ids.length; offset += 200) {
      const batch = ids.slice(offset, offset + 200);
      const res = await fetch(chatEndpoint, {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(orderId ? { orderId, messageIds: batch } : { keys: batch }),
      });
      if (!res.ok) throw new Error('已读状态保存失败');
      const { keys } = await res.json();
      const read = new Set<string>(keys);
      ++sequence.current;
      if (read.size) window.dispatchEvent(new Event('dispatchChatRead'));
      setSnapshot(old => old?.userId === userId ? { userId, items: old.items.filter(item => !read.has(item.key)) } : old);
    }
  }, [userId]);

  const state = useMemo(() => ({ userId: snapshot?.userId, items: snapshot?.items ?? emptyItems, persist }), [snapshot, persist]);
  return <ChatContext.Provider value={state}>{children}</ChatContext.Provider>;
}

export function useDispatchChatUnread(userId?: string) {
  const state = useContext(ChatContext);
  const loaded = !!userId && state.userId === userId;
  const items = loaded ? state.items : emptyItems;
  const unreadByOrder = useMemo(() => countUnreadChats(items), [items]);
  const observed = useMemo(() => new Map<string, Set<string>>(), [userId]);
  const markRendered = useCallback((orderId: string, messageIds: string[]) => {
    if (!userId || document.hidden) return;
    const seen = observed.get(orderId) ?? new Set<string>();
    observed.set(orderId, seen);
    const fresh = messageIds.filter(id => !seen.has(id));
    if (!fresh.length) return;
    fresh.forEach(id => seen.add(id));
    // Persist directly even if the conversation arrived before the unread poll.
    void state.persist(fresh, orderId).catch(() => fresh.forEach(id => seen.delete(id)));
  }, [userId, observed, state.persist]);
  return { items, loaded, unreadByOrder, markRendered, markRead: state.persist };
}
