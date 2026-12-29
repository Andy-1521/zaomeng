'use client';

import { AccountIdentity } from "@/components/AccountIdentity";
import DispatchPushSettings from '@/components/DispatchPushSettings';
import CloseButton from "@/components/ui/CloseButton";
import Button from "@/components/ui/Button";
import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { PageLink as Link } from '@/components/PageNavigation';
import { getNotificationPanelClassName } from '@/lib/notificationPanelClassName';
import { useUser } from '@/contexts/UserContext';
import { useNotificationInbox } from '@/lib/useDispatchChatUnread';
import { groupNotifications, notificationTime, deadlineStage, deadlineLabel, compareNotificationPriority, type NotificationSection, type InboxItem } from '@/lib/notificationFeed';
import { showToast } from '@/lib/toast';
import { UnreadBadge } from '@/components/ui/UnreadBadge';
import { getDispatchView, type DispatchView } from '@/lib/dispatchView';
import { canAccessDispatchView } from '@/lib/dispatchPermissions';

const sourceLabel: Record<InboxItem['kind'], string> = { wallet: '钱包', market: '图市', support: '反馈', dispatch: '派单', 'admin-market': '图市管理', 'admin-support': '客服管理', 'admin-artwork': '彩绘审稿' };
const channels = ['全部','订单','售后','客服','账户','图市'] as const;
function channel(item: InboxItem) {
  if (item.chat?.beforeDelivery) return '订单';
  if (item.chat || item.id.startsWith('after-sale-reply-') || item.href.includes('aftersale')) return '售后';
  if (item.kind === 'support' || item.kind === 'admin-support') return '客服';
  if (item.kind === 'wallet') return '账户';
  if (item.kind === 'market' || item.kind === 'admin-market') return '图市';
  return '订单';
}
const sections: { key: NotificationSection; label: string }[] = [
  { key: 'action', label: '需要你处理' },
  { key: 'chat', label: '未读消息' },
  { key: 'updates', label: '未读动态' },
];

function EventTime({ item }: { item: InboxItem }) {
  const time = notificationTime(item.createdAt);
  if (!time) return null;
  const date = new Date(time);
  return <time className="shrink-0 text-[11px] font-normal text-white/50" dateTime={date.toISOString()}>{date.toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false })}</time>;
}

const alertTitles = {
  'new-claim': '有新订单待指派', 'design-due': '制作交付提醒', 'review-ready': '首稿待你审核',
  'revision-ready': '返修稿待你复审', 'revision-assigned': '收到修稿要求', 'artist-question': '画师正在等你回复', 'review-failed': '制作异常待处理', 'delivery-ready': '画师已交付', chat: '工单有新消息',
};

function notificationAlert(item: InboxItem, now: number) {
  if (item.handled) return null;
  const type = item.alertType ?? (item.chat ? 'chat' : item.reviewDelivery ? 'delivery-ready' : item.pendingClaim ? 'new-claim' : undefined);
  if (!type || (type !== 'chat' && !item.actionable)) return null;
  const stage = deadlineStage(item, now);
  if ((type === 'design-due' && !stage) || (item.read && !stage) || (type === 'chat' && item.read)) return null;
  return { item, type, stage, key: stage ? item.key + ':' + stage : item.key };
}

function readDismissed(storageKey: string): Set<string> {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(storageKey) || '[]');
    return new Set(Array.isArray(value) ? value.filter(key => typeof key === 'string') : []);
  } catch { return new Set(); }
}

export default function NotificationBell({ onOpen, alertHost, alertView }: { onOpen: () => void; alertHost?: HTMLElement | null; alertView?: DispatchView }) {
  const { user } = useUser();
  const { items, loaded, now, warning, refresh, ignore, markRead: persist } = useNotificationInbox();
  const [open, setOpen] = useState(false);
  const [source,setSource] = useState<typeof channels[number]>('全部');
  const [saving, setSaving] = useState(false);
  const storageKey = 'dispatch-alerts:' + user?.id;
  const [dismissed, setDismissed] = useState(() => readDismissed(storageKey));
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const sync = (event: StorageEvent) => { if (event.key === storageKey) setDismissed(readDismissed(storageKey)); };
    window.addEventListener('storage', sync);
    return () => window.removeEventListener('storage', sync);
  }, [storageKey]);
  function dismiss(key: string) {
    const keys = new Set([...dismissed, ...readDismissed(storageKey), key]);
    const kept = new Set([...keys].slice(-600));
    setDismissed(kept);
    try { localStorage.setItem(storageKey, JSON.stringify([...kept])); } catch { /* Retain this tab's dismissal. */ }
  }
  useEffect(() => {
    if (!open) return;
    const outside = (e: PointerEvent) => { if (!root.current?.contains(e.target as Node)) setOpen(false); };
    const escape = (e: KeyboardEvent) => { if (e.key === 'Escape') { setOpen(false); trigger.current?.focus(); } };
    document.addEventListener('pointerdown', outside);
    document.addEventListener('keydown', escape);
    return () => { document.removeEventListener('pointerdown', outside); document.removeEventListener('keydown', escape); };
  }, [open]);

  async function markRead(selected: InboxItem[]) {
    const keys = selected.filter(item => !item.read).map(item => item.key);
    if (!keys.length) return;
    setSaving(true);
    try { await persist(keys); }
    catch { showToast('已读状态保存失败，可稍后重试', 'error'); }
    finally { setSaving(false); }
  }

  const unread = items.filter(n => !n.read);
  const taskKeys = new Set<string>();
  const urgentKeys = new Set<string>();
  for (const item of items) {
    if (!item.actionable) continue;
    const key = item.orderId ?? item.key;
    taskKeys.add(key);
    if (deadlineStage(item, now)) urgentKeys.add(key);
  }
  const tasks = taskKeys.size;
  const urgent = urgentKeys.size;
  const chatCount = unread.filter(item => item.chat).length;
  const counts = [urgent && urgent + ' 条临期或超时', tasks && tasks + ' 需我处理', chatCount && chatCount + ' 条对话未读'].filter(Boolean);
  const label = urgent ? urgent + ' 紧急' : tasks ? tasks + ' 待办' : chatCount ? '新消息' : '';
  let alert: ReturnType<typeof notificationAlert> = null;
  for (const item of items) {
    if (open) break;
    const candidate = notificationAlert(item, now);
    if (candidate && alertView && item.href.startsWith('/dispatch?')) {
      const target = new URLSearchParams(item.href.slice('/dispatch?'.length)).get('view');
      if (target && (!user || !canAccessDispatchView(user, getDispatchView(target)) || (target === 'mine') !== (alertView === 'mine'))) continue;
    }
    if (candidate && !dismissed.has(candidate.key) && (!alert || compareNotificationPriority(item, alert.item, now) < 0)) alert = candidate;
  }
  const visible = open ? groupNotifications(source === '全部' ? items : items.filter(item => channel(item) === source), now) : [];
  function openEvent(item: InboxItem) {
    const candidate = notificationAlert(item, now);
    if (candidate) dismiss(candidate.key);
    setOpen(false);
    if (!item.read && !item.chat) void markRead([item]);
  }
  const alertCard = !open && alert && <aside aria-label="订单提醒" className={alertHost ? 'mb-4 rounded-lg border border-white/15 bg-[#101923] text-white [overflow-wrap:anywhere]' : getNotificationPanelClassName()}>
      <div className="flex items-start justify-between gap-2 p-3.5">
        <Link className={'min-w-0 flex-1 rounded-md focus-visible:outline-cyan-300 ' + (alertHost ? 'flex flex-wrap items-center gap-x-4 gap-y-1 [&>span]:mt-0 [&>span:last-child]:ml-auto' : '')} href={alert.item.href}
          prefetch={false} onClick={() => openEvent(alert.item)}>
          <span role="status" className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs font-semibold text-amber-200">
            <span aria-hidden="true" className="size-2 rounded-full bg-rose-400" />
            {alert.item.chat?.beforeDelivery ? '订单沟通新消息' : alert.type === 'delivery-ready' && alert.item.deliveryVersion ? '修改稿待验收' : alertTitles[alert.type]}
            {alert.stage && <span className="rounded bg-rose-400/15 px-1.5 py-0.5 text-rose-200">{deadlineLabel(alert.item, now)}</span>}
          </span>
          <span className="mt-1 block break-words text-sm font-semibold">{alert.item.orderTitle || alert.item.title}</span>
          {alert.item.artist && <span className="mt-1 block text-xs text-white/65"><AccountIdentity account={alert.item.artist}/></span>}
          {!alertHost && alert.item.kind === 'admin-artwork' && <span className="mt-1 block text-xs text-white/65">{alert.item.description}</span>}
          <span className="mt-1 block text-xs text-cyan-200">{alert.item.actionLabel || (alert.item.chat?.beforeDelivery ? '打开对话' : alert.type === 'chat' ? '打开工单' : '查看订单')} ›</span>
        </Link>
        <CloseButton type="button" aria-label="收起这条提醒" onClick={() => dismiss(alert.key)}
          />
      </div>
    </aside>;
  return <div className="relative" ref={root}>
    <Button type="button" ref={trigger} aria-label={['通知', ...counts, unread.length && unread.length + ' 条未读'].filter(Boolean).join('，')} aria-expanded={open}
      onClick={() => { if (!open) { onOpen(); setSource('全部'); } setOpen(!open); }}
      className={'relative inline-flex h-9 items-center justify-center gap-1 rounded-full border ' + (label
        ? 'border-amber-300/45 bg-amber-300/10 px-2.5 text-amber-200' : 'w-9 border-white/10 bg-white/[0.05] text-white/75 hover:bg-white/10')}>
      <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M18 9a6 6 0 0 0-12 0c0 4-1 5-3 8h18c-2-3-3-4-3-8ZM10 20a2.1 2.1 0 0 0 4 0"/></svg>
      {label && <span className="whitespace-nowrap text-xs font-semibold">{label}</span>}
      <UnreadBadge count={unread.length} className="absolute -right-1 -top-1 ring-2 ring-[#101722]" />
    </Button>
    {alertHost ? createPortal(alertCard, alertHost) : alertHost === undefined && alertCard}
    {open && <section aria-label="通知中心" className={getNotificationPanelClassName() + ' flex max-h-[calc(100dvh-76px)] flex-col'}>
      <header className="flex items-center justify-between px-4 pt-4"><h2 className="font-semibold">通知中心</h2><Button disabled={saving || !unread.length} onClick={() => void markRead(unread)} className="text-xs text-cyan-200 disabled:text-white/30">全部已读</Button></header>
      {user && Number(user.isAdmin) === 1 && <DispatchPushSettings key={user.id} accountId={user.id} />}
      <div role="group" aria-label="通知来源" className="mt-2 grid grid-cols-6 gap-1 border-b border-white/10 px-3 py-2">{channels.map(c => {
        const count = c === '全部' ? items.length : items.filter(item => channel(item) === c).length;
        return <Button key={c} type="button" aria-label={`${c} ${count}`} aria-pressed={source===c} onClick={()=>setSource(c)}
          className={'flex h-11 min-w-0 flex-col items-center justify-center rounded-md text-xs '+(source===c?'bg-white/10 text-white':'text-white/60 hover:bg-white/5')}>
          {c}<span className="font-medium tabular-nums">{count}</span>
        </Button>;
      })}</div>
      {warning && <div role="status" className="flex justify-between px-4 py-2 text-xs text-amber-200">{warning}<Button onClick={() => void refresh()}>重试</Button></div>}
      <div className="min-h-0 max-h-[min(62dvh,470px)] overflow-y-auto overscroll-contain px-3 pb-2">
        {!visible.length && (!warning || !loaded) && <p className="p-8 text-center text-sm text-white/55">{!loaded ? '正在加载通知…' : source === '全部' ? '暂无通知' : `暂无${source}通知`}</p>}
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
              const label = item.actionLabel || (item.chat?.beforeDelivery ? '查看订单沟通' : item.chat ? '查看售后消息' : item.title);
              return <article key={group.key} className="flow-root min-w-0 border-b border-white/[.07] py-1 last:border-b-0">
                <Link href={item.href} prefetch={false} onClick={() => openEvent(item)} className="block rounded-lg px-2 py-2 hover:bg-white/[.06] focus-visible:outline-cyan-300">
                  <span className="flex items-start justify-between gap-3 text-[11px] text-white/55">
                    <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1"><span>{item.pendingClaim ? '派单 · 待指派' : sourceLabel[item.kind]}</span><EventTime item={group.items[0]} />{group.section === 'action' && item.deadline && <span className={deadlineStage(item, now) ? 'text-rose-200' : 'text-white/60'}>{deadlineLabel(item, now)}</span>}</span>
                    <UnreadBadge count={group.unreadCount} variant="text" />
                  </span>
                  <span className="mt-1 block break-words text-sm font-semibold text-white/90">{title}</span>
                  {item.artist && <span className="mt-1 block text-xs text-white/65"><AccountIdentity account={item.artist}/></span>}
                  {orderTitle || item.actionLabel ? <span className={'mt-0.5 block text-xs leading-5 ' + (item.actionable ? 'text-amber-200' : 'text-white/65')}>{label} ›</span> : null}
                  {(!orderTitle || item.chat || item.pendingClaim || item.kind === 'admin-artwork') && <span className="mt-0.5 line-clamp-2 break-words text-xs leading-5 text-white/55">{item.description}</span>}
                </Link>
                <Button type="button" disabled={saving} aria-label={'忽略当前通知：' + title}
                  className="float-right mx-2 rounded px-2 py-1 text-xs text-white/55 hover:bg-white/10 hover:text-white disabled:opacity-40"
                  onClick={async () => {
                    setSaving(true);
                    try { await ignore(group.items.map(event => event.key)); }
                    catch { showToast('忽略通知失败，请重试', 'error'); }
                    finally { setSaving(false); }
                  }}>忽略</Button>
                {unreadMessage && !item.chat && <Link href={unreadMessage.href} prefetch={false} onClick={() => openEvent(unreadMessage)} className="mx-2 mb-1 inline-flex items-center gap-1.5 rounded-md py-1 text-xs text-rose-200">
                  <span aria-hidden="true" className="size-1.5 rounded-full bg-rose-400" />{unreadMessage.chat?.beforeDelivery ? '订单沟通新消息' : '工单新消息'} · 打开对话 ›
                </Link>}
                {group.items.length > 1 && <details className="mx-2 mb-2">
                  <summary className="w-fit cursor-pointer rounded py-1 text-xs text-white/65 hover:text-white">查看 {group.items.length} 条记录</summary>
                  <ul className="ml-1 mt-1 border-l border-white/15 pl-3">
                    {group.items.map(event => <li key={event.key}>
                      <Link href={event.href} prefetch={false} onClick={() => openEvent(event)} className="block break-words rounded px-1 py-2 text-xs hover:bg-white/[.06]">
                        <span className="flex items-start justify-between gap-3 text-white/85">
                          <span className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5"><span className="min-w-0">{event.title}</span><EventTime item={event} /></span>
                          {!event.read && <UnreadBadge variant="text" />}
                        </span>
                        <span className="mt-1 block leading-5 text-white/55">{event.description}</span>
                      </Link>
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
