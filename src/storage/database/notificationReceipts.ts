import { createHash } from 'node:crypto';
import type { RowDataPacket } from 'mysql2/promise';
import type { NotificationItem } from '@/lib/notificationFeed';
import { getMysqlPool } from './client';

export function withReceiptKey(item: NotificationItem) {
  const versionKey = createHash('sha256').update(JSON.stringify([item.id, item.status, item.createdAt, item.description])).digest('hex');
  // An immutable chat message stays read even if its order title changes. Honor previously stored version keys.
  const key = item.chat ? createHash('sha256').update(item.id).digest('hex') : versionKey;
  // Keep persisted receipt keys stable when showing the customer-facing support label.
  const description = item.kind === 'support' ? item.description.replace(/^管理员回复：/, '客服回复：') : item.description;
  return { ...item, description, key, versionKey };
}

export function ignoredKey(key: string) {
  return createHash('sha256').update('ignored:' + key).digest('hex');
}

export function receiptKeys({ key, versionKey }: ReturnType<typeof withReceiptKey>) {
  return key === versionKey ? [key, ignoredKey(key)] : [key, versionKey, ignoredKey(key)];
}

export async function readNotificationReceipts(userId: string, keys: string[]) {
  if (!keys.length) return new Set<string>();
  const [rows] = await (await getMysqlPool()).query<RowDataPacket[]>(
    'SELECT event_key FROM notification_reads WHERE user_id=? AND event_key IN (?)', [userId, keys]);
  return new Set(rows.map(row => String(row.event_key)));
}
