import { readDevPreviewUsers } from "@/lib/devPreviewUser";
import { getMysqlPool } from "@/storage/database/client";
import type { RowDataPacket } from "mysql2/promise";

export async function accountBadges(orders: {userId:string; designerUserId?:string|null}[], staff:boolean, preview = false) {
  const ids = new Set<string>();
  for (const order of orders) {
    if (staff) ids.add(order.userId);
    if (order.designerUserId) ids.add(order.designerUserId);
  }
  const badges = new Map<string, {name:string; avatar:string|null; isVip:boolean}>();
  if (!ids.size) return badges;
  const users = preview ? (await readDevPreviewUsers(true)).map(user=>({...user,isVip:false})) :
    (await (await getMysqlPool()).query<RowDataPacket[]>("SELECT id,username,avatar,(vip_cents>0) AS isVip FROM users WHERE id IN (?)", [[...ids]]))[0];
  for (const user of users) if (ids.has(user.id))
    badges.set(user.id,{name:user.username, avatar:user.avatar || null, isVip:Boolean(user.isVip)});
  return badges;
}
