import { NextRequest, NextResponse } from 'next/server';
import { userManager } from '@/storage/database';
import { verifyCodeStore } from '@/utils/verifyCodeStore';
import { InvitationError, registerWithInvitation } from '@/storage/database/invitations';
import { AUTH_COOKIE_NAME, buildAuthCookieUser, createAuthCookieValue, getAuthCookieOptions } from '@/lib/serverAuth';
import { createDevPreviewUser, isLocalDevPreviewHost, readDevPreviewUserByEmail } from '@/lib/devPreviewUser';
import { detachPushDevice } from '@/storage/database/dispatchPushDevices';

/**
 * 用户注册接口（使用本地 MySQL 数据库存储）
 *
 * 功能说明：
 * - 验证邮箱验证码
 * - 检查邮箱是否已注册
 * - 在数据库中创建新用户记录
 */
function isDatabaseUnavailable(error: unknown) {
  const message = [
    error instanceof Error ? error.message : '',
    error instanceof Error && error.cause instanceof Error ? error.cause.message : '',
  ].join(' ');
  return message.includes('ECONNREFUSED') || message.includes('ETIMEDOUT') || message.includes('connect ') || message.includes('Failed query');
}

async function buildRegisterResponse(user: Parameters<typeof buildAuthCookieUser>[0], request: NextRequest, message = '注册成功', preview = false) {
  const authUser = buildAuthCookieUser(user);
  const userData = createAuthCookieValue(authUser);
  const response = NextResponse.json({
    success: true,
    message,
    data: authUser,
    ...(preview ? { preview: true } : {}),
  });
  response.cookies.set(AUTH_COOKIE_NAME, userData, getAuthCookieOptions(request));
  await detachPushDevice(request, response, authUser.id);
  return response;
}

export async function POST(request: NextRequest) {
  try {
    const body = await request.json();
    const { verifyCode, email, username, password } = body;
    const inviteCode = typeof body.inviteCode === 'string' ? body.inviteCode.trim().toUpperCase() : '';
    if ((body.inviteCode != null && typeof body.inviteCode !== 'string') || (inviteCode && !/^[A-F0-9]{12}$/.test(inviteCode))) {
      return NextResponse.json({success:false,message:'邀请码无效或已停用'},{status:400});
    }

    // 验证验证码
    if (!verifyCode) {
      return NextResponse.json(
        { success: false, message: '请输入邮箱验证码' },
        { status: 400 }
      );
    }

    // 验证必填字段
    if (!email || !username || !password) {
      return NextResponse.json(
        { success: false, message: '请填写完整信息' },
        { status: 400 }
      );
    }

    // 验证邮箱格式
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!emailRegex.test(email)) {
      return NextResponse.json(
        { success: false, message: '请输入有效的邮箱地址' },
        { status: 400 }
      );
    }

    // 验证邮箱验证码（只检查，不删除）
    if (!(await verifyCodeStore.check(email, verifyCode))) {
      return NextResponse.json(
        { success: false, message: '验证码错误或已过期' },
        { status: 400 }
      );
    }

    try {
      // 检查邮箱是否已注册
      const existingUser = await userManager.getUserByEmail(email);
      if (existingUser) {
        return NextResponse.json(
          { success: false, message: '该邮箱已注册' },
          { status: 400 }
        );
      }

      // 在数据库中创建用户
      const input = {username,email,password,points:100};
      const user = inviteCode ? await registerWithInvitation(input, inviteCode) : await userManager.createUser(input);

      // 所有操作成功后，删除验证码
      await verifyCodeStore.remove(email);
      return buildRegisterResponse(user, request, inviteCode ? '注册成功，已获得 100 积分和 5 普通钻石' : '注册成功，已获得 100 积分');
    } catch (databaseError) {
      if (databaseError instanceof InvitationError) return NextResponse.json({success:false,message:databaseError.message},{status:databaseError.status});
      if (databaseError instanceof Error && 'code' in databaseError && databaseError.code === 'ER_DUP_ENTRY')
        return NextResponse.json({success:false,message:'该邮箱已注册'},{status:409});
      if (inviteCode) throw databaseError;
      if (!isDatabaseUnavailable(databaseError) || !isLocalDevPreviewHost(request.nextUrl.hostname)) {
        throw databaseError;
      }

      const existingPreviewUser = await readDevPreviewUserByEmail(email, true);
      if (existingPreviewUser) {
        return NextResponse.json(
          { success: false, message: '该邮箱已注册' },
          { status: 400 }
        );
      }

      const previewUser = await createDevPreviewUser({
        username,
        email,
        password,
        points: 100,
        isAdmin: false,
      }, true);
      await verifyCodeStore.remove(email);
      return buildRegisterResponse(previewUser, request, '本地预览注册成功', true);
    }
  } catch (error: unknown) {
    console.error('注册失败:', error);
    // 不暴露数据库内部错误信息，只返回友好的错误提示
    return NextResponse.json(
      { success: false, message: '注册失败，请稍后重试' },
      { status: 500 }
    );
  }
}
