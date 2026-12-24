import type { ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import type { PushSubscription } from 'web-push';
import { deliverPush, digest, pushConfig, type PushConfig, type PushPayload } from '@/lib/dispatchPush';
import { pushDatabase, pushStaff } from './dispatchPushDevices';
import { listDispatchPushEvents, type DispatchPushEvent } from './dispatchPushEvents';

type Device = RowDataPacket & {
  id: string; user_id: string; subscription: PushSubscription; since_ms: number; seen: string[];
  failures: number; test_ms: number | null; retry_ms: number;
};

const testNotice = { title: '造梦待办推送测试', href: '/dispatch?view=hall', tag: 'dispatch-test' };
const retryAfter = (failures: number) => Math.min(300_000, 15000 * 2 ** Math.min(5, failures));

// No transactions or order locks during provider I/O. A short lease serializes workers
// across Next processes; only accepted events become receipts for this device.
export async function dispatchPushTick(config: PushConfig, send = deliverPush) {
  const db = await pushDatabase();
  const now = Date.now();
  const [devices] = await db.execute<Device[]>(`SELECT id,user_id,subscription,since_ms,seen,failures,test_ms,retry_ms
    FROM dispatch_push_devices WHERE scope_id=? AND lease_ms<=? AND (retry_ms<=? OR test_ms<=?)
    ORDER BY test_ms IS NULL,retry_ms LIMIT 50`, [config.scope, now, now, now]);
  const byUser = new Map<string, Promise<DispatchPushEvent[]>>();
  for (const device of devices) {
    const { id, user_id: user, test_ms: test } = device;
    const lease = Date.now() + 90000;
    const [claim] = await db.execute<ResultSetHeader>(`UPDATE dispatch_push_devices SET lease_ms=?
      WHERE id=? AND lease_ms<=? AND retry_ms=? AND test_ms<=>?`, [lease, id, now, device.retry_ms, test]);
    if (!claim.affectedRows) continue;
    const seen = new Set(device.seen);
    let failures = device.failures, tested = false, next = device.retry_ms;
    const notify = async (payload: PushPayload) => {
      const [live] = await db.execute<RowDataPacket[]>(`SELECT d.id FROM dispatch_push_devices d JOIN users u ON u.id=d.user_id
        WHERE d.id=? AND d.lease_ms=? AND u.is_active AND (u.is_admin OR u.is_reviewer)`, [id, lease]);
      if (!live.length) return false;
      const code = await send(config, device.subscription, payload);
      if (code < 200 || code >= 300) throw { statusCode: code };
      return true;
    };
    try {
      const staff = await pushStaff(user);
      if (!staff) {
        await db.execute('DELETE FROM dispatch_push_devices WHERE id=? AND lease_ms=?', [id, lease]);
        continue;
      }
      if (test !== null && test <= now) {
        tested = true;
        if (now - test < 60000) await notify(testNotice);
      }
      if (device.retry_ms <= now) {
        next = Date.now() + 15000;
        if (!byUser.has(user)) byUser.set(user, listDispatchPushEvents(staff));
        const events = await byUser.get(user)!;
        // Never replay the existing inbox on first sign-up or flood the phone after a long outage.
        const cutoff = Math.max(device.since_ms, now - 3600000);
        const claimCutoff = Math.floor(cutoff / 1000) * 1000;
        const pending = events.filter(e => e.at >= (e.pendingClaim ? claimCutoff : cutoff) && !seen.has(e.id));
        for (const event of pending.slice(0, 5)) {
          if (!await notify({ title: event.title, href: event.href, tag: 'dispatch-' + digest(event.orderId).slice(0, 24) })) break;
          seen.add(event.id);
        }
        if (pending.length > 5) next = Date.now() + 5000;
        failures = 0;
      }
    } catch (err) {
      const code = Number((err as { statusCode?: number })?.statusCode);
      if (code === 404 || code === 410) {
        await db.execute('DELETE FROM dispatch_push_devices WHERE id=? AND lease_ms=?', [id,lease]);
        continue;
      }
      next = Date.now() + retryAfter(failures++);
      console.warn('[dispatch-push] 推送未确认', Number.isInteger(code) ? code : '暂时不可用');
    }
    await db.execute(`UPDATE dispatch_push_devices SET lease_ms=0,failures=?,retry_ms=?,seen=?,
      test_ms=IF(? AND test_ms=?,NULL,test_ms) WHERE id=? AND lease_ms=?`,
      [failures, next, JSON.stringify([...seen].slice(-1024)), tested, test, id, lease]);
  }
}

const server = globalThis as typeof globalThis & { dispatchPushStarted?: boolean };
export function startDispatchPush() {
  const config = pushConfig();
  if (!config || server.dispatchPushStarted) return;
  server.dispatchPushStarted = true;
  const run = async () => {
    let delay = 2000;
    try { await dispatchPushTick(config); }
    catch { delay = 30000; console.warn('[dispatch-push] 未能检查待办，稍后重试'); }
    setTimeout(run, delay).unref();
  };
  void run();
}
