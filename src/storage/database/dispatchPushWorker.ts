import type { ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import type { PushSubscription } from 'web-push';
import { deliverPush, digest, pushConfig, type PushConfig, type PushPayload } from '@/lib/dispatchPush';
import { pushDatabase, pushAccount } from './dispatchPushDevices';
import { allowsPush } from '@/lib/dispatchPushPreferences';
import { listBuyerDeliveries, listBuyerReplies, listDispatchPushEvents, listDispatchTimeAlerts, listSupportHandoffs, type DispatchPushEvent } from './dispatchPushEvents';

type Device = RowDataPacket & {
  id: string; user_id: string; subscription: PushSubscription; since_ms: number; seen: string[];
  failures: number; test_ms: number | null; retry_ms: number; eligible: number;
};

const testNotice = { title: '造梦手机通知测试', tag: 'dispatch-test' };
const batchSize = 100;
const pollMs = 15000;
const retryAfter = (failures: number) => Math.min(300_000, 15000 * 2 ** Math.min(5, failures));

// No transactions or order locks during provider I/O. A short lease serializes workers
// across Next processes. Muted events are consumed only for this device.
export async function dispatchPushTick(config: PushConfig, send = deliverPush) {
  const db = await pushDatabase();
  const now = Date.now();
  const [devices] = await db.execute<Device[]>(`SELECT d.id,d.user_id,d.subscription,d.since_ms,d.seen,d.failures,d.test_ms,d.retry_ms,
    (u.is_active AND NOT u.is_designer) AS eligible FROM dispatch_push_devices d LEFT JOIN users u ON u.id=d.user_id
    WHERE d.scope_id=? AND d.lease_ms<=? AND (d.retry_ms<=? OR d.test_ms<=?)
    ORDER BY d.test_ms IS NULL,d.user_id=? DESC,d.retry_ms LIMIT ${batchSize}`, [config.scope, now, now, now, config.adminId ?? '']);
  if (!devices.length) return;
  const users = [...new Set(devices.map(device => device.user_id))];
  const since = Math.min(...devices.map(d => d.since_ms));
  const deliveries = await listBuyerDeliveries(users, Math.max(now - 86400000, since));
  const replies = await listBuyerReplies(users, Math.max(now - 3600000, since), now).catch(() => {
    console.warn('[dispatch-push] 客服回复查询失败，下轮重试');
    return new Map<string, DispatchPushEvent[]>();
  });
  for (const [user, events] of replies) deliveries.set(user, [...(deliveries.get(user) ?? []), ...events]);
  // Most buyers have no new delivery. Advance their next check in one statement,
  // without taking a send lease or delaying a test just requested on the phone.
  const idle: string[] = [];
  const active = devices.filter(device => {
    if (!device.eligible || device.user_id === config.adminId || device.test_ms !== null || device.failures) return true;
    const seen = new Set(device.seen);
    if (deliveries.get(device.user_id)?.some(e => e.at >= device.since_ms && !seen.has(e.id))) return true;
    idle.push(device.id);
    return false;
  });
  if (idle.length) await db.query(`UPDATE dispatch_push_devices SET retry_ms=?
    WHERE id IN (?) AND retry_ms<=? AND lease_ms<=? AND test_ms IS NULL`, [now + pollMs, idle, now, now]);
  let adminEvents: Promise<DispatchPushEvent[]> | undefined;
  async function processDevice(device: Device) {
    const { id, user_id: user, test_ms: test } = device;
    const lease = Date.now() + 90000;
    const [claim] = await db.execute<ResultSetHeader>(`UPDATE dispatch_push_devices SET lease_ms=?
      WHERE id=? AND lease_ms<=? AND retry_ms=? AND test_ms<=>?`, [lease, id, now, device.retry_ms, test]);
    if (!claim.affectedRows) return;
    const seen = new Set(device.seen);
    let failures = device.failures, tested = false, next = device.retry_ms;
    const current = new Set<string>();
    const notify = async (payload: PushPayload, event?: DispatchPushEvent) => {
      const [live] = await db.execute<RowDataPacket[]>(`SELECT d.id,p.settings FROM dispatch_push_devices d JOIN users u ON u.id=d.user_id
        LEFT JOIN dispatch_push_preferences p ON p.user_id=d.user_id AND p.scope_id=d.scope_id
        WHERE d.id=? AND d.user_id=? AND d.lease_ms=? AND u.is_active AND NOT u.is_designer
        AND (? OR u.is_admin)`, [id, user, lease, user !== config.adminId]);
      if (!live.length) return false;
      if (event && !allowsPush(live[0].settings ?? {}, event, Date.now())) return true;
      const code = await send(config, device.subscription, payload);
      if (code < 200 || code >= 300) throw { statusCode: code };
      return true;
    };
    try {
      const account = await pushAccount(user, config);
      if (!account) {
        await db.execute('DELETE FROM dispatch_push_devices WHERE id=? AND lease_ms=?', [id, lease]);
        return;
      }
      if (test !== null && test <= now) {
        tested = true;
        if (now - test < 60000) await notify({...testNotice, href:account.isAdmin ? '/dispatch?view=hall' : '/dispatch?view=mine'});
      }
      if (device.retry_ms <= now) {
        next = Date.now() + pollMs;
        const pending: DispatchPushEvent[] = [];
        const consider = (event: DispatchPushEvent) => {
          current.add(event.id);
          if (!seen.has(event.id)) pending.push(event);
        };
        if (account.isAdmin) {
          adminEvents ??= Promise.all([
            listDispatchTimeAlerts(user, now), listDispatchPushEvents(account),
            listSupportHandoffs(user, now - 3600000).catch(() => {
              console.warn('[dispatch-push] 客服转接查询失败，下轮重试');
              return [];
            }),
          ]).then(parts => parts.flat());
          const cutoff = Math.max(device.since_ms, now - 3600000);
          const secondCutoff = Math.floor(cutoff / 1000) * 1000;
          for (const event of await adminEvents) {
            if (event.at >= (event.secondPrecision ? secondCutoff : cutoff)) consider(event);
          }
        }
        for (const event of deliveries.get(user) ?? []) if (event.at >= device.since_ms) consider(event);
        for (const event of pending.slice(0, 5)) {
          if (!await notify({ title: event.title, href: event.href, tag: 'dispatch-' + digest(event.id).slice(0, 24) }, event)) break;
          seen.add(event.id);
        }
        if (pending.length > 5) next = Date.now() + 5000;
        // Never evict a still-eligible receipt, even during a large batch.
        if (seen.size > 1024) for (const key of seen) {
          if (seen.size <= 1024) break;
          if (!current.has(key)) seen.delete(key);
        }
        failures = 0;
      }
    } catch (err) {
      const code = Number((err as { statusCode?: number })?.statusCode);
      if (code === 404 || code === 410) {
        await db.execute('DELETE FROM dispatch_push_devices WHERE id=? AND lease_ms=?', [id,lease]);
        return;
      }
      next = Date.now() + retryAfter(failures++);
      console.warn('[dispatch-push] 推送未确认', Number.isInteger(code) ? code : '暂时不可用');
    }
    await db.execute(`UPDATE dispatch_push_devices SET lease_ms=0,failures=?,retry_ms=?,seen=?,
      test_ms=IF(? AND test_ms=?,NULL,test_ms) WHERE id=? AND lease_ms=?`,
      [failures, next, JSON.stringify([...seen]), tested, test, id, lease]);
  }
  // Bound simultaneous outbound requests while keeping slow devices independent.
  let cursor = 0;
  await Promise.all(Array.from({length: Math.min(8, active.length)}, async () => {
    while (cursor < active.length) await processDevice(active[cursor++]);
  }));
  return devices.length;
}

const server = globalThis as typeof globalThis & { dispatchPushStarted?: boolean };
export function startDispatchPush() {
  const config = pushConfig();
  if (!config || server.dispatchPushStarted) return;
  server.dispatchPushStarted = true;
  const run = async () => {
    let delay = 2000;
    try { if (await dispatchPushTick(config) === batchSize) delay = 100; }
    catch { delay = 30000; console.warn('[dispatch-push] 未能检查待办，稍后重试'); }
    setTimeout(run, delay).unref();
  };
  void run();
}
