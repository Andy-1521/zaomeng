import { isConfiguredAliyunOSSUrl } from "@/lib/aliyunOSS";
import { readSupportTicketContent } from "@/lib/supportTicketContent";
import { NextRequest, NextResponse } from 'next/server';
import {
  normalizeSupportTicketPriority,
  normalizeSupportTicketStatus,
  normalizeSupportTicketType,
  supportTicketManager,
  type SupportTicketPriority,
  type SupportTicketStatus,
  type SupportTicketType,
} from '@/storage/database/supportTicketManager';
import { getCookieUser } from '@/lib/serverAuth';
import { userManager } from '@/storage/database';
import type { SupportTicket } from '@/storage/database/shared/schema';
import { readDevPreviewUserById } from '@/lib/devPreviewUser';
import { toUserFacingErrorMessage } from '@/lib/userFacingError';
import {
  isLocalSupportPreviewRequest,
  listDevPreviewSupportTickets,
  readPreviewSupportQueue,
  updateDevPreviewSupportTicket,
  type DevPreviewSupportTicket,
} from '@/lib/devPreviewSupportTickets';

function getSafeErrorMessage(error: unknown, fallback = '用户反馈处理失败，请稍后重试') {
  const message = error instanceof Error ? error.message : '';
  if (message === '缺少反馈 ID' || message === '缺少有效更新内容' || message === '问题反馈不存在') {
    return message;
  }
  return toUserFacingErrorMessage(message, fallback);
}

async function getAdminUser(request: NextRequest) {
  const currentUser = getCookieUser(request);
  if (!currentUser?.id) return null;
  try {
    const adminUser = await userManager.getUserById(currentUser.id);
    return adminUser?.isAdmin && adminUser.isActive ? adminUser : null;
  } catch (error) {
    if (!isDatabaseUnavailable(error) || !isLocalSupportPreviewRequest(request.nextUrl)) {
      throw error;
    }

    const previewUser = await readDevPreviewUserById(currentUser.id, true);
    if (previewUser?.isAdmin) {
      return previewUser;
    }
    return null;
  }
}

function parseFilter<T extends string>(value: string | null, normalizer: (input: unknown) => T | null): T | 'all' {
  if (!value || value === 'all') return 'all';
  return normalizer(value) || 'all';
}

async function enrichTicketsWithUserInfo(tickets: SupportTicket[]) {
  const userMap = await userManager.getUsersByIds(tickets.flatMap(ticket => ticket.handledBy ? [ticket.userId,ticket.handledBy] : [ticket.userId]));

  return tickets.map((ticket) => {
    const user = userMap.get(ticket.userId);
    return {
      ...ticket,
      ...readSupportTicketContent(ticket, isConfiguredAliyunOSSUrl),
      username: user?.username || '未知用户',
      handlerName: ticket.handledBy ? userMap.get(ticket.handledBy)?.username || '管理员' : null,
      userEmail: user?.email || null,
    };
  });
}

function isDatabaseUnavailable(error: unknown) {
  const message = [
    error instanceof Error ? error.message : '',
    error instanceof Error && error.cause instanceof Error ? error.cause.message : '',
  ].join(' ');
  return message.includes('ECONNREFUSED') || message.includes('ETIMEDOUT') || message.includes('connect ');
}

async function enrichDevPreviewTickets(tickets: DevPreviewSupportTicket[]) {
  return Promise.all(tickets.map(async (ticket) => {
    const previewUser = await readDevPreviewUserById(ticket.userId, true);
    return {
      ...ticket,
      ...readSupportTicketContent(ticket, isConfiguredAliyunOSSUrl),
      username: ticket.username || previewUser?.username || '本地预览',
      handlerName: ticket.handledBy ? (await readDevPreviewUserById(ticket.handledBy,true))?.username || '管理员' : null,
      userEmail: ticket.userEmail || previewUser?.email || null,
    };
  }));
}

export async function GET(request: NextRequest) {
  try {
    const adminUser = await getAdminUser(request);
    if (!adminUser) {
      return NextResponse.json({ success: false, message: '无权限访问' }, { status: 403 });
    }

    const { searchParams } = request.nextUrl;
    const status = parseFilter<SupportTicketStatus>(searchParams.get('status'), normalizeSupportTicketStatus);
    const priority = parseFilter<SupportTicketPriority>(
      searchParams.get('priority'),
      (value) => value === 'normal' || value === 'urgent' ? normalizeSupportTicketPriority(value) : null,
    );
    const type = parseFilter<SupportTicketType>(
      searchParams.get('type'),
      (value) => typeof value === 'string' && value !== 'all' ? normalizeSupportTicketType(value) : null,
    );

    const page = Number(searchParams.get('page') ?? 1);
    if (!Number.isSafeInteger(page) || page < 1) return NextResponse.json({success:false,message:'页码无效'}, {status:400});
    const options = { status, priority, type, keyword:searchParams.get('keyword') || '', page, pageSize:20 };
    const paged = searchParams.has('page');

    try {
      if (paged) {
        const result = await supportTicketManager.adminQueue(options);
        return NextResponse.json({success:true,...result,data:await enrichTicketsWithUserInfo(result.data)}, {headers:{'Cache-Control':'private, no-store'}});
      }
      const tickets = await supportTicketManager.listTickets({
        status,
        priority,
        type,
        keyword: searchParams.get('keyword') || '',
        limit: 200,
      });

      return NextResponse.json({ success: true, data: await enrichTicketsWithUserInfo(tickets) });
    } catch (error) {
      if (!isDatabaseUnavailable(error) || !isLocalSupportPreviewRequest(request.nextUrl)) {
        throw error;
      }

      if (paged) {
        const result = await readPreviewSupportQueue(options);
        return NextResponse.json({success:true,...result,data:await enrichDevPreviewTickets(result.data),preview:true}, {headers:{'Cache-Control':'private, no-store'}});
      }
      const tickets = await listDevPreviewSupportTickets({
        status,
        priority,
        type,
        keyword: searchParams.get('keyword') || '',
        limit: 200,
      });
      return NextResponse.json({ success: true, data: await enrichDevPreviewTickets(tickets), preview: true });
    }
  } catch (error) {
    console.error('[AdminSupportTickets] 查询失败:', error);
    return NextResponse.json(
      { success: false, message: getSafeErrorMessage(error, '加载用户反馈失败，请稍后重试') },
      { status: 500 },
    );
  }
}

export async function PATCH(request: NextRequest) {
  try {
    const adminUser = await getAdminUser(request);
    if (!adminUser) {
      return NextResponse.json({ success: false, message: '无权限操作' }, { status: 403 });
    }

    const body = await request.json().catch(() => ({})) as Record<string, unknown>;
    const id = typeof body.id === 'string' ? body.id.trim() : '';
    const status = normalizeSupportTicketStatus(body.status);
    const priority = body.priority === undefined ? undefined : normalizeSupportTicketPriority(body.priority);
    const adminNote = typeof body.adminNote === 'string' ? body.adminNote.trim().slice(0, 4000) : undefined;

    if (!id) {
      return NextResponse.json({ success: false, message: '缺少反馈 ID' }, { status: 400 });
    }

    if (!status && !priority && adminNote === undefined) {
      return NextResponse.json({ success: false, message: '缺少有效更新内容' }, { status: 400 });
    }

    let enrichedTicket;
    try {
      const ticket = await supportTicketManager.updateTicket({
        id,
        status: status || undefined,
        priority,
        adminNote,
        handledBy: adminUser.id,
      });
      [enrichedTicket] = await enrichTicketsWithUserInfo([ticket]);
    } catch (error) {
      if (!isDatabaseUnavailable(error) || !isLocalSupportPreviewRequest(request.nextUrl)) {
        throw error;
      }
      const ticket = await updateDevPreviewSupportTicket({
        id,
        status: status || undefined,
        priority,
        adminNote,
        handledBy: adminUser.id,
      });
      [enrichedTicket] = await enrichDevPreviewTickets([ticket]);
    }

    return NextResponse.json({ success: true, message: '反馈状态已更新', data: enrichedTicket });
  } catch (error) {
    console.error('[AdminSupportTickets] 更新失败:', error);
    const message = getSafeErrorMessage(error, '更新用户反馈失败，请稍后重试');
    return NextResponse.json({ success: false, message }, { status: message === '问题反馈不存在' ? 404 : 500 });
  }
}
