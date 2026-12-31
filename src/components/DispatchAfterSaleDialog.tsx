"use client";

import FileAction from "@/components/ui/FileAction";
import DispatchBadge from './DispatchBadge';
import ServiceHandoff from './ServiceHandoff';
import {servicePhases} from '@/lib/dispatchReception';
import CloseButton from "@/components/ui/CloseButton";
import Button from "@/components/ui/Button";
import Image from "next/image";
import { PageLink as Link } from "@/components/PageNavigation";
import DispatchAfterSaleWork from "./DispatchAfterSaleWork";
import DispatchArtistPicker, {type ArtistAssignment} from "./DispatchArtistPicker";
import DispatchAccount, { type DispatchProfile } from "./DispatchAccount";
import { DeliveryTimeBadge } from "./DispatchPublishControls";
import OrderNumber, { copyOrderNumber } from "./OrderNumber";
import modal from "./FormDialog.module.css";
import styles from "./DispatchAfterSaleDialog.module.css";
import { formatLabel, isImageOnly, orderFormats, type MaterialTemplate } from "@/lib/dispatchTemplates";
import DispatchEffectThumbnail from "./DispatchEffectThumbnail";
import ChatTextarea from "./ChatTextarea";
import WorkspaceSelect from './WorkspaceSelect';
import DispatchImageField, { PsdAttachment } from "./DispatchImageField";
import FeedbackImagePreview from "./FeedbackImagePreview";
import { ticketAccountName } from "@/lib/accountIdentity";
import type { AfterSaleEvent } from "@/lib/dispatchAfterSaleTimeline";
import type { RevisionMessage } from "@/lib/dispatchRevisionConversation";
import { suggestServiceReply, type ServiceReplyFacts } from '@/lib/dispatchServiceReply';
import { buyerTicketMessages, latestResolvedTicket, notesAfterSubmission, ticketMessageSummary } from '@/lib/dispatchTicketMessages';
import { ticketProgressLabel, type TicketProgress, type TicketReview } from '@/lib/dispatchTicketProgress';
import { getDispatchStatusLabel } from "@/lib/dispatchCardState";
import { Activity, useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import {
  DISPATCH_REVISION_UPLOAD_FOLDER, MAX_DISPATCH_REVISION_ATTACHMENTS, DISPATCH_REVISION_PSD_FOLDER, isPsdName, isRevisionPsd, revisionFileError,
  replyWaitOptions, type DispatchRevisionAttachment as Attachment,
} from "@/lib/dispatchRevision";

type WorkingTask = {ticketNo:number; jobId:string; jobVersion:number; mode:"automation"|"manual"; status:string; artistName?:string|null; staffDraft?:boolean};
type Intervention = {messageId:string; buyerMessageId:string; canResume:boolean; willQueue:boolean};
type Thread = { reception?:import('@/lib/dispatchReception').ReceptionView; pendingReplyTickets?:number[]; replyFacts?:ServiceReplyFacts; cancellationPending?:boolean; intervention?: Intervention; productionWait?: {version:number;until:string|null}; ticketProgress?: TicketProgress | null; ticketReviews?:TicketReview[]; workingTask?: WorkingTask | null; canApply?: boolean; canHandle: boolean; messages: RevisionMessage[]; canSend: boolean; timeline: AfterSaleEvent[] };
export type ContactPoint = {text:string; preview?:string; image?:string};

type Props = {
  selfDesk?: boolean;
  initialTab?: "chat" | "progress" | "ticket";
  preferResolved?: boolean;
  initialText?:string;
  initialTicketNo?:number|null;
  contactPoints?:ContactPoint[];
  order: ArtistAssignment & { canAssign?:boolean; assignmentVersion?:number|null; userId?:string; designerUserId?:string|null; productionArtistId?:string|null;
    buyerAccount?:DispatchProfile; buyerName?:string; assignmentArtist?:DispatchProfile|null; designerAccount?:DispatchProfile; designerName?:string|null; id: string; title: string; orderNumber: string; status: string; material: string; materialTemplate?: MaterialTemplate | null; customMaterial: string | null; deliveryHours: number; sourceImageUrl: string; hasAfterSale?: boolean; revisionInProgress?: boolean; revisionAwaitingReview?: boolean; productionProgress?: string };
  messageId?: string | null;
  onReview?: (id: string) => void;
  onMessagesRendered?: (orderId: string, renderedMessageIds: string[]) => void;
  close: () => void;
} & ({ readOnly: true; embedded?: boolean; onSent?: never; upload?: never } | {
  readOnly?: false; embedded?: never; onSent: () => void;
  upload: (file: File, folder: string) => Promise<Attachment>;
});

function ticketStatus(message: RevisionMessage, progress?: TicketProgress | null) {
  if (message.ticketState === "working") return progress && progress.ticketNo === message.ticketNo ? ticketProgressLabel(progress) : "修稿中";
  if (message.ticketState === "resolved") return message.ticketDelivery ? `已交付 · 第 ${message.ticketDelivery} 次返稿` : "已解决";
  return "待处理";
}

function TicketStatus({ message, progress }: { message: RevisionMessage; progress?: TicketProgress | null }) {
  const tone = message.ticketState === 'resolved' ? 'success' : message.ticketState === 'working' ? 'active' : 'attention';
  return <DispatchBadge tone={tone}>{ticketStatus(message, progress)}</DispatchBadge>;
}

function EventTime({ value, precise = false }: { value: string; precise?:boolean }) {
  return <time dateTime={value}>{new Date(value).toLocaleString("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", second:precise ? '2-digit' : undefined })}</time>;
}

function SenderAccount({sender, label}: {sender: DispatchProfile; label?: string}) {
  return <DispatchAccount profile={{...sender,name:ticketAccountName(sender)}} identityLabel={label}/>;
}

function ReviewEvent({event, pending}: {event:TicketReview; pending:boolean}) {
  const label = event.kind === 'submitted' ? `第 ${event.number} 次提审 · V${event.version}`
    : event.kind === 'assigned' ? (event.automatic ? '自动派修' : '发起派修')
    : event.kind === 'withdrawn' ? '买家补充要求，已撤回自动派修'
    : event.kind === 'started' ? (event.plate ? '接手制版' : '接手修稿')
    : event.kind === 'interrupted' ? '制作中断'
    : event.kind === 'question' ? '画师提问'
    : event.kind === 'reassigned' ? '转交画师'
    : event.kind === 'returned' ? `退回修改 · V${event.version}` : `画面确认 · V${event.version}`;
  return <li>
    {event.at ? <EventTime value={event.at} precise/> : <span>时间未记录</span>}
    <span className={styles.reviewEvent}>
      <span data-kind={event.kind}>{label}</span>
      {event.kind === 'submitted' && event.handEdited && !pending && <span className="text-xs text-white/65">手改稿</span>}
      {event.by && <SenderAccount sender={event.by}/>}
    </span>
  </li>;
}

const tabs = {chat: "沟通记录", deliveries: "稿件与交付", progress: "售后进度"};
type Tab = keyof typeof tabs;
type Delivery = Extract<AfterSaleEvent, {kind:"delivery"}>;

function deliveryName(version: number) {
  return version === 0 ? "首次交付" : `第 ${version} 次返稿`;
}

function ProgressSteps({ ticket, progress, staff }: { ticket: RevisionMessage; progress?: TicketProgress | null; staff:boolean }) {
  const solved = ticket.ticketState === "resolved";
  const submitted = ticket.ticketState === "working";
  const current = solved ? 3 : staff && progress?.stage === "review" ? 2 : submitted ? 1 : 0;
  // A reply can close a ticket without producing or reviewing a new draft.
  const labels = solved && !ticket.ticketDelivery ? ["已提交", "已解决"] : !staff ? ["已收到", "处理中", "解决"] : [
    current === 0 ? "待受理" : "已受理",
    current === 1 && progress?.stage === "assigned" ? "待接手" : current === 1 && progress?.stage === "paused" ? "待跟进" : current === 1 ? "修改中" : "修改",
    current === 2 ? "待复审" : "复审", "解决",
  ];
  return <ol className={styles.steps} aria-label="工单阶段">
    {labels.map((label, index) => <li key={label} aria-current={!solved && index === current ? "step" : undefined}
      data-complete={solved || index < current}>{solved && label === "解决" ? "已解决" : label}</li>)}
  </ol>;
}

function CopyMessage({ message }: { message: RevisionMessage }) {
  const [feedback, setFeedback] = useState("");
  const timeout = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timeout.current), []);
  const label = message.text ? "复制消息" : "复制附件名称";
  async function copy() {
    try {
      await navigator.clipboard.writeText(message.text || message.attachments.map(file => file.name).join("\n"));
      setFeedback("已复制");
    } catch { setFeedback("复制失败，请手动复制"); }
    clearTimeout(timeout.current);
    timeout.current = setTimeout(() => setFeedback(""), 2200);
  }
  return <span className="relative mb-0.5 inline-flex shrink-0 items-center">
    <Button type="button" onClick={copy} title={label} aria-label={label}
      className="grid size-7 place-items-center rounded-md text-white/60 hover:bg-white/10 hover:text-white focus-visible:outline-indigo-300">
      <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" className="size-4">
        <rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h3"/>
      </svg>
    </Button>
    <span role="status" className="pointer-events-none absolute bottom-full right-0 z-10 whitespace-nowrap rounded bg-slate-800 px-1.5 text-xs text-indigo-100 empty:hidden">{feedback}</span>
  </span>;
}

async function readThread(response: Response) {
  const result = await response.json().catch(() => null);
  if (!response.ok || !result?.success || !Array.isArray(result.data?.messages) || !Array.isArray(result.data?.timeline)) {
    throw new Error(result?.message || "售后消息暂时无法加载，请重试");
  }
  return result.data as Thread;
}

export default function DispatchAfterSaleDialog(props: Props) {
  return <OrderConversation key={props.order.id} {...props} />;
}

function OrderConversation({ order, close, onSent, onMessagesRendered, messageId, upload, readOnly, embedded, onReview, contactPoints, initialText, initialTicketNo, initialTab = "chat", preferResolved, selfDesk }: Props) {
  const dialogId = useId();
  const titleId = dialogId + "-title";
  const messageFieldId = dialogId + "-message";
  const endpoint = `/api/dispatch/orders/${encodeURIComponent(order.id)}/revision`;
  const dialog = useRef<HTMLDialogElement>(null);
  const history = useRef<HTMLDivElement>(null);
  const followLatest = useRef(true);
  const [view, setView] = useState<{tab:Tab; messageId?:string|null}>({tab:messageId || embedded || initialTab==='ticket' ? "chat" : initialTab, messageId});
  const tab = messageId && messageId !== view.messageId ? "chat" : view.tab;
  function setTab(next: Tab) { setView({tab:next, messageId}); }
  const [selectedTicket, setSelectedTicket] = useState<number>();
  const location = useRef<string | null>(null);
  const [preview, setPreview] = useState<{url: string; name: string} | null>(null);
  const dragDepth = useRef(0);
  const [draggingFiles, setDraggingFiles] = useState(false);
  const busy = useRef(false);
  const loadSequence = useRef(0);
  const retry = useRef({ payload: "", id: "" });
  const [thread, setThread] = useState<Thread | null>(null);
  const [wait, setWait] = useState<{waitMinutes:number;jobVersion:number}>();
  const [resume, setResume] = useState<(Intervention & { stale?: boolean }) | null>(null);
  const [newTicket, setNewTicket] = useState(false);
  const [quote, setQuote] = useState<number | 'choose' | null>(initialTicketNo ?? null);
  const [resolution, setResolution] = useState<{resolvesTicket:number;jobVersion?:number;buyerMessageId:string} | null>(null);
  const resolve = resolution?.resolvesTicket;
  const [workSnapshot,setWorkSnapshot] = useState<WorkingTask|null>(null);
  const [workTicket, setWorkTicket] = useState<number>();
  const field = useRef<HTMLTextAreaElement>(null);
  const [workMode,setWorkMode] = useState<"upload"|"artist"|"automation">("artist");
  const [workState, setWorkState] = useState<'closed'|'open'|'parked'>('closed');
  const workOpen = workState === 'open';
  const workParked = workState === 'parked';
  const [text, setText] = useState(initialText ?? "");
  const [adopted,setAdopted] = useState<{replyToMessageId:string;replyFactsRevision:string;stale?:boolean} | null>(null);
  const [files, setFiles] = useState<Attachment[]>([]);
  const [action, setAction] = useState<"" | "upload" | "send" | "reception">("");
  const [loadError, setLoadError] = useState("");
  const [actionError, setActionError] = useState("");

  function requestClose() {
    if (busy.current) return;
    const unsent = workParked || files.length > 0 || (text.trim() && text !== initialText);
    if (unsent && !window.confirm("有未发送的内容，放弃并关闭吗？")) return;
    close();
  }

  useEffect(() => {
    const el = dialog.current;
    if (!el || embedded) return;
    el.showModal();
    return () => el.close();
  }, [embedded]);

  const readEndpoint = tab === 'progress' ? endpoint + '?progress=1' : endpoint;
  const refresh = useCallback(async (signal?: AbortSignal) => {
    if (busy.current) return;
    const sequence = ++loadSequence.current;
    try {
      const data = await readThread(await fetch(readEndpoint, { cache: "no-store", signal, headers:selfDesk ? {'x-dispatch-view':'hall'} : undefined }));
      if (!signal?.aborted && sequence === loadSequence.current) {
        setThread(data);
        setAdopted(current => !current || current.stale || (data.canSend && !data.intervention && !data.cancellationPending &&
          data.messages.at(-1)?.id === current.replyToMessageId && data.replyFacts?.revision === current.replyFactsRevision)
          ? current : {...current,stale:true});
        const next = data.intervention;
        // A temporary loss of ownership must invalidate the decision even if ownership returns.
        setResume(current => !current || current.stale || (data.canSend && next?.canResume &&
          next.messageId === current.messageId && next.buyerMessageId === current.buyerMessageId &&
          next.willQueue === current.willQueue) ? current : {...current, stale:true});
        if (next) {
          setWait(undefined);
          setResolution(null);
          setWorkState(current => current === 'open' ? 'parked' : current);
        }
        setLoadError("");
      }
    } catch (error) {
      if (!signal?.aborted && sequence === loadSequence.current)
        setLoadError(error instanceof Error ? error.message : "连接失败，请重试");
    }
  }, [readEndpoint, selfDesk, setWorkState]);

  const reception=thread?.reception;
  async function toggleReception(minutes?:number) {
    if (!reception?.canManage || busy.current) return;
    busy.current=true;setAction('reception');setActionError('');
    try {
      const response=await fetch(endpoint,{method:'POST',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({action:'reception',revision:reception.revision,human:minutes?false:!reception.human,minutes})});
      if (!response.ok) setActionError((await response.json()).message || '接待方式未更新');
    } catch { setActionError('未收到回执，请核对接待状态'); }
    finally {busy.current=false;setAction('');void refresh();}
  }

  useEffect(() => {
    const controller = new AbortController();
    const update = () => { if (document.visibilityState === "visible") void refresh(controller.signal); };
    queueMicrotask(() => { if (!controller.signal.aborted) void refresh(controller.signal); });
    const timer = window.setInterval(update, 4000);
    document.addEventListener("visibilitychange", update);
    return () => {
      controller.abort();
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", update);
    };
  }, [refresh]);

  const canSend = !readOnly && thread?.canSend;
  const intervention = thread?.intervention;
  const staleResume = !!resume?.stale;
  const preDelivery = order.status === "in_progress";
  const hasAfterSale = thread ? thread.messages.some(message => !message.beforeDelivery) : !!order.hasAfterSale;
  const inChat = preDelivery || hasAfterSale;
  const tickets = thread?.messages.filter(m => m.ticketNo) ?? [];
  const task = thread?.workingTask;
  const workStillCurrent = workSnapshot
    ? task?.jobId === workSnapshot.jobId && task.jobVersion === workSnapshot.jobVersion && task.ticketNo === workTicket &&
      task.mode === 'manual' && ['queued','processing','failed'].includes(task.status)
    : !task && (workTicket ? tickets.some(m=>m.ticketNo === workTicket && m.ticketState === 'open') : !tickets.length && order.status === 'delivered');
  const working = tickets.find(m => m.ticketState === "working");
  // A ticket can finish between two order list refreshes. Only legacy orders need the list as a fallback.
  const revisionPending = tickets.length ? Boolean(working) : Boolean(order.revisionInProgress);
  const pending = tickets.filter(m => m.ticketState !== "resolved");
  const outstanding = pending.length;
  const latestMessage = thread?.messages.at(-1);
  const needsReply = thread?.pendingReplyTickets ?? [];
  const deliveries = thread?.timeline.filter(event=>event.kind === 'delivery') ?? [];
  const lastDelivery = deliveries.at(-1);
  const availableTabs: Tab[] = ["chat"];
  if (!embedded && deliveries.length) availableTabs.push("deliveries");
  if (!embedded && tickets.length) availableTabs.push("progress");
  const activeTab = availableTabs.includes(tab) ? tab : "chat";
  const inConversation = activeTab === "chat";
  const resolvedNo = thread && (preferResolved || !outstanding) ? latestResolvedTicket(thread.messages, deliveries)?.ticketNo : undefined;
  const selected = tickets.find(m=>m.ticketNo === selectedTicket)
    ?? tickets.find(m=>m.ticketNo === resolvedNo) ?? working ?? pending[0] ?? tickets.at(-1);
  const viewingResolved = activeTab === 'progress' && selected?.ticketState === 'resolved';
  const staffView = thread && ('workingTask' in thread || 'pendingReplyTickets' in thread);
  const buyer = order.buyerAccount ?? (order.buyerName ? {name:order.buyerName} : thread?.messages.find(m=>m.role === 'buyer')?.sender);
  const assigned = order.assignmentArtist ?? order.designerAccount;
  const artist = task?.artistName && task.artistName !== assigned?.name
    ? {name:task.artistName} : assigned ?? (order.designerName ? {name:order.designerName} : null);
  const focusTicket = working ?? (outstanding === 1 ? pending[0] : null);
  const ticketProgress = staffView ? thread?.ticketProgress : null;
  const progress: TicketProgress | null = !working?.ticketNo ? null : intervention
    ? {ticketNo:working.ticketNo, stage:'paused', reviewCount:ticketProgress?.reviewCount ?? 0}
    : ticketProgress?.ticketNo === working.ticketNo ? ticketProgress : null;
  const headerStatus = !tickets.length && order.revisionInProgress ? "修稿处理中" : order.status === "delivered" && order.revisionAwaitingReview ? "修改稿待验收"
    : outstanding || (inChat && !tickets.length && !preDelivery) ? "售后中" : order.productionProgress ? "处理中" : getDispatchStatusLabel(order.status);
  // Chat can see a template replacement before the order list refreshes. Legacy orders display the case material here.
  const facts = preDelivery && thread?.replyFacts?.status===order.status ? thread.replyFacts : undefined;
  const template = order.material==='自定义' || orderFormats.some(name=>name===order.material) ? facts?.template : undefined;
  const format = (facts?.delivery ? facts.delivery==='image' : isImageOnly(order.materialTemplate)) ? '仅高清成稿'
    : template==='custom' ? '买家上传模板' : template ? formatLabel(template) : order.customMaterial || formatLabel(order.material);
  const messages = new Map(thread?.messages.map(message => [message.id, message]));
  const applying = !!thread?.canApply && (newTicket || !hasAfterSale);
  const quoted = tickets.find(m=>m.ticketNo===quote);
  const closingNotes = resolve ? buyerTicketMessages(thread?.messages ?? [],resolve) : [];
  const unseen = resolution ? closingNotes.slice(closingNotes.findIndex(m=>m.id === resolution.buyerMessageId) + 1) : [];
  const changedTask = !!resolution && (quoted?.ticketState === 'resolved' || !closingNotes.length ||
    (task?.ticketNo === resolve ? task?.jobVersion : undefined) !== resolution.jobVersion);
  const staleResolution = changedTask || unseen.length > 0;
  // A buyer may ask about a resolved ticket while a different one is being repaired.
  const buyerReference = staffView && latestMessage?.role === 'buyer' && latestMessage.quotedTicket &&
    (!thread.pendingReplyTickets || needsReply.includes(latestMessage.quotedTicket))
    ? tickets.find(m=>m.ticketNo === latestMessage.quotedTicket) : undefined;
  const chooseTicket = !applying && !quoted && (outstanding > 1 || quote !== null || (needsReply.length>1 && !buyerReference));
  const missingContent = !text.trim() && (!!resume || !files.length);
  const placeholder = applying ? '哪里需要修改？可附截图或 PSD…' : resolve ? '填写解决说明给买家…'
    : resume ? '填写解除暂停前给买家的回复…'
    : preDelivery ? staffView ? '联系买家，核对制作细节…' : intervention ? '补充说明或回复客服…' : reception ? '咨询订单或补充修改要求…' : '咨询订单或回复消息，改稿请用「补充要求」…'
    : thread?.canApply ? outstanding || quoted ? '补充当前问题…' : '回复消息，新问题请申请新工单…' : '回复买家，可附图片或 PSD…';
  const replyTo = !applying && !chooseTicket && (quoted?.ticketNo ?? buyerReference?.ticketNo ?? needsReply[0] ?? (outstanding === 1 ? pending[0].ticketNo : null));
  const suggested = canSend && staffView && !wait && !resume && !resolution && !workParked && !applying &&
    (!quote || quote===task?.ticketNo) ? suggestServiceReply(thread,order.status) : null;
  const staleReply = !!adopted && (adopted.stale || !suggested || adopted.replyToMessageId!==suggested.replyToMessageId ||
    adopted.replyFactsRevision!==suggested.replyFactsRevision);
  const blockedReply = staleReply || (!!adopted && !!loadError);
  // Keep a draft reply attached to the same ticket if another one arrives during typing.
  function pinReply() {
    if (quote || applying || preDelivery) return;
    if (replyTo) setQuote(replyTo);
    else if (staffView && tickets.length) setQuote(tickets.length === 1 ? tickets[0].ticketNo! : 'choose');
  }
  const summary = (m:RevisionMessage) => m.text || m.attachments[0]?.name || "图片问题";
  const locate = (id:string) => {
    const card = document.getElementById(id);
    followLatest.current = false;
    card?.focus({preventScroll:true});
    (card?.querySelector(`.${styles.ticketActions}`) ?? card)?.scrollIntoView({block:"center"});
    if (card) setHighlight(card.dataset.messageId ?? card.id);
  };
  const jump = (no:number|string, kind:'ticket'|'delivery'|'resolution'|'message'='ticket') => {
    const id = `${dialogId}-${kind}-${no}`;
    if (inConversation) locate(id);
    else { location.current = id; setTab("chat"); }
  };
  function openWork(no:number|undefined, mode:"upload"|"artist"|"automation") {
    setWorkSnapshot(task && task.ticketNo === no ? task : null);
    setWorkTicket(no); setWorkMode(mode); setWorkState('open');
  }
  function reference(no:number, closing=false) {
    const last = closing && buyerTicketMessages(thread?.messages ?? [],no).at(-1);
    if (closing && !last) { setActionError('请刷新后核对买家留言'); return; }
    setResolution(last ? {resolvesTicket:no,jobVersion:task?.ticketNo === no ? task.jobVersion : undefined,buyerMessageId:last.id} : null);
    setActionError('');setNewTicket(false);setResume(null);setQuote(no);
    if (inConversation) field.current?.focus();
    else { location.current = messageFieldId; setTab("chat"); }
  }
  const [highlight, setHighlight] = useState<string | null>(null);
  const located = useRef<string | null>(null);
  const latest = thread?.timeline.length;
  useLayoutEffect(() => {
    const log = history.current;
    if (!log || !inConversation) return;
    if (location.current) {
      if (location.current === messageFieldId) field.current?.focus();
      else locate(location.current);
      location.current = null;
    }
    // The keyboard or an expanded header can shrink the log without a new message.
    const follow = () => { if (followLatest.current) log.scrollTop = log.scrollHeight; };
    follow();
    const observer = new ResizeObserver(follow);
    observer.observe(log);
    return () => observer.disconnect();
  }, [latest, inConversation, messageFieldId]);

  const locateMessage = useCallback((id:string, showActions=false) => {
    const row = Array.from(history.current?.querySelectorAll<HTMLElement>("[data-message-id]") ?? [])
      .find(el => el.dataset.messageId === id);
    if (!row) return false;
    followLatest.current = false;
    const actions = showActions && row.querySelector(`.${styles.ticketActions}`);
    (actions || row).scrollIntoView({block:"center"});
    row.focus({preventScroll:true});
    setHighlight(id);
    return true;
  }, []);
  const requestId = initialTab==='ticket' && thread?.canHandle && !intervention && !readOnly && !initialTicketNo
    ? (pending.find(m=>m.ticketState==='open') ?? working)?.id : undefined;
  useLayoutEffect(() => {
    if (!inConversation || !latest) return;
    if (messageId) {
      if (located.current !== messageId && locateMessage(messageId)) located.current = messageId;
      return;
    }
    if (!located.current && requestId && locateMessage(requestId,true)) located.current = requestId;
  }, [messageId, latest, inConversation, locateMessage, requestId]);
  useEffect(() => {
    if (!highlight) return;
    const timer = window.setTimeout(() => setHighlight(null), 2500);
    return () => window.clearTimeout(timer);
  }, [highlight]);

  useEffect(() => {
    const root = history.current;
    if (!root || !inConversation || !onMessagesRendered || workOpen || preview) return;
    const visible = new Set<string>();
    const markVisible = () => {
      if (visible.size && !document.hidden && document.hasFocus() && dialog.current?.open) {
        onMessagesRendered(order.id, Array.from(visible));
      }
    };
    const observer = new IntersectionObserver(entries => {
      for (const entry of entries) {
        const id = (entry.target as HTMLElement).dataset.incomingId!;
        if (entry.isIntersecting && entry.intersectionRect.height > 0) visible.add(id);
        else visible.delete(id);
      }
      markVisible();
    }, {root});
    root.querySelectorAll("[data-incoming-id]").forEach(el => observer.observe(el));
    document.addEventListener("visibilitychange", markVisible);
    window.addEventListener("focus", markVisible);
    return () => {
      observer.disconnect();
      document.removeEventListener("visibilitychange", markVisible);
      window.removeEventListener("focus", markVisible);
    };
  }, [thread, order.id, onMessagesRendered, workOpen, preview, inConversation]);

  async function addFiles(selection: File[]) {
    if (readOnly || busy.current || !selection.length) return;
    if (files.length + selection.length > MAX_DISPATCH_REVISION_ATTACHMENTS) {
      setActionError("每条消息最多添加 3 个附件"); return;
    }
    const invalid = selection.map(revisionFileError).find(Boolean);
    if (invalid) { setActionError(invalid); return; }
    pinReply();
    busy.current = true;
    setAction("upload");
    setActionError("");
    try {
      for (const file of selection) {
        const attachment = await upload(file, isPsdName(file.name) ? DISPATCH_REVISION_PSD_FOLDER : DISPATCH_REVISION_UPLOAD_FOLDER);
        setFiles(previous => [...previous, attachment]);
      }
    } catch (error) { setActionError(error instanceof Error ? error.message : "附件上传失败，请重新添加"); }
    finally { busy.current = false; setAction(""); }
  }

  async function includePoint(point: ContactPoint) {
    if (readOnly || !canSend || busy.current) return;
    const note = text.trim() ? text.trimEnd() + "\n" + point.text : point.text;
    if (note.length > 3000) { setActionError("消息超过 3000 字，请先精简文字"); return; }
    if (point.image && files.length >= MAX_DISPATCH_REVISION_ATTACHMENTS) {
      setActionError("每条消息最多 3 个附件，可以分条发送"); return;
    }
    if (!quote && initialTicketNo) setQuote(initialTicketNo);
    else pinReply();
    setActionError("");
    busy.current = true;
    setAction("upload");
    try {
      if (point.image) {
        const response = await fetch(point.image, {cache:"no-store"});
        if (!response.ok) throw new Error((await response.json().catch(()=>null))?.message || "局部图暂时无法读取");
        const blob = await response.blob();
        const extension = {"image/png":"png","image/jpeg":"jpg","image/webp":"webp"}[blob.type];
        if (!extension) throw new Error("局部图格式不受支持");
        const file = new File([blob], "问题局部." + extension, {type:blob.type});
        const error = revisionFileError(file);
        if (error) throw new Error(error);
        const attachment = await upload(file, DISPATCH_REVISION_UPLOAD_FOLDER);
        setFiles(previous=>[...previous,attachment]);
      }
      setText(note);
      requestAnimationFrame(()=>field.current?.focus());
    } catch (error) { setActionError(error instanceof Error ? error.message : "添加疑点失败，请重试"); }
    finally { busy.current=false; setAction(""); }
  }

  async function send() {
    if (readOnly || busy.current || !thread?.canSend || staleResolution || staleResume || blockedReply || (resume && loadError) || missingContent) return;
    if (chooseTicket) { setActionError('请选择要补充的工单'); return; }
    if (wait && (!text.trim() || wait.jobVersion !== thread.productionWait?.version || thread.productionWait.until)) {
      setActionError(!text.trim() ? '请填写要确认的问题' : '制作进度已变化，请重新选择等待时长');
      setWait(undefined); return;
    }
    busy.current = true;
    ++loadSequence.current;
    setAction("send");
    setActionError("");
    const body = { description: text.trim(), attachments: files, ...wait, ...(applying ? {newTicket:true} : {}), ...(replyTo ? {quotedTicket:replyTo} : {}), ...resolution,
      ...(adopted && {replyToMessageId:adopted.replyToMessageId,replyFactsRevision:adopted.replyFactsRevision}),
      ...(resume && {resumeIntervention:resume.messageId, buyerMessageId:resume.buyerMessageId}) };
    const payload = JSON.stringify(body);
    if (retry.current.payload !== payload) retry.current = { payload, id: crypto.randomUUID() };
    let conflict = false;
    try {
      const response = await fetch(endpoint, {
        method: "POST", headers: { "Content-Type": "application/json", ...(selfDesk && {'x-dispatch-view':'hall'}) },
        body: JSON.stringify({ ...body, clientId: retry.current.id }),
      });
      conflict = response.status === 409;
      const next = await readThread(response);
      followLatest.current = true;
      setThread(next);setNewTicket(false);setResolution(null);setQuote(null);
      setResume(null);
      setAdopted(null);
      setWait(undefined);
      setText("");
      setFiles([]);
      retry.current = { payload: "", id: "" };
      setLoadError("");
      onSent();
    } catch (error) {
      if (conflict) setResume(null);
      if (conflict && adopted) setAdopted({...adopted,stale:true});
      setActionError(error instanceof Error ? error.message : "发送失败，请重试");
    } finally {
      busy.current = false; setAction("");
      if (conflict) void refresh();
    }
  }

  function reviewLink(message: RevisionMessage) {
    if (!canSend || intervention || workParked || !thread.canHandle || !task || task.ticketNo!==message.ticketNo || message.ticketState!=='working' || !onReview) return null;
    if (task.status==='review') return <Button variant="primary" type="button" onClick={()=>onReview(task.jobId)}>去审核</Button>;
    return task.mode==='automation' ? <Button variant="secondary" type="button" onClick={()=>onReview(task.jobId)}>查看画师进度</Button> : null;
  }
  function ticketActions(message: RevisionMessage) {
    const no = message.ticketNo;
    if (!no || !canSend) return null;
    return <>
      <Button variant="secondary" type="button" disabled={!!action} onClick={()=>reference(no)}>引用工单</Button>
      {!intervention && !workParked && thread.canHandle && task && task.ticketNo === no && message.ticketState === "working" && <>
        {task.mode === "manual" && ["queued","processing","failed"].includes(task.status) && <>
          <Button variant="secondary" type="button" disabled={!!action} onClick={()=>openWork(no,"upload")}>上传手改稿</Button>
          {task.status !== "failed" && <Button variant="secondary" type="button" disabled={!!action} onClick={()=>openWork(no,"automation")}>转交自动画师</Button>}
          <Button variant="secondary" type="button" disabled={!!action} onClick={()=>reference(no,true)}>解决工单</Button>
        </>}
      </>}
      {reviewLink(message)}
      {!intervention && !workParked && thread.canHandle && message.ticketState === "open" && <>
        {working?.ticketNo ? <Button variant="secondary" type="button" onClick={()=>jump(working.ticketNo!)}>等待工单 #{working.ticketNo} 返稿</Button>
          : revisionPending && !('workingTask' in thread) ? <span className="text-white/55">等待当前修稿交付</span>
          : <Button variant="primary" type="button" disabled={!!action} onClick={()=>openWork(no,"artist")}>安排修稿</Button>}
        <Button variant="secondary" type="button" disabled={!!action} onClick={()=>reference(no,true)}>解决工单</Button>
      </>}
    </>;
  }

  function deliveryRow(event: Delivery, inLog = false) {
    const prefix = event === lastDelivery ? (revisionPending ? '上次交付' : '最新交付') + ' · ' : '';
    const title = prefix + deliveryName(event.version);
    const deliveryId = `${dialogId}-delivery-${event.version}`;
    return <article key={deliveryId} id={inLog ? deliveryId : undefined} tabIndex={-1} className={`${styles.delivery} ${highlight === deliveryId && inLog ? 'ring-2 ring-indigo-300' : ''}`}>
      {event.image && <DispatchEffectThumbnail key={event.image} url={event.image} name={title + "效果图"} compact
        onPreview={(url, name) => setPreview({ url, name })} />}
      <div className="min-w-0 grow">
        <h3 className="text-sm font-medium text-indigo-100">{title}</h3>
        <p className="mt-1 flex flex-wrap items-center gap-x-2 text-xs text-white/60">
          {event.handEdited && <span>手改稿</span>}
          {event.submittedBy ? <DispatchAccount profile={event.submittedBy}/> : !event.handEdited && event.designer && <DispatchAccount profile={{name:event.designer}}/>}
          {event.at && <EventTime value={event.at} />}
        </p>
        <div className={styles.links}>
          {tickets.filter(ticket => ticket.ticketDelivery === event.version).map(ticket => <Button key={ticket.id} type="button" onClick={() => jump(ticket.ticketNo!)}>查看工单 #{ticket.ticketNo}</Button>)}
          {!inLog && <Button type="button" onClick={()=>jump(event.version, 'delivery')}>定位交付记录</Button>}
        </div>
      </div>
      {event.image && <FileAction action="view" compact onClick={() => setPreview({url:event.image!, name:title + "效果图"})} />}
    </article>;
  }

  function ticketPanel(ticket: RevisionMessage) {
    if (!thread || !ticket.ticketNo) return null;
    const no = ticket.ticketNo;
    const {notes,chat} = ticketMessageSummary(buyerTicketMessages(thread.messages,no));
    const supplements = notes.filter(m=>!m.ticketNo);
    const latestNote = supplements.at(-1);
    const latestChat = chat.at(-1);
    const requested = thread.timeline.find(event=>event.kind === 'message' && event.id === ticket.id);
    const delivered = deliveries.find(event=>event.version === ticket.ticketDelivery);
    const resolution = thread.messages.find(m=>m.resolvesTicket === no);
    const current = progress?.ticketNo === no ? progress : null;
    const needsCheck = !staffView && ticket.ticketState === 'open' && latestNote && !current && !intervention &&
      !thread.messages.some(m=>m.role!=='buyer' && (!m.quotedTicket || m.quotedTicket===no) && Date.parse(m.createdAt)>Date.parse(latestNote.createdAt));
    const reviews = staffView ? thread.ticketReviews?.filter(event=>event.ticketNo === no).reverse() ?? [] : [];
    const review = reviewLink(ticket);
    const pendingVersion = current?.stage === 'review' && task?.ticketNo === no ? task.jobVersion : null;
    const pendingDraft = reviews.find(event=>event.kind === 'submitted' && event.version === pendingVersion);
    const laterNotes = notesAfterSubmission(notes,pendingDraft?.at);
    const adopted = delivered && reviews.find(event=>event.kind === 'submitted' && event.deliveryVersion === delivered.version);
    const reviewRows = reviews.map(event=><ReviewEvent key={`${event.kind}-${event.version}`} event={event} pending={event.version===pendingVersion}/>);
    return <>
      <section key={no} className={styles.scroll} aria-label={`工单 #${no} 进度`}>
        <div className={styles.progressTop}>
          {tickets.length > 1 ? <WorkspaceSelect label="切换售后工单" value={String(no)}
            options={[...tickets].reverse().map(m=>({value:String(m.ticketNo), label:`工单 #${m.ticketNo} · ${ticketStatus(m,progress)}`, description:summary(m).slice(0,32)}))}
            onChange={value=>setSelectedTicket(Number(value))}/>
            : <strong>工单 #{no} · {ticketStatus(ticket,progress)}</strong>}
          <Button type="button" onClick={()=>jump(no)}>查看沟通</Button>
        </div>
        {requested?.kind === 'message' && requested.version !== null && <p className={styles.context}>针对{deliveryName(requested.version)}</p>}
        <p className={`${styles.request} line-clamp-3`}>{summary(ticket)}</p>
        {(latestNote || latestChat) && <div className="mt-2 text-sm">
          <div className="flex flex-wrap items-center gap-x-4 text-xs">
            {latestNote && <Button type="button" className="py-1.5 text-indigo-200" title="查看最新补充" onClick={()=>jump(latestNote.id,'message')}>买家补充 · {supplements.length} 条</Button>}
            {laterNotes.length > 0 && <Button type="button" className="py-1.5 text-amber-200" title="查看提审后的第一条补充"
              onClick={()=>jump(laterNotes[0].id,'message')}>提审后新增 {laterNotes.length} 条补充</Button>}
            {latestChat && <Button type="button" className="py-1.5 text-white/65" title="定位最近一条沟通" onClick={()=>jump(latestChat.id,'message')}>其他沟通 · {chat.length} 条</Button>}
          </div>
          {latestNote && <p className="line-clamp-3 whitespace-pre-wrap">{latestNote.text}{!!latestNote.attachments.length && ` [附件 ${latestNote.attachments.length} 个]`}</p>}
        </div>}
        <ProgressSteps ticket={ticket} progress={current} staff={!!staffView}/>
        <ol className={styles.events}>
          {needsCheck && <li><EventTime value={latestNote.createdAt}/><span>补充已收到，待核对</span></li>}
          {pendingDraft ? <li><span>当前稿件</span><span className={styles.reviewEvent}>
            <strong className="font-medium text-indigo-200">待审 V{pendingVersion}</strong>
            {task?.staffDraft && <span>手改稿</span>}
          </span></li> : current && (current.reviewCount > 0 || pendingVersion !== null) && <li><span>提审记录</span><span>
            {[current.reviewCount > 0 && `已提审 ${current.reviewCount} 次`,pendingVersion !== null && `待审 V${pendingVersion}`,
              task?.ticketNo === no && task.staffDraft && '手改稿'].filter(Boolean).join(' · ')}</span></li>}
          {resolution && <li><EventTime value={resolution.createdAt} precise={!!reviews.length}/><span><SenderAccount sender={resolution.sender}/> 已解决<br/>{summary(resolution)}
            <Button type="button" onClick={()=>jump(no,'resolution')}>查看解决说明</Button></span></li>}
          {delivered && <li>{delivered.at ? <EventTime value={delivered.at} precise={!!reviews.length}/> : <span>交付记录</span>}
            <span className={styles.reviewEvent}><Button type="button" onClick={()=>jump(delivered.version,'delivery')}>已交付 · {deliveryName(delivered.version)}</Button>
              {adopted && <span className="text-emerald-200">采用 V{adopted.version}</span>}</span></li>}
          {reviewRows.slice(0,4)}
          {reviewRows.length > 4 && <li className={styles.earlier}><details>
            <summary>更早的处理记录（{reviewRows.length-4}）</summary>
            <ol className={styles.events}>{reviewRows.slice(4)}</ol>
          </details></li>}
          <li><EventTime value={ticket.createdAt} precise={!!reviews.length}/><span><SenderAccount sender={ticket.sender}/> 提交工单</span></li>
        </ol>
        {delivered?.image && <DispatchEffectThumbnail key={delivered.image} url={delivered.image} name={deliveryName(delivered.version) + '效果图'} onPreview={(url,name)=>setPreview({url,name})}/>}
      </section>
      {review && <footer className={styles.actions}>{review}</footer>}
    </>;
  }

  function showMessage(id:string) {
    const ticket = messages.get(id)?.ticketNo;
    if (ticket) jump(ticket);
    else jump(id,'message');
  }

  function locateQuestion(no:number) {
    const last = buyerTicketMessages(thread?.messages ?? [],no).at(-1);
    if (!last || !locateMessage(last.id)) return;
    if (canSend && !text && !files.length && !action && !resolution && !resume) setQuote(no);
  }

  const conversation = (
    <div className={embedded ? "flex max-h-[90dvh] flex-col" : styles.workspace}>
      {!embedded && <header className={styles.header}>
        <div className={styles.heading}>
          <h2 id={titleId}>{preDelivery ? "订单沟通" : readOnly ? "买家工单记录" : selfDesk ? "售后工单 · 管理员处理" : inChat ? "售后工单" : "申请售后工单"}</h2>
          {readOnly && thread?.canHandle && ["delivered", "completed"].includes(order.status) && <Link href={"/dispatch?view=hall&chat=1&order="+encodeURIComponent(order.id)} className="text-xs text-indigo-200">处理工单</Link>}
          {!intervention && !workParked && !readOnly && thread?.canHandle && order.status === "delivered" && !tickets.length && <Button type="button" onClick={() => openWork(undefined,"artist")} variant="secondary">发起修稿</Button>}
          <CloseButton type="button" aria-label="关闭工单窗口" disabled={!!action} onClick={requestClose} title="关闭" />
        </div>
        <div className={styles.identity}>
          <Image src={order.sourceImageUrl} alt="" width={48} height={52} unoptimized className="rounded object-cover" />
          <div className="min-w-0">
            <h3 title={order.title} className="truncate font-semibold">{order.title}</h3>
            <OrderNumber orderNumber={order.orderNumber} onCopy={copyOrderNumber} compact/>
          </div>
          <div className={styles.orderMeta}>
            <DeliveryTimeBadge hours={order.deliveryHours}/>
            <p title={format}>{format}</p>
          </div>
        </div>
        <div className={styles.people}>
          {staffView && buyer && <DispatchAccount profile={buyer} identityLabel="买家"/>}
          {staffView && (!intervention && !readOnly && order.canAssign ?
            <DispatchArtistPicker order={{...order,designerName:order.designerName ?? null}} identityLabel={task?.staffDraft ? '接单画师' : '画师'} onSaved={()=>void refresh()}/> :
            (order.afterSaleAssignment || artist) && <DispatchAccount profile={order.afterSaleAssignment ? order.afterSaleAssignment.artist ?? {name:'画师已不可用'} : artist} identityLabel={order.afterSaleAssignment ? '售后画师' : task?.staffDraft ? '接单画师' : '画师'}/>)}
          {activeTab === 'progress' ? (viewingResolved && outstanding > 0 && <p>另有 {outstanding} 张未结</p>)
            : focusTicket ? <Button type="button" onClick={()=>jump(focusTicket.ticketNo!)} title="定位当前工单">#{focusTicket.ticketNo} · {ticketStatus(focusTicket,progress)}</Button>
            : !intervention && <p>{headerStatus}</p>}
        </div>
        {availableTabs.length > 1 && <nav className={styles.tabs} aria-label="订单信息">
          {availableTabs.map(key=><Button type="button" key={key} aria-pressed={activeTab === key} onClick={()=>setTab(key)}>{tabs[key]}</Button>)}
        </nav>}
      </header>}
      {inConversation && reception && <div className="shrink-0 border-b border-white/10 px-4 py-2 text-xs text-white/75">
        <div className="flex flex-wrap items-center justify-between gap-2">
          {staffView && <span role="status">{reception.phase?servicePhases[reception.phase]:reception.human ? reception.reason || '人工接待' : reception.pending ? '正在整理留言' : '订单助手'}</span>}
          {reception.canManage && !readOnly && <Button type="button" variant="secondary" disabled={!!action || (!!intervention && reception.human)}
            onClick={()=>void toggleReception()}>{reception.human?'恢复自动接待':'人工接管'}</Button>}
        </div>
        {staffView && reception.handoff && <ServiceHandoff info={reception.handoff}/>}
        <details className="mt-1 max-h-32 overflow-auto leading-5 [overflow-wrap:anywhere]">
          <summary className="cursor-pointer text-white/90">当前要求 · {reception.summary.template} · {reception.summary.finish}</summary>
          <p>交付：{reception.summary.delivery} · {reception.summary.confirmed?'工艺已确认':'按下单工艺'}</p>
          <p className="whitespace-pre-wrap">下单与补充：{reception.summary.original || '按原图制作'}</p>
          {reception.summary.changes.map(change=><p key={change.field}>修改：{change.note}</p>)}
          {staffView && reception.summary.pending && <p>待核对：最新留言</p>}
        </details>
      </div>}
      {intervention && <div className={styles.intervention}>
        <span role="status">{staffView ? '已暂停，等待处理' : '订单已暂停，正在跟进'}</span>
        <Button type="button" onClick={()=>showMessage(intervention.messageId)}>查看原留言</Button>
        {intervention.messageId !== intervention.buyerMessageId && <Button type="button" onClick={()=>showMessage(intervention.buyerMessageId)}>最新留言</Button>}
      </div>}
      {workParked && <div className={styles.intervention}>
        <span role="status">{workTicket && `工单 #${workTicket} · `}{workStillCurrent ? '修稿草稿已保留在此窗口' : '任务已更新，原草稿不能提交'}</span>
        {!intervention && workStillCurrent && canSend && thread.canHandle && <Button type="button" disabled={!!action || !!loadError || staleResume}
          onClick={()=>setWorkState('open')}>继续修稿</Button>}
        <Button type="button" disabled={!!action} onClick={()=>{
          if (window.confirm('放弃修稿草稿和已选文件吗？')) setWorkState('closed');
        }}>放弃草稿</Button>
      </div>}
      {activeTab === 'progress' && selected && ticketPanel(selected)}
      {activeTab === 'deliveries' && <section aria-label="稿件与交付" className={styles.scroll}>
        {revisionPending && !intervention && <p className={styles.pending}>{working ? `工单 #${working.ticketNo} · ${ticketStatus(working,progress)}` : '修稿处理中'}，新稿尚未交付</p>}
        {[...deliveries].reverse().map(event=>deliveryRow(event))}
      </section>}
      {inConversation && (tickets.length > 0 || (!readOnly && thread?.canApply && inChat)) && <div className="flex flex-wrap items-start justify-between gap-2 border-b border-white/10 px-4 py-2 text-xs">
        {tickets.length > 0 && <details className="min-w-0 flex-1 open:basis-full">
          <summary className="cursor-pointer py-1.5">工单记录 · {outstanding > 0 && outstanding < tickets.length && `共 ${tickets.length} 张 · `}
            {outstanding > 0 ? <span className="text-amber-200">{outstanding} 张未结</span> : <span className="text-emerald-200">{tickets.length} 张已解决</span>}
          </summary>
          <ol className="max-h-[min(25dvh,13rem)] divide-y divide-white/10 overflow-y-auto overscroll-contain">{[...tickets].reverse().sort((a,b)=>Number(a.ticketState==='resolved')-Number(b.ticketState==='resolved')).map(m=><li key={m.id}>
            <Button type="button" className="flex w-full items-center gap-2 rounded-md px-1 py-2 text-left hover:bg-white/5" onClick={e=>{e.currentTarget.closest("details")?.removeAttribute("open");jump(m.ticketNo!);}}>
              <span className="min-w-0 flex-1"><span className="block truncate">#{m.ticketNo} · {summary(m)}</span><span className="text-[11px] text-white/55"><EventTime value={m.createdAt}/></span></span>
              <TicketStatus message={m} progress={progress}/>
            </Button></li>)}</ol></details>}
        {needsReply.length===1 && <Button type="button" className="min-h-8 text-indigo-200" onClick={()=>locateQuestion(needsReply[0])}>待回复 #{needsReply[0]}</Button>}
        {needsReply.length>1 && <div className="w-32"><WorkspaceSelect label="定位待回复工单" value="" onChange={value=>locateQuestion(Number(value))}
          options={[{value:'',label:`${needsReply.length} 张待回复`,disabled:true},...needsReply.map(no=>({value:String(no),label:`工单 #${no}`}))]}/></div>}
        {!readOnly && thread?.canApply && inChat && <Button type="button" disabled={!!action} variant="secondary" className="ml-auto" onClick={()=>{setNewTicket(true);setQuote(null);setResolution(null);field.current?.focus();}}>申请新工单</Button>}
      </div>}
      {!!thread?.timeline.length && <div ref={history} hidden={!inConversation} role="log" tabIndex={0} aria-label="交付与售后时间线" aria-live="polite"
        onScroll={event => { const el = event.currentTarget; if (!el.hidden) followLatest.current = el.scrollHeight - el.clientHeight - el.scrollTop < 72; }}
        className={"min-h-0 grow space-y-3 overflow-y-auto overscroll-contain px-4 py-4 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-indigo-300 sm:px-5 " + (embedded ? "bg-transparent" : styles.log)} style={embedded ? {maxHeight:"min(42dvh, 340px)"} : undefined}>
        {thread.timeline.map(event => {
          if (event.kind === "receipt") return <article key="receipt" className="border-t border-white/10 pt-3 text-center text-xs text-white/65">
            {event.buyer ? <DispatchAccount profile={buyer ?? {name:event.buyer}}/> : "买家"} 已确认收货 {event.at && <EventTime value={event.at} />}
          </article>;
          if (event.kind === "delivery") return deliveryRow(event, true);
          const message = messages.get(event.id);
          if (!message) return null;
          const own = message.isOwn;
          const alignRight = embedded ? message.role !== "buyer" : own;
          const roleLabel = own ? "我" : message.role === "buyer" && message.sender.name !== "买家" ? "买家" : undefined;
          const origin = tickets.find(m=>m.ticketNo === message.quotedTicket);
          const currentTask = task && message.ticketNo === task.ticketNo && message.ticketState === 'working' ? task : null;
          return <article key={message.id} data-message-id={message.id} data-incoming-id={own ? undefined : message.id} id={message.ticketNo ? dialogId + "-ticket-" + message.ticketNo : message.resolvesTicket ? `${dialogId}-resolution-${message.resolvesTicket}` : `${dialogId}-message-${message.id}`} tabIndex={-1} className={`flex items-start gap-2.5 ${alignRight ? "flex-row-reverse" : ""}`}>
            <div className={`flex min-w-0 max-w-full flex-col ${alignRight ? "items-end" : "items-start"}`}>
              <div className={`mb-1 flex max-w-full flex-wrap items-center gap-1.5 text-xs text-white/65 ${alignRight ? "flex-row-reverse text-right" : ""}`}>
                <SenderAccount sender={message.sender} label={roleLabel}/>
                <EventTime value={message.createdAt} />
              </div>
              <div className="flex max-w-full items-end gap-1">
              <div className={`min-w-0 space-y-2 rounded-md px-3 py-2 ${highlight === message.id ? "ring-2 ring-indigo-300" : ""} ${alignRight ? "rounded-tr-sm bg-[#302d39]" : "rounded-tl-sm bg-white/[.08]"}`}>
                {message.id.startsWith("ticket-") && <p className="text-xs font-medium text-indigo-100">历史售后申请</p>}
                {message.role === "buyer" && event.version !== null && <p className="text-[11px] text-indigo-200/75">{event.version === 0 ? "首次交付反馈" : `第 ${event.version} 次返稿反馈`}</p>}
                {message.ticketNo && <div className="mb-1 flex flex-wrap items-baseline gap-2 border-b border-white/15 pb-1.5 text-xs">
                  <strong>售后工单 #{message.ticketNo}</strong>
                  {message.ticketDelivery ? <Button type="button" className="hover:underline" title="查看对应返稿" onClick={()=>jump(message.ticketDelivery!, 'delivery')}><TicketStatus message={message}/></Button>
                    : <TicketStatus message={message} progress={progress}/>}
                  {currentTask && progress && <span className="flex w-full flex-wrap gap-x-2 gap-y-1 break-words text-white/70">
                    {currentTask.staffDraft ? <span>手改稿</span> : embedded && currentTask.artistName && artist && <DispatchAccount profile={artist} identityLabel="画师"/>}
                    {progress.reviewCount > 0 && <span>{progress.stage === 'review' ? `第 ${progress.reviewCount} 次提审 · V${currentTask.jobVersion}` : `已提审 ${progress.reviewCount} 次`}</span>}
                  </span>}
                  {message.ticketState === 'resolved' && !message.ticketDelivery && thread.messages.some(m=>m.resolvesTicket===message.ticketNo) &&
                    <Button type="button" className="text-indigo-200" onClick={()=>jump(message.ticketNo!,'resolution')}>查看解决说明</Button>}
                </div>}
                {origin && <Button type="button" className="block max-w-full truncate border-l-2 border-indigo-300/65 pl-2 text-xs text-indigo-200" onClick={()=>jump(origin.ticketNo!)}>引用 #{origin.ticketNo} · {summary(origin)}</Button>}
                {message.resolvesTicket && <p className="text-xs text-emerald-200">已解决工单 #{message.resolvesTicket}</p>}
                {message.text && <p className="whitespace-pre-wrap break-words text-sm leading-6">{message.text}</p>}
                {!!message.attachments?.length && <div className="flex flex-wrap gap-2">{message.attachments.map((item, i) => isRevisionPsd(item) ? <PsdAttachment key={i} file={item} /> :
                  <Button key={i} type="button" onClick={() => setPreview(item)} aria-label={`查看图片 ${item.name}`}>
                    <Image src={item.url} alt={item.name} width={104} height={96} unoptimized className="h-24 w-24 rounded-lg object-contain" />
                  </Button>)}</div>}
                {message.ticketNo && canSend && <div className={styles.ticketActions}>{ticketActions(message)}</div>}
              </div>
              <CopyMessage message={message} />
              </div>
            </div>
          </article>;
        })}
      </div>}
      {!thread && !loadError && <p role="status" className="p-5 text-sm text-white/60">正在加载工单…</p>}
      {loadError && <div role="status" className="flex items-center justify-between gap-3 px-5 py-2 text-xs text-amber-200">{loadError}<Button type="button" onClick={() => void refresh()} className="underline">重试</Button></div>}
      {canSend && inConversation && <form onSubmit={e => { e.preventDefault(); void send(); }} className="mt-auto shrink-0 space-y-2 overflow-y-auto border-t border-white/[.07] px-4 py-3 sm:px-5">
        {staleResume ? <div role="alert" className="flex flex-wrap items-center justify-between gap-2 text-xs text-amber-200">
          {intervention ? '留言或处理状态已更新，草稿已保留。' : '暂停已解除，草稿已保留。'}
          <Button type="button" variant="secondary" disabled={!!action} onClick={()=>{
            if (intervention && !locateMessage(intervention.buyerMessageId)) return;
            setResume(null);setActionError('');
          }}>{intervention ? '核对新留言' : '继续回复'}</Button>
        </div> : intervention?.canResume && <div className={styles.resume}>
          <label><input type="checkbox" checked={!!resume} disabled={!!action || !!loadError || chooseTicket} onChange={e=>{
            setResume(e.target.checked ? intervention : null);setActionError('');
          }}/>已核对最新留言，回复后解除暂停</label>
          {intervention.willQueue && <span>解除后将重新排队</span>}
        </div>}
        {!intervention && preDelivery && thread.productionWait && <div className="flex flex-wrap items-center justify-between gap-1 text-xs text-white/70">
          {thread.productionWait.until ? <><span role="status">等买家回复至 <EventTime value={thread.productionWait.until}/></span>
            {reception?.canManage && reception.phase==='buyer' && <WorkspaceSelect label="调整等待时间" disabled={!!action} value=""
              options={[{value:'',label:'调整等待时间',disabled:true},...replyWaitOptions.map(minutes=>({value:String(minutes),label:`再等 ${minutes} 分钟`}))]}
              onChange={value=>void toggleReception(Number(value))}/>}</> : <>
            <span>制作安排</span>
            <WorkspaceSelect label="等待买家回复" disabled={!!action} value={String(wait?.waitMinutes ?? 0)}
              options={[{value:'0',label:'仅发消息'},...replyWaitOptions.map(minutes=>({value:String(minutes),label:`等回复 ${minutes} 分钟`}))]}
              onChange={value=>setWait(Number(value) ? {waitMinutes:Number(value),jobVersion:thread.productionWait!.version} : undefined)}/>
          </>}
        </div>}
        {chooseTicket && <WorkspaceSelect label="选择要回复的工单" disabled={!!action} value="" options={[{value:'',label:'选择要回复的工单', disabled:true},...(staffView ? tickets : pending).map(m=>({value:String(m.ticketNo),label:`#${m.ticketNo} · ${summary(m).slice(0,30)}`}))]}
          onChange={value=>{setActionError('');reference(Number(value));}}/>}
        {(newTicket || quoted) && <div className="flex items-center gap-2 text-xs text-indigo-200"><span className="min-w-0 flex-1 truncate">{newTicket ? "申请新工单" : resolve ? `填写 #${resolve} 的解决说明` : `引用 #${quote} · ${summary(quoted!)}`}</span>
          <Button variant="secondary" type="button" disabled={!!action} onClick={()=>{setNewTicket(false);setQuote(staffView && tickets.length>1 ? 'choose' : null);setResolution(null);setResume(null);setActionError('');}}>取消</Button></div>}
        {changedTask ? <p role="alert" className="text-xs text-amber-200">工单进度已变化，请重新选择处理方式。</p>
          : resolution && unseen.length > 0 && <div role="alert" className="flex flex-wrap items-center justify-between gap-2 text-xs text-amber-200">
            买家新增 {unseen.length} 条留言，草稿已保留。
            <Button type="button" variant="secondary" disabled={!!action} onClick={()=>{
              if (!locateMessage(unseen[0].id)) return;
              setActionError('');setResolution({...resolution,buyerMessageId:unseen.at(-1)!.id});
            }}>核对新留言</Button>
          </div>}
        {!!contactPoints?.length && <details className="text-xs text-white/70" open={!text && !files.length || undefined}>
          <summary className="w-fit cursor-pointer py-1">引用待核对项</summary>
          <ul className="mt-1 grid max-h-36 gap-1 overflow-y-auto">{contactPoints.map((point,index) => <li key={index}>
            <Button type="button" disabled={!!action} onClick={()=>void includePoint(point)} aria-label={"引用 " + point.text}
              className="flex w-full items-center gap-2 rounded-lg px-2 py-1 text-left hover:bg-white/[.07]">
            {point.preview && <Image src={point.preview} alt="" width={48} height={32} unoptimized className="h-8 w-12 shrink-0 rounded object-contain"/>}
              <span>{point.text}</span>
            </Button>
          </li>)}</ul>
        </details>}
        {staleReply && !loadError ? <div role="alert" className="flex flex-wrap items-center justify-between gap-2 text-xs text-amber-200">
          留言或订单状态已变化，拟答草稿已保留。
          <Button type="button" variant="secondary" disabled={!!action} onClick={()=>{
            if (latestMessage && !locateMessage(latestMessage.id)) return;
            setAdopted(null);setActionError('');
          }}>核对后自行回复</Button>
        </div> : suggested && !loadError && !action && !text && !files.length && !adopted && !contactPoints?.length &&
          <div className="flex items-center justify-between gap-3 text-xs leading-5 text-white/75">
            <span>{suggested.text}</span>
            <Button type="button" className="min-h-8 shrink-0 text-indigo-200 hover:text-white" onClick={()=>{
              if (busy.current || field.current?.value) return;
              pinReply();setActionError('');setText(suggested.text);
              setAdopted({replyToMessageId:suggested.replyToMessageId,replyFactsRevision:suggested.replyFactsRevision});
              field.current?.focus();
            }}>采用拟答</Button>
          </div>}
        <label htmlFor={messageFieldId} className="sr-only">{inChat ? "消息" : "问题描述"}</label>
        <DispatchImageField revisionFiles label="附件" files={files} limit={MAX_DISPATCH_REVISION_ATTACHMENTS}
          busy={!!action} onUpload={selection => void addFiles(selection)}
          onPreview={(url, name) => setPreview({url, name})}
          onRemove={index => setFiles(current => current.filter((_, i) => i !== index))}
          counter={`${text.length}/3000`}
          footerAction={<Button variant="primary" type="submit" disabled={!!action || staleResolution || staleResume || blockedReply || (!!resume && !!loadError) || chooseTicket || missingContent}>{action === "send" ? "发送中…" : resume ? "回复并解除暂停" : applying ? "提交工单" : resolve ? `回复并解决 #${resolve}` : "发送"}</Button>}>
        <ChatTextarea ref={field} id={messageFieldId} value={text} disabled={!!action} onChange={e => {if (e.target.value) pinReply(); else setAdopted(null); setText(e.target.value);}} rows={inChat ? 2 : 4}
          enterToSend={inChat && !applying && !resolve && !resume && !adopted}
          maxLength={3000} placeholder={placeholder}
          />
        </DispatchImageField>
        {actionError && !staleResolution && !staleReply && <p role="alert" className="text-xs text-rose-200">{actionError}</p>}
      </form>}
      {readOnly && thread && !thread.messages.length && <p className="px-5 py-5 text-center text-sm text-white/65">这张订单还没有买家工单消息</p>}
      {inConversation && thread && !readOnly && !thread.canSend && <p className="border-t border-white/10 px-5 py-3 text-center text-xs text-white/55">当前会话仅供查看</p>}
    </div>
  );
  if (embedded) return <section aria-label="买家工单记录">{conversation}
    {preview && <FeedbackImagePreview zoomable image={preview} close={() => setPreview(null)} />}
  </section>;

  return <dialog ref={dialog} aria-labelledby={titleId}
    onDragEnter={event => {
      if (!event.dataTransfer.types.includes("Files")) return;
      event.preventDefault();
      dragDepth.current++;
      setDraggingFiles(true);
    }}
    onDragLeave={() => {
      dragDepth.current = Math.max(0, dragDepth.current - 1);
      if (!dragDepth.current) setDraggingFiles(false);
    }}
    onDragOver={event => {
      if (!event.dataTransfer.types.includes("Files")) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = canSend && !busy.current ? "copy" : "none";
    }}
    onDrop={event => {
      dragDepth.current = 0;
      setDraggingFiles(false);
      if (event.defaultPrevented || !event.dataTransfer.types.includes("Files")) return;
      event.preventDefault();
      if (canSend) { setTab("chat"); void addFiles(Array.from(event.dataTransfer.files)); }
    }}
    onCancel={event => { event.preventDefault(); event.stopPropagation(); requestClose(); }}
    onClick={event => { if (event.target === dialog.current && !busy.current) {
      const rect = dialog.current.getBoundingClientRect();
      if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) requestClose();
    } }}
    className={`${modal.panel} ${modal.workspace} fixed inset-0 m-auto w-[calc(100%_-_1.5rem)] max-w-[524px] p-0 backdrop:bg-black/75 backdrop:backdrop-blur-sm`}>
    {draggingFiles && canSend && !action &&
      <div className="pointer-events-none absolute inset-1 z-10 grid place-items-center rounded-xl border-2 border-dashed border-indigo-300 bg-[#101522]/90 text-sm font-medium text-indigo-100">
        松开即可添加图片或 PSD
      </div>}
    {conversation}
    {/* Suspend the native dialog and its effects without discarding the selected files or repair brief. */}
    {!readOnly && workState !== 'closed' && <Activity mode={workParked ? 'hidden' : 'visible'}>
      <DispatchAfterSaleWork selfDesk={selfDesk} onReview={id=>{setWorkState('closed'); onReview?.(id);}} initialMode={workMode} activeTask={workSnapshot} orderId={order.id} ticketNo={workTicket}
      buyerMessages={workTicket ? buyerTicketMessages(thread?.messages ?? [],workTicket) : []}
      onPreview={(url,name)=>setPreview({url,name})} onRefresh={()=>void refresh()} onClose={() => setWorkState('closed')} onSent={() => {
      window.dispatchEvent(new Event("dispatchOrdersChanged")); void refresh();
    }} /></Activity>}
    {preview && <FeedbackImagePreview zoomable image={preview} close={() => setPreview(null)} />}
  </dialog>;
}
