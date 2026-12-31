import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { pushConfig, pushDeviceCookie, subscriptionSchema } from '@/lib/dispatchPush';
import { getCookieUserId } from '@/lib/serverAuth';
import { hasPushDevice, pushAccount, pushPreferences, updatePushDevice } from '@/storage/database/dispatchPushDevices';
import { adminTopics, buyerTopics } from '@/lib/dispatchPushPreferences';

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
    if (request.nextUrl.searchParams.has('preferences')) return json({ ...info, preferences: await pushPreferences(config, user) });
    if (request.nextUrl.searchParams.get('summary') === '1') {
      return json({ ...info, hasDevice: await hasPushDevice(config, user) });
    }
    return json({ ...info, publicKey: config.vapidDetails.publicKey });
  } catch { return json({ message: '暂时无法读取推送设置' }, 503); }
}

const time = z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/);
const accountId = z.string().min(1).max(96);
const changes = z.union([
  z.object({ accountId, topic: z.string(), enabled: z.boolean() }).strict(),
  z.object({ accountId, quiet: z.object({
    enabled: z.boolean(), start: time, end: time, allowCritical: z.boolean(),
    zone: z.string().min(1).max(80).refine(timeZone => {
      try { new Intl.DateTimeFormat('en', { timeZone }); return true; } catch { return false; }
    }),
  }).strict().refine(q => q.start !== q.end) }).strict(),
]);

export async function PATCH(request: NextRequest) {
  const user = getCookieUserId(request);
  if (!user) return json({}, 401);
  const config = configFor(request);
  if (!config || request.headers.get('origin') !== config.origin) return json({}, 403);
  if (request.headers.get('content-type')?.split(';')[0] !== 'application/json' || Number(request.headers.get('content-length')) > 4096) return json({}, 400);
  const parsed = changes.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return json({}, 400);
  const data = parsed.data;
  if (data.accountId !== user) return json({}, 409);
  try {
    const account = await pushAccount(user, config);
    if (!account) return json({}, 403);
    if ('topic' in data && !Object.hasOwn(buyerTopics, data.topic) && !(account.isAdmin && Object.hasOwn(adminTopics, data.topic))) return json({}, 403);
    if ('quiet' in data && !account.isAdmin && data.quiet.allowCritical) return json({}, 403);
    const patch = 'quiet' in data ? { quiet: data.quiet } : {
      topics: { [data.topic]: data.enabled },
      ...(data.enabled && { since: { [data.topic]: Date.now() } }),
    };
    return json({ preferences: await pushPreferences(config, user, patch) });
  } catch { return json({ message: '暂时无法保存通知偏好' }, 503); }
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
