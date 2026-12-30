import { NextRequest, NextResponse } from "next/server";
import { and, asc, eq, gt, sql } from "drizzle-orm";
import { getCookieUserId } from "@/lib/serverAuth";
import { getDb, userManager } from "@/storage/database";
import { generalFeedback, normalizeSupportTicketType, preserveLegacyReply } from "@/storage/database/supportTicketManager";
import { supportMessages, supportTickets } from "@/storage/database/shared/schema";
import { isConfiguredAliyunOSSUrl } from "@/lib/aliyunOSS";
import { normalizeFeedbackAttachments } from "@/lib/dispatchRevision";
import { MAX_SUPPORT_ATTACHMENTS, readSupportTicketContent } from "@/lib/supportTicketContent";
import { receiveSupportMessage } from '@/storage/database/supportReception';
import { enqueueSupport, linkSupport, manageSupport, supportView } from '@/storage/database/supportPilot';
import { RevisionAccessError } from '@/lib/dispatchRevisionConversation';

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const fail = (message: string, status: number) => NextResponse.json({ message }, { status });
const missing = () => fail("会话不存在", 404);

async function access(request: NextRequest) {
  const userId = getCookieUserId(request);
  if (!userId) return fail("请先登录", 401);
  const staff = request.nextUrl.searchParams.get("desk") === "1";
  if (staff) {
    const user = await userManager.getUserById(userId);
    if (!user?.isActive || !user.isAdmin) return fail("无接待权限", 403);
  }
  return { userId, staff };
}

function scope(id: string, actor: { staff: boolean; userId: string }) {
  return and(generalFeedback, eq(supportTickets.id, id), actor.staff ? undefined : eq(supportTickets.userId, actor.userId));
}

export async function GET(request: NextRequest) {
  const actor = await access(request);
  if (actor instanceof Response) return actor;
  const id = request.nextUrl.searchParams.get("ticket") || "";
  const cursor = request.nextUrl.searchParams.get("after");
  const after = cursor === null ? null : Number(cursor);
  if (after !== null && (!Number.isSafeInteger(after) || after < 0)) return fail("消息位置无效", 400);
  const db = await getDb();
  return db.transaction(async tx => {
    const [ticket] = await tx.select().from(supportTickets).where(scope(id, actor)).limit(1);
    if (!ticket) return missing();
    const rows = await tx.select().from(supportMessages).where(and(eq(supportMessages.ticketId, id), after === null ? undefined : gt(supportMessages.sequence, after))).orderBy(asc(supportMessages.sequence));
    const first = readSupportTicketContent(ticket, isConfiguredAliyunOSSUrl);
    const messages = [...(after === null ? [{ id: "first", role: "customer", body: first.description, attachments: first.attachments, createdAt: ticket.createdAt }] : []),
      ...rows.map(r => ({ id: r.clientId, role: r.role, body: r.body, attachments: r.attachments || [], createdAt: r.createdAt }))];
    if (after === null && ticket.adminNote && !rows.some(r => r.role === "staff")) {
      messages.push({ id: "legacy", role: "staff", body: ticket.adminNote, attachments: [], createdAt: ticket.handledAt || ticket.createdAt });
    }
    return NextResponse.json({ messages, reception:await supportView(tx,ticket,actor.staff), cursor: rows.at(-1)?.sequence ?? after ?? 0 }, { headers: { "Cache-Control": "private, no-store" } });
  }, { isolationLevel: "repeatable read", accessMode: "read only" });
}

export async function POST(request: NextRequest) {
  if (request.headers.get('sec-fetch-site')==='cross-site') return fail('请在站内操作',403);
  const actor = await access(request);
  if (actor instanceof Response) return actor;
  const body = await request.json().catch(() => null);
  const ticketId = request.nextUrl.searchParams.get("ticket");
  if (body?.action && ticketId && typeof body.revision==='string') {
    try {
      if (actor.staff && body.action==='reception' && typeof body.human==='boolean') {
        await manageSupport(ticketId,actor.userId,body.revision,body.human);
        return NextResponse.json({ticket:ticketId});
      }
      if (!actor.staff && body.action==='link' && typeof body.orderId==='string') {
        const href=await linkSupport(ticketId,actor.userId,body.revision,body.orderId);
        return NextResponse.json({ticket:ticketId,href});
      }
      return fail('无法执行该操作',403);
    } catch (error) {
      return error instanceof RevisionAccessError ? fail(error.message,error.status):fail('暂时无法关联，请稍后再试',409);
    }
  }
  if (!body || typeof body.clientId !== "string" || !uuid.test(body.clientId)) return fail("消息标识无效", 400);
  const text = typeof body.text === "string" ? body.text.trim() : "";
  if (text.length > 4000) return fail("消息最多 4000 字", 400);
  let attachments;
  try {
    attachments = normalizeFeedbackAttachments(body.attachments, actor.userId, isConfiguredAliyunOSSUrl, MAX_SUPPORT_ATTACHMENTS);
  } catch (error) { return fail(error instanceof Error ? error.message : "图片无效", 400); }
  if (!text && !attachments.length) return fail("请输入消息或添加图片", 400);
  const db = await getDb();
  const receive = (id:string,clientId:string|null) => receiveSupportMessage(id,actor.userId,clientId)
    .catch(()=>console.warn('[Support] 咨询已保存，等待客服跟进'));
  if (!ticketId) {
    if (actor.staff) return fail("请选择会话", 400);
    const id = body.clientId;
    const own=await db.transaction(async tx=>{
      let created=true;
      try {
        await tx.insert(supportTickets).values({
          id, userId: actor.userId, title: (text || "图片咨询").slice(0, 100),
          type: normalizeSupportTicketType(body.type), description: text, attachments, pageUrl: typeof body.page === "string" ? body.page.slice(0, 500) : null,
        });
      } catch (error) {
        if ((error as {cause?:{code?:string}}).cause?.code!=='ER_DUP_ENTRY') throw error;
        created=false;
      }
      const [ticket]=await tx.select().from(supportTickets).where(scope(id,actor));
      if (ticket) return {send:created && !await enqueueSupport(tx,ticket,'first')};
    });
    if (own?.send) await receive(id,null);
    return own ? NextResponse.json({ ticket: id }) : missing();
  }

  const result = await db.transaction(async tx => {
    const condition = scope(ticketId, actor);
    const [ticket] = await tx.select().from(supportTickets).where(condition).for("update");
    if (!ticket) return missing();
    const [duplicate] = await tx.select({ id: supportMessages.sequence }).from(supportMessages)
      .where(and(eq(supportMessages.ticketId, ticketId), eq(supportMessages.clientId, body.clientId))).limit(1);
    if (!duplicate) {
      await preserveLegacyReply(tx, ticket);
      await tx.insert(supportMessages).values({
        ticketId, clientId: body.clientId, role: actor.staff ? "staff" : "customer", body: text, attachments,
      });
      await tx.update(supportTickets).set({
        updatedAt: sql`UTC_TIMESTAMP()`, status: actor.staff ? "processing" : "pending",
        ...(actor.staff ? { adminNote: text || "发来一张图片", handledBy: actor.userId, handledAt: sql`UTC_TIMESTAMP()` } : {}),
      }).where(condition);
      if (await enqueueSupport(tx,ticket,body.clientId,actor.staff)) return {send:false};
    }
    return {send: !duplicate && !actor.staff};
  });
  if (result instanceof Response) return result;
  if (result.send) await receive(ticketId,body.clientId);
  return NextResponse.json({ ticket: ticketId });
}
