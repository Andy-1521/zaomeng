import { NextResponse } from 'next/server';
import { userManager } from '@/storage/database';
import { createDevPreviewUser, isLocalDevPreviewHost, readDevPreviewUserByEmail } from '@/lib/devPreviewUser';

function getErrorMessage(error: unknown) {
  return error instanceof Error ? error.message : '未知错误';
}

/**
 * 创建测试用户（仅限开发环境使用）
 *
 * POST /api/debug/create-test-user
 * Body:
 * - email: 邮箱（必需）
 * - password: 密码（必需，至少6位）
 * - username: 用户名（可选）
 * - points: 积分（可选，默认100）
 * - isAdmin: 是否管理员（可选，仅开发测试）
 */
export async function POST(request: Request) {
  // 仅限开发环境
  if (process.env.NODE_ENV === 'production') {
    return NextResponse.json(
      {
        success: false,
        message: '此接口仅限开发环境使用',
      },
      { status: 403 }
    );
  }

  let body: Record<string, unknown> = {};

  try {
    body = await request.json();
    const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
    const password = typeof body.password === 'string' ? body.password : '';
    const username = typeof body.username === 'string' ? body.username.trim() : '';
    const points = Number.isFinite(Number(body.points)) ? Number(body.points) : 100;
    const isAdmin = body.isAdmin === true;

    // 验证参数
    if (!email || !password) {
      return NextResponse.json(
        {
          success: false,
          message: '邮箱和密码不能为空',
        },
        { status: 400 }
      );
    }

    if (password.length < 6) {
      return NextResponse.json(
        {
          success: false,
          message: '密码至少需要6位',
        },
        { status: 400 }
      );
    }

    // 验证邮箱格式
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!emailRegex.test(email)) {
      return NextResponse.json(
        {
          success: false,
          message: '邮箱格式不正确',
        },
        { status: 400 }
      );
    }

    console.log('[Debug] ========== 创建测试用户 ==========');
    console.log('[Debug] 邮箱:', email);
    console.log('[Debug] 用户名:', username || email.split('@')[0]);
    console.log('[Debug] 积分:', points);
    console.log('[Debug] 管理员:', isAdmin);

    try {
      // 检查邮箱是否已存在
      const existingUser = await userManager.getUserByEmail(email);
      if (existingUser) {
        console.warn('[Debug] 邮箱已存在:', email);
        return NextResponse.json(
          {
            success: false,
            message: '该邮箱已被注册',
          },
          { status: 409 }
        );
      }

      // 创建用户
      let newUser = await userManager.createUser({
        email,
        password,
        username: username || email.split('@')[0],
        points,
      });

      if (isAdmin) {
        newUser = await userManager.updateUser(newUser.id, { isAdmin: true }) || newUser;
      }

      console.log('[Debug] ========== 测试用户创建成功 ==========');
      console.log('[Debug] 用户ID:', newUser.id);
      console.log('[Debug] 用户名:', newUser.username);
      console.log('[Debug] 邮箱:', newUser.email);
      console.log('[Debug] 积分:', newUser.points);
      console.log('[Debug] 管理员:', newUser.isAdmin || false);

      return NextResponse.json({
        success: true,
        message: '测试用户创建成功',
        data: {
          id: newUser.id,
          username: newUser.username,
          email: newUser.email,
          points: newUser.points,
          isAdmin: newUser.isAdmin || false,
          createdAt: newUser.createdAt,
        },
      });
    } catch (databaseError) {
      if (!isLocalDevPreviewHost(new URL(request.url).hostname)) {
        throw databaseError;
      }

      const existingPreviewUser = await readDevPreviewUserByEmail(email, true);
      if (existingPreviewUser) {
        return NextResponse.json({ success: false, message: '该邮箱已被注册' }, { status: 409 });
      }

      const previewUser = await createDevPreviewUser({
        email,
        password,
        username: username || email.split('@')[0],
        points,
        isAdmin,
      }, true);
      console.warn('[Debug] 数据库不可用，已创建本地预览测试用户:', getErrorMessage(databaseError));
      return NextResponse.json({
        success: true,
        message: '本地预览测试用户创建成功',
        data: {
          id: previewUser.id,
          username: previewUser.username,
          email: previewUser.email,
          points: previewUser.points,
          isAdmin: previewUser.isAdmin,
          createdAt: previewUser.createdAt,
        },
        preview: true,
      });
    }
  } catch (error: unknown) {
    console.error('[Debug] 创建测试用户失败:', error);
    return NextResponse.json(
      {
        success: false,
        message: '创建测试用户失败',
        error: getErrorMessage(error),
      },
      { status: 500 }
    );
  }
}
