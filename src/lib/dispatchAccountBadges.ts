import type { AccountProfile } from "@/lib/accountIdentity";
import { previewVipAccounts } from "@/lib/localPreviewDispatchOrders";
import { readDevPreviewUsers } from "@/lib/devPreviewUser";
import { getMysqlPool } from "@/storage/database/client";
import type { RowDataPacket } from "mysql2/promise";

type IdentityRow = { id: string; username: string; avatar?: string | null; isDesigner: number | boolean;
  isReviewer: number | boolean; isAdmin: number | boolean; isVip: number | boolean };

async function previewProfiles(ids: string[]) {
  const [users, vip] = await Promise.all([readDevPreviewUsers(true), previewVipAccounts(ids)]);
  return users.filter(user => ids.includes(user.id)).map(user => ({ ...user, isVip: vip.has(user.id) }));
}

export async function accountProfiles(ids: string[], preview = false) {
  const profiles = new Map<string, AccountProfile>();
  if (!ids.length) return profiles;
  const rows = preview
    ? await previewProfiles(ids)
    : (await (await getMysqlPool()).query<(RowDataPacket & IdentityRow)[]>(
      `SELECT id,username,avatar,is_designer AS isDesigner,is_reviewer AS isReviewer,is_admin AS isAdmin,(vip_cents>0) AS isVip
       FROM users WHERE id IN (?)`, [ids]))[0];
  for (const user of rows) {
    profiles.set(user.id, { name: user.username?.trim() || user.id, avatar: user.avatar || null, isDesigner: !!user.isDesigner,
      isReviewer: !!user.isReviewer, isAdmin: !!user.isAdmin, isVip: !!user.isVip });
  }
  return profiles;
}

export function accountBadges(orders: {userId:string; designerUserId?:string|null; reviewerId?:string|null}[], staff:boolean, preview = false) {
  const ids = new Set<string>();
  for (const order of orders) {
    if (staff) ids.add(order.userId);
    if (staff && order.reviewerId) ids.add(order.reviewerId);
    if (order.designerUserId) ids.add(order.designerUserId);
  }
  return accountProfiles([...ids], preview);
}
