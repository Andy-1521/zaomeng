'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { getNotificationPanelClassName } from '@/lib/notificationPanelClassName';
import { useUser } from '@/contexts/UserContext';
import { useDispatchChatUnread } from '@/lib/useDispatchChatUnread';
import { sortFeed, notificationTime, type InboxItem } from '@/lib/notificationFeed';
import { showToast } from '@/lib/toast';

const sourceLabel: Record<InboxItem['kind'], string> = { wallet: '钱包', market: '图市', support: '反馈', dispatch: '派单', 'admin-market': '图市管理', 'admin-support': '客服管理' };
const events = ['marketPendingChanged', 'supportTicketsChanged', 'dispatchOrdersChanged', 'dispatchChatRead', 'focus'];
type Filter = 'all' | 'todo' | 'unread';

export default function NotificationBell({ onOpen }: { onOpen: () => void }) {
  const { user } = useUser();
  const chat = useDispatchChatUnread(user?.id);
  const [baseItems, setItems] = useState<InboxItem[]>([]);
  const [open, setOpen] = useState(false);
  const [filter, setFilter] = useState<Filter>('all');
  const [loaded, setLoaded] = useState(false);
  const [warning, setWarning] = useState('');
  const [saving, setSaving] = useState(false);
  const seq = useRef(0);
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const refresh = useCallback(async () => {
    if (document.hidden) return;
    const stamp = ++seq.current;
    try {
      const res = await fetch('/api/notifications', { cache: 'no-store' });
      if (!res.ok) throw new Error();
      const { data } = await res.json();
      if (stamp !== seq.current || data.userId !== user?.id) return;
      setItems(data.items);
      setWarning(data.partial ? '部分通知暂时无法加载' : '');
    } catch { if (stamp === seq.current) setWarning('通知暂时无法加载'); }
    finally { if (stamp === seq.current) setLoaded(true); }
  }, [user?.id]);
  useEffect(() => {
    void refresh();
    const timer = window.setInterval(refresh, 60000);
    for (const name of events) window.addEventListener(name, refresh);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      ++seq.current;
      clearInterval(timer);
      for (const name of events) window.removeEventListener(name, refresh);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [refresh]);
  useEffect(() => {
    if (!open) return;
    const outside = (e: PointerEvent) => { if (!root.current?.contains(e.target as Node)) setOpen(false); };
    const escape = (e: KeyboardEvent) => { if (e.key === 'Escape') { setOpen(false); trigger.current?.focus(); } };
    document.addEventListener('pointerdown', outside);
    document.addEventListener('keydown', escape);
    return () => { document.removeEventListener('pointerdown', outside); document.removeEventListener('keydown', escape); };
  }, [open]);

  const items = chat.loaded ? sortFeed([
    ...baseItems.filter(item => !item.chat),
    ...baseItems.filter(item => item.chat && !chat.items.some(unread => unread.key === item.key)).map(item => ({ ...item, read: true })),
    ...chat.items,
  ]) : baseItems;

  async function markRead(selected: InboxItem[]) {
    if (!selected.length) return;
    setSaving(true);
    try {
      const chats = selected.filter(item => item.chat);
      if (chats.length) await chat.markRead(chats.map(item => item.key));
      const keys = selected.filter(item => !item.chat).map(item => item.key);
      if (!keys.length) return;
      const res = await fetch('/api/notifications', { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ keys }), keepalive: true });
      if (!res.ok) throw new Error();
      const data = await res.json();
      const saved = new Set<string>(data.keys);
      ++seq.current;
      setItems(old => old.map(item => saved.has(item.key) ? { ...item, read: true } : item));
      await refresh();
    } catch { showToast('已读状态保存失败，可稍后重试', 'error'); }
    finally { setSaving(false); }
  }

  const unread = items.filter(n => !n.read);
  const tasks = items.filter(n => n.actionable);
  const visible = filter === 'todo' ? tasks : filter === 'unread' ? unread : items;
  return <div className="relative" ref={root}>
    <button type="button" ref={trigger} aria-label={unread.length ? '通知，' + unread.length + ' 条未读' : '通知'} aria-expanded={open}
      onClick={() => { if (!open) { onOpen(); void refresh(); } setOpen(!open); }}
      className="relative grid h-9 w-9 place-items-center rounded-full border border-white/10 bg-white/[0.05] text-white/75 hover:bg-white/10">
      <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M18 9a6 6 0 0 0-12 0c0 4-1 5-3 8h18c-2-3-3-4-3-8ZM10 20a2.1 2.1 0 0 0 4 0"/></svg>
      {unread.length > 0 && <span className="absolute -right-1 -top-1 min-w-4 rounded-full bg-rose-400 px-1 text-[10px] font-bold leading-4 text-slate-950">{unread.length > 99 ? '99+' : unread.length}</span>}
    </button>
    {open && <section aria-label="通知中心" className={getNotificationPanelClassName()}>
      <header className="flex items-center justify-between px-4 pt-4"><h2 className="font-semibold">通知中心</h2><button disabled={saving || !unread.length} onClick={() => void markRead(unread)} className="text-xs text-cyan-200 disabled:text-white/30">全部已读</button></header>
      <div className="mt-3 flex gap-1 border-b border-white/10 px-3 pb-2">
        {([['all','全部',items.length],['todo','待处理',tasks.length],['unread','未读',unread.length]] as const).map(([key,label,count]) =>
          <button type="button" key={key} aria-pressed={filter === key} onClick={() => setFilter(key)} className={'rounded-lg px-2.5 py-1.5 text-xs ' + (filter === key ? 'bg-white/10 text-white' : 'text-white/55')}>{label} <span className="tabular-nums">{count}</span></button>)}
      </div>
      {warning && <div role="status" className="flex justify-between px-4 py-2 text-xs text-amber-200">{warning}<button onClick={() => void refresh()}>重试</button></div>}
      <div className="max-h-[min(55dvh,410px)] overflow-y-auto px-2">
        {!visible.length && (!warning || !loaded) && <p className="p-8 text-center text-sm text-white/55">{!loaded ? '正在加载通知…' : filter === 'todo' ? '没有待处理事项' : filter === 'unread' ? '未读消息已看完' : '暂无通知'}</p>}
        {visible.map(item => {
          const time = notificationTime(item.createdAt);
          return <a key={item.key} href={item.href}
            onClick={() => { if (!item.read && !item.chat) void markRead([item]); }}
            className="flex items-start gap-2 rounded-lg border-b border-white/[.06] px-2 py-3 hover:bg-white/[.06]">
            <span aria-hidden="true" className={'mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full ' + (item.read ? 'bg-transparent' : 'bg-cyan-300')} />
            <span className="min-w-0 flex-1"><span className="flex items-baseline justify-between gap-2 text-[11px] text-white/48"><span>{sourceLabel[item.kind]}{item.actionable ? ' · 待处理' : ''}</span>{!!time && <time dateTime={new Date(time).toISOString()}>{new Date(time).toLocaleString('zh-CN',{month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit',hour12:false})}</time>}</span>
            <span className={'mt-1 block text-sm font-medium ' + (item.read ? 'text-white/70' : 'text-white')}>{item.title}</span><span className="mt-0.5 line-clamp-2 block text-xs leading-5 text-white/55">{item.description}</span></span>
          </a>;
        })}
      </div>
    </section>}
  </div>;
}
