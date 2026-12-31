import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { pushConfig, pushDeviceCookie, subscriptionSchema } from '@/lib/dispatchPush';
import { getCookieUserId } from '@/lib/serverAuth';
import { hasPushDevice, pushAccount, updatePushDevice } from '@/storage/database/dispatchPushDevices';

const schema = z.object({
  action: z.enum(['subscribe','unsubscribe','status','test']), accountId: z.string().min(1).max(96),
  subscription: subscriptionSchema,
});

function json(data: object, status = 200) {
  return NextResponse.json({ success: status < 400, ...data }, { status, headers: { 'Cache-Control': 'private, no-store' } });
}

function configFor(request: NextRequest) {
  const config = pushConfig();
  if (config && new URL(config.origin).host === request.headers.get('host')) return config;
}

export async function GET(request: NextRequest) {
  const user = getCookieUserId(request);
  if (!user) return json({}, 401);
  const config = configFor(request);
  if (!config) return json({ enabled: false });
  try {
    const account = await pushAccount(user, config);
    if (!account) return json({}, 403);
    const info = { enabled: true, accountId: user, audience: account.isAdmin ? 'admin' : 'buyer' };
    if (request.nextUrl.searchParams.get('summary') === '1') {
      return json({ ...info, hasDevice: await hasPushDevice(config, user) });
    }
    return json({ ...info, publicKey: config.vapidDetails.publicKey });
  } catch { return json({ message: '暂时无法读取推送设置' }, 503); }
}

export async function POST(request: NextRequest) {
  const user = getCookieUserId(request);
  if (!user) return json({}, 401);
  const config = configFor(request);
  if (!config || request.headers.get('origin') !== config.origin) return json({}, 403);
  if (request.headers.get('content-type')?.split(';')[0] !== 'application/json' || Number(request.headers.get('content-length')) > 4096) return json({}, 400);
  const parsed = schema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return json({ message: '设备订阅无效或暂不支持此浏览器' }, 400);
  const { accountId, subscription, action } = parsed.data;
  if (accountId !== user) return json({}, 409);
  try {
    if (!await pushAccount(user, config)) return json({}, 403);
    const previous = request.cookies.get(pushDeviceCookie)?.value;
    const result = await updatePushDevice(config, user, subscription, action, previous);
    const response = json({ subscribed: result.subscribed }, result.status);
    if (result.device) response.cookies.set(pushDeviceCookie, result.device, {
      path: '/', httpOnly: true, sameSite: 'lax', secure: config.origin.startsWith('https:'), maxAge: 365 * 86400,
    });
    if (action === 'unsubscribe' && result.status === 200) response.cookies.delete(pushDeviceCookie);
    return response;
  } catch { return json({ message: '暂时无法更新推送设置' }, 503); }
}
