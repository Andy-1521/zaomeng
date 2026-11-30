import { mkdir, readFile, writeFile } from 'fs/promises';
import { join } from 'path';
import { randomUUID } from 'crypto';
import type { SupportTicketPriority, SupportTicketStatus, SupportTicketType } from '@/storage/database/supportTicketManager';
import type { DispatchRevisionAttachment } from '@/lib/dispatchRevision';
import { listPreviewDispatchOrders } from './localPreviewDispatchOrders';

export type DevPreviewSupportTicket = {
  id: string;
  userId: string;
  username?: string | null;
  userEmail?: string | null;
  type: SupportTicketType;
  title: string;
  description: string;
  attachments?: DispatchRevisionAttachment[] | null;
  priority: SupportTicketPriority;
  status: SupportTicketStatus;
  relatedOrderNumber: string | null;
  pageUrl: string | null;
  contact: string | null;
  adminNote: string | null;
  handledBy?: string | null;
  handledAt?: string | null;
  createdAt: string;
  updatedAt: string | null;
};

type SupportTicketCache = {
  tickets?: DevPreviewSupportTicket[];
};

function getCachePath() {
  return join(process.cwd(), '.cache', 'support-tickets-preview.json');
}

async function readCache(): Promise<SupportTicketCache> {
  try {
    const raw = await readFile(getCachePath(), 'utf8');
    const parsed = JSON.parse(raw) as SupportTicketCache;
    return { tickets: Array.isArray(parsed.tickets) ? parsed.tickets : [] };
  } catch {
    return { tickets: [] };
  }
}

async function writeCache(cache: SupportTicketCache) {
  await mkdir(join(process.cwd(), '.cache'), { recursive: true });
  await writeFile(getCachePath(), JSON.stringify({ tickets: cache.tickets || [] }, null, 2));
}

export function isLocalSupportPreviewRequest(url: { hostname: string }) {
  const isLocalHost = url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname === '::1';
  const isLocalWorkspace = process.cwd().startsWith('/Users/andy/Documents/zaomeng/');
  return isLocalHost && isLocalWorkspace;
}

async function partitionPreviewTickets() {
  const [cache, orders] = await Promise.all([readCache(), listPreviewDispatchOrders()]);
  const buyersByOrder = new Map((orders || []).map(order => [order.orderNumber, order.userId]));
  const feedback: DevPreviewSupportTicket[] = [];
  const dispatch: DevPreviewSupportTicket[] = [];
  for (const ticket of cache.tickets || []) {
    const isDispatch = ticket.pageUrl === '/dispatch' && ticket.relatedOrderNumber
      && buyersByOrder.get(ticket.relatedOrderNumber) === ticket.userId;
    (isDispatch ? dispatch : feedback).push(ticket);
  }
  return { feedback, dispatch };
}

export async function listLegacyDispatchPreviewTickets() {
  return (await partitionPreviewTickets()).dispatch;
}

export async function listDevPreviewSupportTickets(options: {
  userId?: string;
  status?: SupportTicketStatus | 'all';
  priority?: SupportTicketPriority | 'all';
  type?: SupportTicketType | 'all';
  keyword?: string;
  limit?: number;
}) {
  const { feedback } = await partitionPreviewTickets();
  const keyword = (options.keyword || '').trim().toLowerCase();
  const limit = Math.max(1, Math.min(200, options.limit || 80));
  return feedback
    .filter((ticket) => !options.userId || ticket.userId === options.userId)
    .filter((ticket) => !options.status || options.status === 'all' || ticket.status === options.status)
    .filter((ticket) => !options.priority || options.priority === 'all' || ticket.priority === options.priority)
    .filter((ticket) => !options.type || options.type === 'all' || ticket.type === options.type)
    .filter((ticket) => {
      if (!keyword) return true;
      return [ticket.title, ticket.description, ticket.relatedOrderNumber || '', ticket.username || '', ticket.userEmail || '']
        .some((value) => value.toLowerCase().includes(keyword));
    })
    .sort((left, right) => Date.parse(right.createdAt) - Date.parse(left.createdAt))
    .slice(0, limit);
}

export async function createDevPreviewSupportTicket(data: {
  userId: string;
  username?: string | null;
  userEmail?: string | null;
  type: SupportTicketType;
  title: string;
  description: string;
  attachments?: DispatchRevisionAttachment[];
  priority: SupportTicketPriority;
  relatedOrderNumber?: string | null;
  pageUrl?: string | null;
  contact?: string | null;
}) {
  const cache = await readCache();
  const now = new Date().toISOString();
  const ticket: DevPreviewSupportTicket = {
    id: randomUUID(),
    userId: data.userId,
    username: data.username || null,
    userEmail: data.userEmail || null,
    type: data.type,
    title: data.title,
    description: data.description,
    attachments: data.attachments?.length ? data.attachments : null,
    priority: data.priority,
    status: 'pending',
    relatedOrderNumber: data.relatedOrderNumber || null,
    pageUrl: data.pageUrl || null,
    contact: data.contact || null,
    adminNote: null,
    handledBy: null,
    handledAt: null,
    createdAt: now,
    updatedAt: null,
  };
  await writeCache({ tickets: [ticket, ...(cache.tickets || [])].slice(0, 200) });
  return ticket;
}

export async function updateDevPreviewSupportTicket(data: {
  id: string;
  status?: SupportTicketStatus;
  priority?: SupportTicketPriority;
  adminNote?: string | null;
  handledBy: string;
}) {
  const { feedback } = await partitionPreviewTickets();
  if (!feedback.some(ticket => ticket.id === data.id)) throw new Error('问题反馈不存在');
  const cache = await readCache();
  const now = new Date().toISOString();
  let updated: DevPreviewSupportTicket | null = null;
  const tickets = (cache.tickets || []).map((ticket) => {
    if (ticket.id !== data.id) return ticket;
    updated = {
      ...ticket,
      status: data.status || ticket.status,
      priority: data.priority || ticket.priority,
      adminNote: data.adminNote !== undefined ? data.adminNote : ticket.adminNote,
      handledBy: data.handledBy,
      handledAt: now,
      updatedAt: now,
    };
    return updated;
  });

  if (!updated) throw new Error('问题反馈不存在');
  await writeCache({ tickets });
  return updated;
}
