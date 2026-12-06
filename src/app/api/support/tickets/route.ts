import { normalizeFeedbackAttachments } from "@/lib/dispatchRevision";
import { isConfiguredAliyunOSSUrl } from "@/lib/aliyunOSS";
import { readSupportTicketContent, MAX_SUPPORT_ATTACHMENTS } from "@/lib/supportTicketContent";
import { NextRequest, NextResponse } from 'next/server';
import {
  assertSupportTicketInput,
  normalizeSupportTicketInput,
  supportTicketManager,
} from '@/storage/database/supportTicketManager';
import { getCookieUserId } from '@/lib/serverAuth';
import { readDevPreviewUserById } from '@/lib/devPreviewUser';
import { toUserFacingErrorMessage } from '@/lib/userFacingError';
import {
  createDevPreviewSupportTicket,
  isLocalSupportPreviewRequest,
  listDevPreviewSupportTickets,
} from '@/lib/devPreviewSupportTickets';

function getSafeErrorMessage(error: unknown, fallback = '问题反馈处理失败，请稍后重试') {
  const message = error instanceof Error ? error.message : '';
  if (message === '请填写至少 3 个字的问题标题' || message === '请补充更具体的问题描述') {
    return message;
  }
  return toUserFacingErrorMessage(message, fallback);
}

function isDatabaseUnavailable(error: unknown) {
  const message = [
    error instanceof Error ? error.message : '',
    error instanceof Error && error.cause instanceof Error ? error.cause.message : '',
  ].join(' ');
  return message.includes('ECONNREFUSED') || message.includes('ETIMEDOUT') || message.includes('connect ');
}

function publicTicket<T extends {description:string; handledBy?:unknown; attachments?:{name:string; url:string; size?:number}[]|null}>(ticket:T) {
  const {handledBy, ...fields} = ticket;
  return {...fields,...readSupportTicketContent(ticket,isConfiguredAliyunOSSUrl)};
}

export async function GET(request: NextRequest) {
  try {
    const userId = getCookieUserId(request);
    if (!userId) {
      return NextResponse.json({ success: false, message: '未登录' }, { status: 401 });
    }

    try {
      const tickets = await supportTicketManager.listTickets({ userId, limit: 80 });
      const target = request.nextUrl.searchParams.get("ticket");
      if (target && !tickets.some(ticket => ticket.id === target)) {
        const extra = await supportTicketManager.getTicketById(target);
        if (extra?.userId === userId) tickets.unshift(extra);
      }
      return NextResponse.json({ success: true, data: tickets.map(publicTicket) });
    } catch (error) {
      if (isDatabaseUnavailable(error) && isLocalSupportPreviewRequest(request.nextUrl)) {
        const tickets = await listDevPreviewSupportTickets({ userId, limit: 80 });
        return NextResponse.json({ success: true, data: tickets.map(publicTicket), preview: true });
      }
      throw error;
    }
  } catch (error) {
    console.error('[SupportTickets] 查询失败:', error);
    return NextResponse.json(
      { success: false, message: getSafeErrorMessage(error, '加载问题反馈失败，请稍后重试') },
      { status: 500 },
    );
  }
}

export async function POST(request: NextRequest) {
  try {
    const userId = getCookieUserId(request);
    if (!userId) {
      return NextResponse.json({ success: false, message: '未登录' }, { status: 401 });
    }

    const body = await request.json().catch(() => ({}));
    const input = normalizeSupportTicketInput(body);
    assertSupportTicketInput(input);
    try {
      input.attachments = normalizeFeedbackAttachments(body?.attachments, userId, isConfiguredAliyunOSSUrl, MAX_SUPPORT_ATTACHMENTS);
    } catch (error) {
      return NextResponse.json({ success: false, message: error instanceof Error ? error.message : "附件信息无效" }, { status: 400 });
    }

    let ticket;
    try {
      ticket = await supportTicketManager.createTicket({
        userId,
        ...input,
      });
    } catch (error) {
      if (!isDatabaseUnavailable(error) || !isLocalSupportPreviewRequest(request.nextUrl)) {
        throw error;
      }

      const previewUser = await readDevPreviewUserById(userId, true);
      ticket = await createDevPreviewSupportTicket({
        userId,
        username: previewUser?.username || null,
        userEmail: previewUser?.email || null,
        ...input,
      });
    }

    return NextResponse.json({ success: true, message: '问题已提交', data: publicTicket(ticket) });
  } catch (error) {
    console.error('[SupportTickets] 创建失败:', error);
    const message = getSafeErrorMessage(error);
    return NextResponse.json(
      { success: false, message },
      { status: message === '问题反馈处理失败，请稍后重试' ? 500 : 400 },
    );
  }
}
