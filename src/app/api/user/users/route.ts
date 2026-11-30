import { NextRequest, NextResponse } from 'next/server';
import { userManager } from '@/storage/database';
import { getCookieUserId } from '@/lib/serverAuth';
import { readDevPreviewUserById, readDevPreviewUsers } from '@/lib/devPreviewUser';
import { isLocalDispatchPreviewRequest } from '@/lib/localPreviewDispatchOrders';

function getErrorMessage(error: unknown) {
  return error instanceof Error ? error.message : '未知错误';
}

/**
 * 获取所有用户列表接口
 *
 * 功能说明：
 * - 返回所有用户的列表
 * - 用于管理员后台的用户管理功能
 */
export async function GET(request: NextRequest) {
  const currentUserId = getCookieUserId(request);
  if (!currentUserId) {
    return NextResponse.json({ success: false, message: '未登录' }, { status: 401 });
  }

  const keyword = request.nextUrl.searchParams.get('keyword')?.trim().toLowerCase() || '';
  try {
    const adminUser = await userManager.getUserById(currentUserId);
    if (!adminUser) return NextResponse.json({ success: false, message: '用户不存在' }, { status: 404 });
    if (!adminUser.isAdmin) return NextResponse.json({ success: false, message: '无权限访问' }, { status: 403 });

    const allUsers = await userManager.getUsers(0, 1000);
    const filteredUsers = allUsers.filter((user) => !keyword || user.username.toLowerCase().includes(keyword) || user.email?.toLowerCase().includes(keyword));
    return NextResponse.json({
      success: true,
      data: filteredUsers.map(({ id, username, email, avatar, points, isAdmin, isDesigner, createdAt }) => ({ id, username, email, avatar, points, isAdmin, isDesigner, createdAt })),
    });
  } catch (error: unknown) {
    const message = [error instanceof Error ? error.message : '', error instanceof Error && error.cause instanceof Error ? error.cause.message : ''].join(' ');
    if (/ECONNREFUSED|ETIMEDOUT|connect |缺少 MYSQL_URL/i.test(message) && isLocalDispatchPreviewRequest(request.nextUrl)) {
      const admin = await readDevPreviewUserById(currentUserId, true);
      if (!admin?.isAdmin) return NextResponse.json({ success: false, message: '无权限访问' }, { status: 403 });
      const previewUsers = await readDevPreviewUsers(true);
      const filteredUsers = previewUsers.filter((user) => !keyword || user.username.toLowerCase().includes(keyword) || user.email?.toLowerCase().includes(keyword));
      return NextResponse.json({
        success: true,
        data: filteredUsers.map(({ id, username, email, points, isAdmin, isDesigner, createdAt }) => ({ id, username, email, avatar: '/images/avatar.png', points, isAdmin, isDesigner, createdAt })),
        preview: true,
      });
    }
    console.error('获取用户列表失败:', error);
    return NextResponse.json(
      { success: false, message: `获取失败，请稍后重试: ${getErrorMessage(error)}` },
      { status: 500 }
    );
  }
}
