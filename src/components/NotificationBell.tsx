'use client';

import { AccountIdentity } from "@/components/AccountIdentity";
import DispatchPushSettings from '@/components/DispatchPushSettings';
import CloseButton from "@/components/ui/CloseButton";
import Button from "@/components/ui/Button";
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { Bell, BellOff, CheckCheck, ChevronRight, Clock3, Inbox, MessageCircle, X } from 'lucide-react';
import styles from './NotificationBell.module.css';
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

const channels = ['全部','订单','售后','客服','账户','图市'] as const;
function channel({ primary:item, items }: ReturnType<typeof groupNotifications>[number]) {
  // Keep a repair and its review in one place, with both links available.
  if (items.some(event => event.id.startsWith('after-sale-reply-') || (event.chat && !event.chat.beforeDelivery))) return '售后';
  if (item.chat?.beforeDelivery) return '订单';
  if (item.href.includes('aftersale')) return '售后';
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
  return <time className={styles.when} dateTime={date.toISOString()}>{date.toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false })}</time>;
}

function actionText(item: InboxItem) {
  return item.actionLabel || (item.chat?.beforeDelivery ? '查看订单沟通' : item.chat ? '查看售后消息' : item.title);
}

function notificationDetail(item: InboxItem) {
  if (item.orderTitle && !item.chat && (item.actionable || item.status==='制作中')) return '';
  const prefix = item.orderTitle + ' · ';
  return item.orderTitle && item.description.startsWith(prefix) ? item.description.slice(prefix.length) : item.description;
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
  const [urgentOnly,setUrgentOnly] = useState(false);
  const panelId = useId();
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
    const escape = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !root.current?.querySelector('dialog[open]')) { setOpen(false); trigger.current?.focus(); }
    };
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

  const groups = useMemo(()=>groupNotifications(items,now),[items,now]);
  const tasks = groups.filter(group=>group.section==='action').length;
  const urgent = groups.filter(group=>deadlineStage(group.primary,now)).length;
  const chatCount = items.filter(item=>!item.read && item.chat).length;
  const unreadUpdates = items.filter(item=>!item.read && !item.actionable && !item.chat).length;
  const counts = [urgent && urgent + ' 条临期或超时', tasks && tasks + ' 需我处理', chatCount && chatCount + ' 条对话未读',
    unreadUpdates && unreadUpdates + ' 条未读动态'].filter(Boolean);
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
  const filtered = source === '全部' ? groups : groups.filter(group=>channel(group)===source);
  const urgentGroups = filtered.filter(group=>deadlineStage(group.primary,now));
  const visible = urgentOnly ? urgentGroups : filtered;
  const unread = visible.flatMap(group=>group.items.filter(item=>!item.read));
  const readLabel = urgentOnly ? '标记当前筛选为已读' : source === '全部' ? '全部已读' : `标记${source}通知为已读`;
  function closePanel() {
    setOpen(false);
    trigger.current?.focus();
  }
  function openEvent(item: InboxItem) {
    const candidate = notificationAlert(item, now);
    if (candidate) dismiss(candidate.key);
    setOpen(false);
    if (!item.read && !item.chat) void markRead([item]);
  }
  const alertCard = !open && alert && <aside aria-label="订单提醒" className={alertHost ? 'mb-3 rounded-lg border border-white/10 bg-[#242428] text-white [overflow-wrap:anywhere]' : getNotificationPanelClassName()}>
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
    <Button type="button" ref={trigger} aria-label={['通知', ...counts].join('，')}
      aria-expanded={open} aria-controls={open ? panelId : undefined} title={['通知中心', ...counts].join('，')} className={styles.bell} data-urgent={urgent>0}
      onClick={() => { if (!open) { onOpen(); setSource('全部'); setUrgentOnly(false); refresh(); } setOpen(!open); }}>
      <Bell size={17} aria-hidden/>{tasks > 0 && <span aria-hidden>{tasks > 99 ? '99+' : tasks}</span>}
      <UnreadBadge count={chatCount+unreadUpdates} className="absolute -right-1 -top-1 ring-2 ring-[#1e1e21]"/>
    </Button>
    {alertHost ? createPortal(alertCard, alertHost) : alertHost === undefined && alertCard}
    {open && <section id={panelId} aria-label="通知中心" className={getNotificationPanelClassName()+' '+styles.panel}>
      <header className={styles.header}>
        <h2>通知中心</h2>
        {(urgentGroups.length>0 || urgentOnly) && <Button type="button" className={styles.urgent} aria-pressed={urgentOnly}
          onClick={()=>setUrgentOnly(!urgentOnly)} title={urgentOnly?'取消临期和超时筛选':'只看临期和超时'}>
          <Clock3 size={13} aria-hidden/>临期/超时 {urgentGroups.length}
        </Button>}
        <Button type="button" variant="icon" className={styles.read} disabled={saving || !unread.length}
          aria-label={readLabel} title={readLabel} onClick={()=>void markRead(unread)}><CheckCheck size={18}/></Button>
        <Button type="button" variant="icon" aria-label="关闭通知中心" title="关闭通知中心" onClick={closePanel}><X size={17}/></Button>
      </header>
      <div className={styles.filters} role="group" aria-label="通知来源">{channels.map(c => {
        const count = c==='全部' ? groups.length : groups.filter(group=>channel(group)===c).length;
        return <Button key={c} type="button" aria-label={c+' '+count} aria-pressed={source===c} onClick={()=>{setSource(c); setUrgentOnly(false);}}>
          {c}{count>0 && <span>{count>99?'99+':count}</span>}
        </Button>;
      })}</div>
      {warning && <div role="status" className="flex justify-between px-4 py-2 text-xs text-amber-200">{warning}<Button onClick={refresh}>重试</Button></div>}
      <div className={styles.list} key={source+String(urgentOnly)}>
        {!visible.length && (!warning || !loaded) && <div className={styles.empty} role="status"><Inbox size={23} aria-hidden/>
          {!loaded ? '正在加载通知…' : urgentOnly ? '暂无临期或超时待办' : source === '全部' ? '暂无通知' : '暂无'+source+'通知'}
        </div>}
        {sections.map(section => {
          const rows = visible.filter(group=>group.section===section.key);
          if (!rows.length) return null;
          return <section key={section.key} aria-label={section.label}>
            <h3 className={rows.length===visible.length && section.key==='action' ? 'sr-only' : undefined}>{section.label}<span>{rows.length}</span></h3>
            {rows.map(group=>{
              const item = group.primary;
              const title = item.orderTitle || item.title;
              const detail = notificationDetail(item);
              const stage = deadlineStage(item,now);
              const chat = !item.chat && group.items.find(event=>event.chat && !event.read);
              const others = group.items.filter(event=>event !== item && event !== chat && event.actionable && event.href!==item.href);
              const showAction = !!item.orderTitle || !!item.actionLabel || !!item.chat;
              return <article key={group.key} className={styles.row}>
                <Link className={styles.main} href={item.href} prefetch={false} onClick={()=>openEvent(item)}>
                  <span className={styles.firstLine}>
                    {group.unreadCount>0 && <span className={styles.dot} role="img" aria-label={group.unreadCount+' 条未读'}/>}
                    <strong title={title}>{title}</strong>
                  </span>
                  <span className={styles.meta}>
                    {showAction && <span className={styles.action} data-error={item.tone==='danger'}>{actionText(item)}<ChevronRight size={13} aria-hidden/></span>}
                    {item.deadline && item.actionable ? <span data-stage={stage}>{deadlineLabel(item,now)}</span> : <EventTime item={item}/>}
                    {item.artist && <span className={styles.artist}><AccountIdentity account={item.artist} size={18}/></span>}
                  </span>
                  {detail && detail!==title && <span className={styles.detail}>{detail}</span>}
                </Link>
                <Button type="button" variant="icon" className={styles.ignore} disabled={saving} aria-label={'忽略当前通知：'+title} title="忽略这条通知"
                  onClick={async()=>{
                    setSaving(true);
                    try { await ignore([item.key]); }
                    catch { showToast('忽略通知失败，请重试', 'error'); }
                    finally { setSaving(false); }
                  }}><BellOff size={15}/></Button>
                {(chat || others.length>0) && <div className={styles.more}>
                  {chat && <Link href={chat.href} prefetch={false} onClick={()=>openEvent(chat)}><MessageCircle size={13} aria-hidden/>{chat.chat?.beforeDelivery?'订单沟通新消息':'工单新消息'}<ChevronRight size={13} aria-hidden/></Link>}
                  {others.map(event=><Link key={event.key} href={event.href} prefetch={false} onClick={()=>openEvent(event)}>{actionText(event)}<ChevronRight size={13} aria-hidden/></Link>)}
                </div>}
                {group.items.length>1 && <details className={styles.history}>
                  <summary>查看 {group.items.length} 条记录</summary>
                  <ul>{group.items.map(event=><li key={event.key}>
                    <Link href={event.href} prefetch={false} onClick={()=>openEvent(event)}>
                      <span className={styles.meta}>{!event.read && <span className={styles.dot} aria-label="未读" role="img"/>}{event.title}<EventTime item={event}/></span>
                      <span className={styles.detail}>{event.description}</span>
                    </Link>
                  </li>)}</ul>
                </details>}
              </article>;
            })}
          </section>;
        })}
      </div>
      {user && !Number(user.isDesigner) && <div className={styles.phone}><DispatchPushSettings key={user.id} accountId={user.id}/></div>}
    </section>}
  </div>;
}
