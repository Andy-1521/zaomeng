import { createECDH, createHash, ECDH } from 'node:crypto';
import { sendNotification, type PushSubscription } from 'web-push';
import { z } from 'zod';

export const pushDeviceCookie = 'dispatch_push_device';
export const digest = (value: string) => createHash('sha256').update(value).digest('hex');

function decoded(value: string, bytes: number) {
  const buffer = Buffer.from(value, 'base64url');
  return buffer.length === bytes && value === buffer.toString('base64url');
}

function validPoint(value: string) {
  if (!decoded(value, 65)) return false;
  try { return ECDH.convertKey(value, 'prime256v1', 'base64url', 'base64url') === value; }
  catch { return false; }
}

// A subscription comes from the browser. Never send an outbound request to an arbitrary URL.
function supportedEndpoint(value: string) {
  if (!/^[\x21-\x7e]+$/.test(value) || !URL.canParse(value)) return false;
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.port || url.username || url.password || url.hash ||
      url.href !== value || url.pathname === '/') return false;
  return /^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.push\.apple\.com$/.test(url.hostname) ||
    (url.hostname === 'fcm.googleapis.com' && url.pathname.startsWith('/fcm/send/')) ||
    (url.hostname === 'updates.push.services.mozilla.com' && url.pathname.startsWith('/wpush/'));
}

export const subscriptionSchema = z.object({
  endpoint: z.string().max(2048).refine(supportedEndpoint),
  keys: z.object({ p256dh: z.string().length(87).refine(validPoint), auth: z.string().length(22).refine(v => decoded(v, 16)) }),
});

export function pushConfig() {
  const { DISPATCH_PUSH_PUBLIC_KEY: publicKey, DISPATCH_PUSH_PRIVATE_KEY: privateKey,
    DISPATCH_PUSH_SUBJECT: subject, DISPATCH_PUSH_ORIGIN: origin } = process.env;
  if (!origin || !URL.canParse(origin) || new URL(origin).origin !== origin ||
      !(origin.startsWith('https://') || /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin))) return null;
  if (!subject || !URL.canParse(subject) || !/^(https:\/\/|mailto:)/.test(subject) ||
      !publicKey || !privateKey || !decoded(privateKey, 32)) return null;
  try {
    const pair = createECDH('prime256v1');
    pair.setPrivateKey(privateKey, 'base64url');
    if (pair.getPublicKey('base64url') !== publicKey) return null;
  } catch { return null; }
  return { origin, adminId: process.env.DISPATCH_PUSH_ADMIN_ID?.trim(),
    scope: digest(`${origin}:${publicKey}`), vapidDetails: { publicKey, privateKey, subject } };
}

export type PushConfig = NonNullable<ReturnType<typeof pushConfig>>;
export type PushPayload = { title: string; href: string; tag: string };
export async function deliverPush(config: PushConfig, subscription: PushSubscription, payload: PushPayload) {
  const result = await sendNotification(subscriptionSchema.parse(subscription), JSON.stringify(payload), {
    vapidDetails: config.vapidDetails, urgency: 'high', topic: digest(payload.tag).slice(0, 32),
    contentEncoding: 'aes128gcm', TTL: payload.tag === 'dispatch-test' ? 60 : 300, timeout: 8000,
  });
  return result.statusCode;
}
