import { randomUUID } from 'node:crypto';
import type { ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import type { PushSubscription } from 'web-push';
import type { NextRequest, NextResponse } from 'next/server';
import { digest, pushDeviceCookie, type PushConfig } from '@/lib/dispatchPush';
import type { PushPreferences } from '@/lib/dispatchPushPreferences';
import { getMysqlPool } from './client';
import { listPendingAssignments } from './dispatchNotificationManager';
import { withReceiptKey } from './notificationReceipts';
import { listDispatchTimeAlerts, listSupportHandoffs } from './dispatchPushEvents';

// Disabled deployments should not need a schema migration or a running notification job.
let ready: Promise<void> | undefined;
export async function pushDatabase() {
  const db = await getMysqlPool();
  ready ??= db.query(`CREATE TABLE IF NOT EXISTS dispatch_push_devices (
    id CHAR(36) PRIMARY KEY, endpoint_id CHAR(64) NOT NULL UNIQUE, user_id VARCHAR(96) NOT NULL,
    scope_id CHAR(64) NOT NULL, subscription JSON NOT NULL, since_ms BIGINT NOT NULL,
    test_ms BIGINT NULL, last_test_ms BIGINT NULL, retry_ms BIGINT NOT NULL DEFAULT 0,
    lease_ms BIGINT NOT NULL DEFAULT 0, failures INT NOT NULL DEFAULT 0, seen JSON NOT NULL,
    INDEX dispatch_push_scope (scope_id, user_id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`)
    .then(() => db.query(`CREATE TABLE IF NOT EXISTS dispatch_push_preferences (
      scope_id CHAR(64) NOT NULL, user_id VARCHAR(96) NOT NULL, settings JSON NOT NULL,
      PRIMARY KEY(scope_id, user_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`))
    .then(() => undefined).catch(error => { ready = undefined; throw error; });
  await ready;
  return db;
}

export async function pushPreferences(config: PushConfig, user: string, patch?: PushPreferences): Promise<PushPreferences> {
  const db = await pushDatabase();
  if (patch) {
    const data = JSON.stringify(patch);
    // Merge only the edited field so a second device cannot undo unrelated choices.
    await db.execute(`INSERT INTO dispatch_push_preferences(scope_id,user_id,settings) VALUES(?,?,?)
      ON DUPLICATE KEY UPDATE settings=JSON_MERGE_PATCH(settings,?)`, [config.scope, user, data, data]);
  }
  const [rows] = await db.execute<RowDataPacket[]>(
    'SELECT settings FROM dispatch_push_preferences WHERE scope_id=? AND user_id=?', [config.scope, user]);
  return rows[0]?.settings ?? {};
}

export async function pushAccount(id: string, config: PushConfig) {
  const [rows] = await (await getMysqlPool()).execute<RowDataPacket[]>(
    'SELECT id,is_admin,is_designer FROM users WHERE id=? AND is_active=1', [id]);
  const actor = rows[0];
  if (actor?.id !== id || actor.is_designer || (config.adminId === id && !actor.is_admin)) return;
  return { id, isAdmin: !!actor.is_admin && config.adminId === id };
}

export async function hasPushDevice(config: PushConfig, user: string) {
  const db = await pushDatabase();
  const [rows] = await db.execute<RowDataPacket[]>(
    'SELECT 1 FROM dispatch_push_devices WHERE scope_id=? AND user_id=? LIMIT 1', [config.scope, user]);
  return rows.length > 0;
}

type Action = 'subscribe' | 'unsubscribe' | 'status' | 'test';
export async function updatePushDevice(config: PushConfig, user: string, sub: PushSubscription, action: Action, previous?: string) {
  const db = await pushDatabase();
  const endpoint = digest(sub.endpoint);
  const [rows] = await db.execute<RowDataPacket[]>('SELECT id,user_id,scope_id,subscription FROM dispatch_push_devices WHERE endpoint_id=?', [endpoint]);
  const row = rows[0];
  if (row && (row.user_id !== user || row.subscription.keys.auth !== sub.keys.auth || row.subscription.keys.p256dh !== sub.keys.p256dh)) {
    return { status: 409 };
  }
  if (action === 'unsubscribe') {
    if (row) await db.execute('DELETE FROM dispatch_push_devices WHERE id=? AND user_id=?', [row.id, user]);
    return { status: 200, subscribed: false };
  }
  if (action === 'status') return { status: 200, subscribed: !!row, device: row?.id };
  if (row && row.scope_id !== config.scope) return { status: 409 };
  if (action === 'test') {
    if (!row || row.id !== previous) return { status: 409 };
    const now = Date.now();
    const [result] = await db.execute<ResultSetHeader>(`UPDATE dispatch_push_devices SET test_ms=?,last_test_ms=?
      WHERE id=? AND user_id=? AND (last_test_ms IS NULL OR last_test_ms<=?)`, [now + 10000, now, row.id, user, now - 30000]);
    return result.affectedRows ? { status: 202, subscribed: true } : { status: 429 };
  }
  if (row) return { status: 200, subscribed: true, device: row.id };
  const id = randomUUID();
  // Remember existing second-precision events without losing new ones in the same second.
  const since = Date.now();
  const seen: string[] = [];
  if (user === config.adminId) {
    const second = Math.floor(since / 1000);
    const [pending, alerts, handoffs] = await Promise.all([
      listPendingAssignments(user, second), listDispatchTimeAlerts(user, since), listSupportHandoffs(user, since),
    ]);
    seen.push(...pending.map(item => withReceiptKey(item).key));
    seen.push(...handoffs.map(event => event.id));
    seen.push(...alerts.filter(event => event.at >= second * 1000).map(event => event.id));
  }
  const connection = await db.getConnection();
  try {
    await connection.beginTransaction();
    if (previous) await connection.execute('DELETE FROM dispatch_push_devices WHERE id=? AND user_id=?', [previous, user]);
    await connection.execute(`INSERT INTO dispatch_push_devices(id,endpoint_id,user_id,scope_id,subscription,since_ms,seen)
      VALUES(?,?,?,?,?,?,?)`, [id, endpoint, user, config.scope, JSON.stringify(sub), since, JSON.stringify(seen)]);
    await connection.commit();
    return { status: 200, subscribed: true, device: id };
  } catch (error) {
    await connection.rollback();
    if ((error as {code?:string}).code === 'ER_DUP_ENTRY') return { status: 409 };
    throw error;
  } finally { connection.release(); }
}

// Stop lock-screen alerts on a shared phone when this browser signs out or changes accounts.
export async function detachPushDevice(request: NextRequest, response: NextResponse, nextUser?: string) {
  const id = request.cookies.get(pushDeviceCookie)?.value;
  if (!id || !/^[a-f0-9-]{36}$/.test(id)) return;
  try {
    const db = await getMysqlPool();
    const [result] = await db.execute<ResultSetHeader>('DELETE FROM dispatch_push_devices WHERE id=? AND user_id<>?', [id, nextUser ?? '']);
    if (!nextUser || result.affectedRows) response.cookies.delete(pushDeviceCookie);
  } catch {
    response.headers.set('X-Dispatch-Push-Detach', 'unconfirmed');
    console.warn('[dispatch-push] 设备注销未确认');
  }
}
