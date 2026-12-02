'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { getNotificationPanelClassName } from '@/lib/notificationPanelClassName';
import { useUser } from '@/contexts/UserContext';
import { useDispatchChatUnread } from '@/lib/useDispatchChatUnread';
import { groupNotifications, notificationTime, sortFeed, type NotificationSection, type InboxItem } from '@/lib/notificationFeed';
import { showToast } from '@/lib/toast';
import { UnreadBadge } from '@/components/ui/UnreadBadge';

const sourceLabel: Record<InboxItem['kind'], string> = { wallet: '钱包', market: '图市', support: '反馈', dispatch: '派单', 'admin-market': '图市管理', 'admin-support': '客服管理', 'admin-artwork': '彩绘审稿' };
const events = ['marketPendingChanged', 'supportTicketsChanged', 'dispatchOrdersChanged', 'dispatchChatRead', 'dispatchDeliveriesChanged', 'focus'];
type Filter = 'all' | 'todo' | 'unread';
const sections: { key: NotificationSection; label: string }[] = [
  { key: 'action', label: '需要你处理' },
  { key: 'chat', label: '未读售后消息' },
  { key: 'updates', label: '最近动态' },
];

function EventTime({ item }: { item: InboxItem }) {
  const time = notificationTime(item.createdAt);
  if (!time) return null;
  const date = new Date(time);
  return <time className="shrink-0 text-[11px] font-normal text-white/50" dateTime={date.toISOString()}>{date.toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false })}</time>;
}

export default function NotificationBell({ onOpen }: { onOpen: () => void }) {
  const { user } = useUser();
  const chat = useDispatchChatUnread(user?.id);
  const [baseItems, setItems] = useState<InboxItem[]>([]);
  const [open, setOpen] = useState(false);
  const [filter, setFilter] = useState<Filter>('all');
  const [loaded, setLoaded] = useState(false);
  const [warning, setWarning] = useState('');
  const [saving, setSaving] = useState(false);
  const [dismissed, setDismissed] = useState<string[]>([]);
  const dismissalKey = 'dispatch-alerts:' + user?.id;
  useEffect(() => {
    try { setDismissed(JSON.parse(sessionStorage.getItem(dismissalKey) || '[]')); } catch { setDismissed([]); }
  }, [dismissalKey]);
  function dismiss(keys: string[]) {
    const next = [...new Set([...dismissed, ...keys])].slice(-200);
    setDismissed(next);
    try { sessionStorage.setItem(dismissalKey, JSON.stringify(next)); } catch { /* In-memory dismissal still works. */ }
  }
  const seq = useRef(0);
  const previousClaims = useRef<Set<string> | null>(null);
  const canClaim = Boolean(user?.isAdmin || user?.isDesigner);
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
      const incoming: InboxItem[] = data.items;
      if (!data.partial) {
        const claims = incoming.filter(item => item.pendingClaim);
        const previous = previousClaims.current;
        const added = previous ? claims.filter(item => !item.read && !previous.has(item.id)) : [];
        if (added.length) showToast(`有 ${added.length} 笔新派单，请查看通知中心`, 'warning');
        previousClaims.current = new Set(claims.map(item => item.id));
      }
      setItems(incoming);
      setWarning(data.partial ? '部分通知暂时无法加载' : '');
    } catch { if (stamp === seq.current) setWarning('通知暂时无法加载'); }
    finally { if (stamp === seq.current) setLoaded(true); }
  }, [user?.id]);
  useEffect(() => {
    void refresh();
    const timer = window.setInterval(refresh, canClaim ? 15000 : 60000);
    for (const name of events) window.addEventListener(name, refresh);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      ++seq.current;
      clearInterval(timer);
      for (const name of events) window.removeEventListener(name, refresh);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [refresh, canClaim]);
  useEffect(() => {
    if (!open) return;
    const outside = (e: PointerEvent) => { if (!root.current?.contains(e.target as Node)) setOpen(false); };
    const escape = (e: KeyboardEvent) => { if (e.key === 'Escape') { setOpen(false); trigger.current?.focus(); } };
    document.addEventListener('pointerdown', outside);
    document.addEventListener('keydown', escape);
    return () => { document.removeEventListener('pointerdown', outside); document.removeEventListener('keydown', escape); };
  }, [open]);

  const unreadChatKeys = new Set(chat.items.map(item => item.key));
  const items = chat.loaded ? [
    ...baseItems.filter(item => !item.chat),
    ...baseItems.filter(item => item.chat && !unreadChatKeys.has(item.key)).map(item => ({ ...item, read: true })),
    ...chat.items,
  ] : baseItems;

  async function markRead(selected: InboxItem[]) {
    if (!selected.length) return;
    setSaving(true);
    try {
      const chats = selected.filter(item => item.chat);
      if (chats.length) await chat.markRead(chats.map(item => item.key));
      const keys = selected.filter(item => !item.chat).map(item => item.key);
      if (!keys.length) return;
      const saved = new Set<string>();
      for (let offset = 0; offset < keys.length; offset += 200) {
        const batch = keys.slice(offset, offset + 200);
        const res = await fetch('/api/notifications', { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ keys: batch }), keepalive: true });
        if (!res.ok) throw new Error();
        const data = await res.json();
        for (const key of data.keys) saved.add(key);
      }
      ++seq.current;
      setItems(old => old.map(item => saved.has(item.key) ? { ...item, read: true } : item));
      await refresh();
    } catch { showToast('已读状态保存失败，可稍后重试', 'error'); }
    finally { setSaving(false); }
  }

  const unread = items.filter(n => !n.read);
  const groups = groupNotifications(items);
  const tasks = groups.filter(group => group.section === 'action');
  const pending = tasks.filter(group => group.primary.pendingClaim).length;
  const reviews = tasks.filter(group => group.items.some(item => item.reviewDelivery)).length;
  const artwork = tasks.filter(group => group.primary.kind === 'admin-artwork').length;
  const chatCount = unread.filter(item => item.chat).length;
  const counts = [artwork && artwork + ' 待审稿处理', pending && pending + ' 待接单', reviews && reviews + ' 待验收', chatCount && chatCount + ' 工单未读'].filter(Boolean);
  const label = counts.length > 1 ? '订单提醒' : counts[0];
  const alerts = sortFeed(unread.filter(item => item.chat || item.reviewDelivery));
  const alert = alerts.find(item => !dismissed.includes(item.key));
  const visible = filter === 'todo' ? tasks : filter === 'unread' ? groupNotifications(unread) : groups;
  function openEvent(item: InboxItem) {
    if (!item.read && !item.chat) void markRead([item]);
  }
  return <div className="relative" ref={root}>
    <button type="button" ref={trigger} aria-label={['通知', ...counts, unread.length && unread.length + ' 条未读'].filter(Boolean).join('，')} aria-expanded={open}
      onClick={() => { if (!open) { onOpen(); setFilter(chatCount ? 'all' : pending || reviews || artwork ? 'todo' : 'all'); void refresh(); } setOpen(!open); }}
      className={'relative inline-flex h-9 items-center justify-center gap-1 rounded-full border ' + (label
        ? 'border-amber-300/45 bg-amber-300/10 px-2.5 text-amber-200' : 'w-9 border-white/10 bg-white/[0.05] text-white/75 hover:bg-white/10')}>
      <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M18 9a6 6 0 0 0-12 0c0 4-1 5-3 8h18c-2-3-3-4-3-8ZM10 20a2.1 2.1 0 0 0 4 0"/></svg>
      {label && <span className="whitespace-nowrap text-xs font-semibold">{label}</span>}
      <UnreadBadge count={unread.length} className="absolute -right-1 -top-1 ring-2 ring-[#101722]" />
    </button>
    {!open && alert && <aside aria-label="订单提醒" className={getNotificationPanelClassName()}>
      <div className="flex items-start justify-between gap-3 p-3.5">
        <a className="min-w-0 flex-1 rounded-md focus-visible:outline-cyan-300" href={alert.href}
          onClick={() => { dismiss([alert.key]); openEvent(alert); }}>
          <span role="status" className="flex items-center gap-2 text-xs font-semibold text-amber-200">
            <span aria-hidden="true" className="size-2 rounded-full bg-rose-400" />
            {alert.chat ? '工单有新消息' : alert.deliveryVersion ? '修改稿待验收' : '画师已交付'}
          </span>
          <span className="mt-1 block truncate text-sm font-semibold">{alert.orderTitle}</span>
          <span className="mt-1 block text-xs text-cyan-200">{alert.chat ? '打开工单' : '查看交付'} ›</span>
        </a>
        <button type="button" aria-label="收起订单提醒" onClick={() => dismiss(alerts.map(item => item.key))}
          className="grid size-7 place-items-center rounded-full text-lg text-white/60 hover:bg-white/10">×</button>
      </div>
    </aside>}
    {open && <section aria-label="通知中心" className={getNotificationPanelClassName()}>
      <header className="flex items-center justify-between px-4 pt-4"><h2 className="font-semibold">通知中心</h2><button disabled={saving || !unread.length} onClick={() => void markRead(unread)} className="text-xs text-cyan-200 disabled:text-white/30">全部已读</button></header>
      <div className="mt-3 flex gap-1 border-b border-white/10 px-3 pb-2">
        {([['all','全部',groups.length],['todo','需我处理',tasks.length],['unread','未读',unread.length]] as const).map(([key,label,count]) =>
          <button type="button" key={key} aria-label={label + ' ' + count} aria-pressed={filter === key} onClick={() => setFilter(key)} className={'inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs ' + (filter === key ? 'bg-white/10 text-white' : 'text-white/55')}>
            {label}{key === 'unread' && count > 0 ? <UnreadBadge count={count} /> : <span className="tabular-nums">{count}</span>}
          </button>)}
      </div>
      {warning && <div role="status" className="flex justify-between px-4 py-2 text-xs text-amber-200">{warning}<button onClick={() => void refresh()}>重试</button></div>}
      <div className="max-h-[min(62dvh,470px)] overflow-y-auto overscroll-contain px-3 pb-2">
        {!visible.length && (!warning || !loaded) && <p className="p-8 text-center text-sm text-white/55">{!loaded ? '正在加载通知…' : filter === 'todo' ? '没有需要你处理的事项' : filter === 'unread' ? '未读消息已看完' : '暂无通知'}</p>}
        {sections.map(section => {
          const rows = visible.filter(group => group.section === section.key);
          if (!rows.length) return null;
          return <section key={section.key} aria-label={section.label}>
            <h3 className="flex items-center gap-2 px-1 pb-1 pt-3 text-xs font-semibold text-white/65">
              <span aria-hidden="true" className={'h-3 w-0.5 rounded-full ' + (section.key === 'action' ? 'bg-amber-300' : section.key === 'chat' ? 'bg-cyan-300' : 'bg-white/30')} />
              {section.label}<span className="font-normal tabular-nums text-white/45">{rows.length}</span>
            </h3>
            {rows.map(group => {
              const item = group.primary;
              const unreadMessage = group.items.find(event => event.chat && !event.read);
              const orderTitle = item.orderTitle;
              const title = orderTitle || item.title;
              const label = item.actionLabel || (item.chat ? '查看售后消息' : item.title);
              return <article key={group.key} className="min-w-0 border-b border-white/[.07] py-1 last:border-b-0">
                <a href={item.href} onClick={() => openEvent(item)} className="block rounded-lg px-2 py-2 hover:bg-white/[.06] focus-visible:outline-cyan-300">
                  <span className="flex items-start justify-between gap-3 text-[11px] text-white/55">
                    <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1"><span>{item.pendingClaim ? '派单 · 待接单' : sourceLabel[item.kind]}</span><EventTime item={group.items[0]} /></span>
                    <UnreadBadge count={group.unreadCount} variant="text" />
                  </span>
                  <span className="mt-1 block break-words text-sm font-semibold text-white/90">{title}</span>
                  {orderTitle || item.actionLabel ? <span className={'mt-0.5 block text-xs leading-5 ' + (item.actionable ? 'text-amber-200' : 'text-white/65')}>{label} ›</span> : null}
                  {(!orderTitle || item.chat || item.pendingClaim) && <span className="mt-0.5 line-clamp-2 break-words text-xs leading-5 text-white/55">{item.description}</span>}
                </a>
                {unreadMessage && !item.chat && <a href={unreadMessage.href} className="mx-2 mb-1 inline-flex items-center gap-1.5 rounded-md py-1 text-xs text-rose-200">
                  <span aria-hidden="true" className="size-1.5 rounded-full bg-rose-400" />工单新消息 · 打开对话 ›
                </a>}
                {group.items.length > 1 && <details className="mx-2 mb-2">
                  <summary className="w-fit cursor-pointer rounded py-1 text-xs text-white/65 hover:text-white">查看 {group.items.length} 条记录</summary>
                  <ul className="ml-1 mt-1 border-l border-white/15 pl-3">
                    {group.items.map(event => <li key={event.key}>
                      <a href={event.href} onClick={() => openEvent(event)} className="block break-words rounded px-1 py-2 text-xs hover:bg-white/[.06]">
                        <span className="flex items-start justify-between gap-3 text-white/85">
                          <span className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5"><span className="min-w-0">{event.title}</span><EventTime item={event} /></span>
                          {!event.read && <UnreadBadge variant="text" />}
                        </span>
                        <span className="mt-1 block leading-5 text-white/55">{event.description}</span>
                      </a>
                    </li>)}
                  </ul>
                </details>}
              </article>;
            })}
          </section>;
        })}
      </div>
    </section>}
  </div>;
}
