import { previewWallet } from '@/lib/localPreviewDispatchOrders';
import { NextRequest, NextResponse } from 'next/server';
import { walletBalance } from "@/storage/database/diamondWallet";
import { userManager } from '@/storage/database';
import { getCookieUserId } from '@/lib/serverAuth';
import { activeInviteCode } from '@/storage/database/invitations';
import { readDevPreviewUserById } from '@/lib/devPreviewUser';


function isLocalPreviewRequest(request: NextRequest) {
  const hostname = request.nextUrl.hostname;
  const isLocalHost = hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1';
  const isLocalWorkspace = process.cwd().startsWith('/Users/andy/Documents/zaomeng/');
  return isLocalHost && isLocalWorkspace;
}

function getErrorMessage(error: unknown) {
  return error instanceof Error ? error.message : '未知错误';
}

/**
 * 获取用户完整信息接口
 *
 * 功能说明：
 * - 根据 userId 获取用户完整信息
 * - 包括用户ID、用户名、邮箱、头像、剩余积分等
 */
export async function GET(request: NextRequest) {
  let userId: string | null = null;

  try {
    const { searchParams } = new URL(request.url);
    const requestedUserId = searchParams.get('userId');
    const cookieUserId = getCookieUserId(request);

    userId = requestedUserId || cookieUserId;

    if (!userId) {
      return NextResponse.json(
        { success: false, message: '用户ID不能为空' },
        { status: 401 }
      );
    }

    if (requestedUserId && !cookieUserId) {
      return NextResponse.json(
        { success: false, message: '未登录' },
        { status: 401 }
      );
    }

    if (requestedUserId && cookieUserId && requestedUserId !== cookieUserId) {
      return NextResponse.json(
        { success: false, message: '无权限访问其他用户信息' },
        { status: 403 }
      );
    }

    const user = await userManager.getUserById(userId);

    if (!user) {
      return NextResponse.json(
        { success: false, message: '用户不存在' },
        { status: 404 }
      );
    }

    return NextResponse.json({
      success: true,
      data: {
        id: user.id,
        username: user.username,
        email: user.email,
        avatar: user.avatar || '/images/avatar.png',
        points: user.points || 0,
        ...await walletBalance(userId),
        inviteCode: await activeInviteCode(userId),
        isAdmin: user.isAdmin || false,
        isReviewer: user.isReviewer || false,
        isDesigner: user.isDesigner || false,
        createTime: user.createdAt,
      },
    });
  } catch (error: unknown) {
    console.error('获取用户信息失败:', error);
    const previewUser = userId ? await readDevPreviewUserById(userId, isLocalPreviewRequest(request)) : null;

    if (previewUser) {
      return NextResponse.json({
        success: true,
        data: {
          id: previewUser.id,
          username: previewUser.username,
          email: previewUser.email,
          avatar: previewUser.avatar || '/images/avatar.png',
          points: previewUser.points,
          ...(await previewWallet(userId!)).balance,
          isAdmin: previewUser.isAdmin,
          isReviewer: previewUser.isReviewer,
          isDesigner: previewUser.isDesigner,
          createTime: previewUser.createdAt,
        },
        preview: true,
      });
    }

    return NextResponse.json(
      { success: false, message: `获取用户信息失败: ${getErrorMessage(error)}` },
      { status: 500 }
    );
  }
}
