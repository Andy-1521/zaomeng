import { NextRequest, NextResponse } from 'next/server';
import { rechargeCodeManager } from '@/storage/database';
import { getRedis } from '@/lib/redis';
import { getCookieUserId } from '@/lib/serverAuth';

function getSafeRedeemError(error: unknown) {
  const message = error instanceof Error ? error.message : '';
  if (message.includes('不存在') || message.includes('已被使用') || message.endsWith('页兑换此码')) {
    return { message, status: 400 };
  }

  if (
    message.includes('ECONNREFUSED') ||
    message.includes('ETIMEDOUT') ||
    message.includes('connect ') ||
    message.includes('数据库')
  ) {
    return { message: '兑换服务暂时不可用，请稍后重试', status: 500 };
  }

  return { message: '兑换失败，请稍后重试', status: 500 };
}

export async function POST(request: NextRequest) {
  try {
    const userId = getCookieUserId(request);
    if (!userId) {
      return NextResponse.json({ success: false, message: '请先登录后再兑换' }, { status: 401 });
    }

    const body = await request.json();
    const code = typeof body?.code === 'string' ? body.code.trim() : '';

    if (!code || code.length > 64) {
      return NextResponse.json({ success: false, message: '请输入兑换码' }, { status: 400 });
    }

    const wallet = body.wallet;
    if (wallet !== undefined && wallet !== 'diamonds' && wallet !== 'points') {
      return NextResponse.json({ success: false, message: '请选择有效的充值账户' }, { status: 400 });
    }
    // Reserve an attempt atomically so simultaneous submissions share the same limit.
    const windowSeconds = 600;
    const attemptKey = 'recharge:attempts:' + userId;
    const count = await getRedis().eval(
      "local n=redis.call('INCR',KEYS[1]); if n==1 then redis.call('EXPIRE',KEYS[1],ARGV[1]) end; return n",
      1, attemptKey, windowSeconds,
    );
    if (Number(count) > 10) {
      return NextResponse.json({ success: false, message: '尝试次数较多，请稍后再兑换' }, {
        status: 429, headers: { 'Retry-After': String(Math.max(1, await getRedis().ttl(attemptKey))) },
      });
    }
    const result = await rechargeCodeManager.redeemCode({ code, userId, wallet });

    return NextResponse.json({
      success: true,
      message: '兑换成功',
      data: result,
    });
  } catch (error: unknown) {
    const { message, status } = getSafeRedeemError(error);
    if (status >= 500) console.error('[Recharge] 兑换服务异常');
    return NextResponse.json({ success: false, message }, { status });
  }
}
