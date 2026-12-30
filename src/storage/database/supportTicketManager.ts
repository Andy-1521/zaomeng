import { and, desc, eq, getTableColumns, sql, type SQL } from "drizzle-orm";
import { randomUUID } from "crypto";
import { getDb } from "./client";
import { supportTickets, supportMessages } from "./shared/schema";
import type { SupportTicket } from "./shared/schema";
import type { DispatchRevisionAttachment } from "@/lib/dispatchRevision";

export const supportHandoff = 'system:support-pending';
export const generalFeedback = sql`NOT EXISTS (
  SELECT 1 FROM dispatch_orders d
  WHERE ${supportTickets.pageUrl} = '/dispatch'
    AND d.order_number = ${supportTickets.relatedOrderNumber}
    AND d.user_id = ${supportTickets.userId}
)`;

export const SUPPORT_TICKET_TYPES = ["payment", "points", "account", "generation", "plugin", "market", "other"] as const;
export const SUPPORT_TICKET_PRIORITIES = ["normal", "urgent"] as const;
export const SUPPORT_TICKET_STATUSES = ["pending", "processing", "resolved", "closed"] as const;

export type SupportTicketType = typeof SUPPORT_TICKET_TYPES[number];
export type SupportTicketPriority = typeof SUPPORT_TICKET_PRIORITIES[number];
export type SupportTicketStatus = typeof SUPPORT_TICKET_STATUSES[number];

type CreateSupportTicketInput = {
  userId: string;
  type: SupportTicketType;
  title: string;
  description: string;
  attachments?: DispatchRevisionAttachment[];
  priority: SupportTicketPriority;
  relatedOrderNumber?: string | null;
  pageUrl?: string | null;
  contact?: string | null;
};

type ListSupportTicketsOptions = {
  userId?: string;
  status?: SupportTicketStatus | "all";
  priority?: SupportTicketPriority | "all";
  type?: SupportTicketType | "all";
  keyword?: string;
  limit?: number;
  recentUpdates?: boolean;
};

type UpdateSupportTicketInput = {
  id: string;
  status?: SupportTicketStatus;
  priority?: SupportTicketPriority;
  adminNote?: string | null;
  handledBy: string;
};

export function normalizeSupportTicketType(value: unknown): SupportTicketType {
  return SUPPORT_TICKET_TYPES.includes(value as SupportTicketType) ? value as SupportTicketType : "other";
}

export function normalizeSupportTicketPriority(value: unknown): SupportTicketPriority {
  return value === "urgent" ? "urgent" : "normal";
}

export function normalizeSupportTicketStatus(value: unknown): SupportTicketStatus | null {
  return SUPPORT_TICKET_STATUSES.includes(value as SupportTicketStatus) ? value as SupportTicketStatus : null;
}

function cleanText(value: unknown, maxLength: number) {
  if (typeof value !== "string") return "";
  return value.replace(/\s+/g, " ").trim().slice(0, maxLength);
}

function cleanOptionalText(value: unknown, maxLength: number) {
  const cleaned = cleanText(value, maxLength);
  return cleaned || null;
}

export function normalizeSupportTicketInput(value: unknown): Omit<CreateSupportTicketInput, "userId"> {
  const record = value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
  return {
    type: normalizeSupportTicketType(record.type),
    title: cleanText(record.title, 120),
    description: cleanText(record.description, 4000),
    priority: "normal",
    relatedOrderNumber: null,
    pageUrl: cleanOptionalText(record.pageUrl, 500),
    contact: null,
  };
}

export function assertSupportTicketInput(input: Omit<CreateSupportTicketInput, "userId">) {
  if (input.title.length < 3) {
    throw new Error("请填写至少 3 个字的问题标题");
  }

  if (input.description.length < 8) {
    throw new Error("请补充更具体的问题描述");
  }
}

function supportConditions(options: ListSupportTicketsOptions) {
  const conditions: SQL<unknown>[] = [generalFeedback];

  if (options.userId) conditions.push(eq(supportTickets.userId, options.userId));
  if (options.status && options.status !== "all") conditions.push(eq(supportTickets.status, options.status));
  if (options.priority && options.priority !== "all") conditions.push(eq(supportTickets.priority, options.priority));
  if (options.type && options.type !== "all") conditions.push(eq(supportTickets.type, options.type));

  const keyword = cleanText(options.keyword, 120);
  if (keyword) {
    const pattern = `%${keyword.replace(/[!%_]/g, "!$&")}%`;
    conditions.push(sql`(${supportTickets.title} LIKE ${pattern} ESCAPE '!' OR ${supportTickets.description} LIKE ${pattern} ESCAPE '!' OR ${supportTickets.relatedOrderNumber} LIKE ${pattern} ESCAPE '!')`);
  }

  if (options.recentUpdates) conditions.push(sql`(${supportTickets.status} <> 'pending' OR ${supportTickets.adminNote} IS NOT NULL)`);
  return conditions;
}

export type AdminSupportOptions = ListSupportTicketsOptions & { page: number; pageSize: number };
export function emptySupportCounts() { return { all:0, pending:0, processing:0, resolved:0, closed:0, urgent:0 }; }

export async function queryAdminSupportQueue(db: Awaited<ReturnType<typeof getDb>>, options: AdminSupportOptions) {
  const conditions = and(...supportConditions(options));
  return db.transaction(async tx => {
    const totals = await tx.select({status:supportTickets.status, priority:supportTickets.priority, total:sql<number>`COUNT(*)`})
      .from(supportTickets).where(generalFeedback).groupBy(supportTickets.status, supportTickets.priority);
    const counts = emptySupportCounts();
    for (const row of totals) {
      const count = Number(row.total);
      counts.all += count;
      const status = normalizeSupportTicketStatus(row.status);
      if (status) counts[status] += count;
      if (row.priority === 'urgent') counts.urgent += count;
    }
    const [matched] = await tx.select({count:sql<number>`COUNT(*)`}).from(supportTickets).where(conditions);
    const total = Number(matched.count);
    const page = Math.min(options.page, Math.max(1, Math.ceil(total / options.pageSize)));
    const active = sql`${supportTickets.status} IN ('pending','processing')`;
    const data = await tx.select().from(supportTickets).where(conditions)
      .orderBy(desc(active), desc(sql`${supportTickets.status}='pending'`), desc(sql`${active} AND ${supportTickets.priority}='urgent'`),
        sql`CASE WHEN ${active} THEN ${supportTickets.createdAt} END ASC`, desc(supportTickets.createdAt), desc(supportTickets.id))
      .limit(options.pageSize).offset((page-1)*options.pageSize);
    return { data, counts, total, page, pageSize: options.pageSize };
  }, { isolationLevel:'repeatable read', accessMode:'read only' });
}

type SupportTransaction = Parameters<Parameters<Awaited<ReturnType<typeof getDb>>["transaction"]>[0]>[0];

export async function preserveLegacyReply(tx: SupportTransaction, ticket: SupportTicket) {
  if (!ticket.adminNote) return;
  const [existing] = await tx.select({ id: supportMessages.sequence }).from(supportMessages)
    .where(and(eq(supportMessages.ticketId, ticket.id), eq(supportMessages.role, "staff"))).limit(1);
  if (!existing) await tx.insert(supportMessages).values({
    ticketId: ticket.id, clientId: "legacy", role: "staff", body: ticket.adminNote,
    createdAt: ticket.handledAt || ticket.updatedAt || ticket.createdAt,
  });
}

export class SupportTicketManager {
  async adminQueue(options: AdminSupportOptions) {
    return queryAdminSupportQueue(await getDb(), options);
  }

  async createTicket(data: CreateSupportTicketInput): Promise<SupportTicket> {
    const db = await getDb();
    const id = randomUUID();

    await db.insert(supportTickets).values({
      id,
      userId: data.userId,
      type: data.type,
      title: data.title,
      description: data.description,
      attachments: data.attachments?.length ? data.attachments : null,
      priority: data.priority,
      status: "pending",
      relatedOrderNumber: data.relatedOrderNumber || null,
      pageUrl: data.pageUrl || null,
      contact: null,
    });

    const ticket = await this.getTicketById(id);
    if (!ticket) throw new Error("问题反馈创建后读取失败");
    return ticket;
  }

  async getTicketById(id: string): Promise<SupportTicket | null> {
    const db = await getDb();
    const [ticket] = await db.select().from(supportTickets).where(and(eq(supportTickets.id, id), generalFeedback)).limit(1);
    return ticket ?? null;
  }

  async listTickets(options: ListSupportTicketsOptions = {}): Promise<(SupportTicket & { lastStaffMessage?: string | null })[]> {
    const db = await getDb();
    const conditions = supportConditions(options);
    const order = options.recentUpdates ? desc(supportTickets.handledAt) : desc(sql`COALESCE(${supportTickets.updatedAt},${supportTickets.createdAt})`);
    const fields = getTableColumns(supportTickets);
    const query = db.select(options.recentUpdates ? { ...fields,
      lastStaffMessage: sql<string | null>`(SELECT m.client_id FROM support_messages m
        WHERE m.ticket_id = ${supportTickets.id} AND m.role = 'staff' ORDER BY m.sequence DESC LIMIT 1)`,
    } : fields).from(supportTickets);
    const limit = Math.max(1, Math.min(200, options.limit || 80));

    return query.where(and(...conditions)).orderBy(order).limit(limit);
  }

  async updateTicket(data: UpdateSupportTicketInput): Promise<SupportTicket> {
    const db = await getDb();
    const updates: Partial<typeof supportTickets.$inferInsert> = {
      updatedAt: sql`UTC_TIMESTAMP()` as unknown as string,
      handledBy: data.handledBy,
      handledAt: sql`UTC_TIMESTAMP()` as unknown as string,
    };

    if (data.status) updates.status = data.status;
    if (data.priority) updates.priority = data.priority;
    if (data.adminNote !== undefined) updates.adminNote = data.adminNote;

    await db.transaction(async tx => {
      const condition = and(eq(supportTickets.id, data.id), generalFeedback);
      const [ticket] = await tx.select().from(supportTickets).where(condition).for("update");
      if (!ticket) throw new Error("问题反馈不存在");
      if (data.adminNote !== undefined && data.adminNote !== ticket.adminNote) {
        await preserveLegacyReply(tx, ticket);
        if (data.adminNote) await tx.insert(supportMessages).values({
          ticketId: ticket.id, clientId: randomUUID(), role: "staff", body: data.adminNote,
        });
      }
      await tx.update(supportTickets).set(updates).where(condition);
    });

    const updated = await this.getTicketById(data.id);
    if (!updated) throw new Error("问题反馈不存在");
    return updated;
  }
}

export const supportTicketManager = new SupportTicketManager();
