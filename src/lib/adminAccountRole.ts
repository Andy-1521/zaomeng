import { NextRequest, NextResponse } from "next/server";
import { eq, inArray, sql } from "drizzle-orm";
import { storedAccountRole, accountRoleFlags, accountRoleLabels, type AccountRole, type AccountRoles } from "./accountIdentity";
import { getDispatchActor } from "./dispatchActor";
import { readDevPreviewUserById, updateDevPreviewUser } from "./devPreviewUser";
import { getDb } from "@/storage/database/client";
import { users } from "@/storage/database/shared/schema";

type LegacyFlag = "isAdmin" | "isDesigner" | "isReviewer";
const legacyRoles: Record<LegacyFlag, AccountRole> = {isAdmin:"admin", isDesigner:"designer", isReviewer:"reviewer"};
const fail = (message: string, status: number) => NextResponse.json({success:false, message}, {status});

export async function changeAccountRole(request: NextRequest, legacyFlag?: LegacyFlag) {
  try {
    const actor = await getDispatchActor(request);
    if (!actor?.isAdmin || request.headers.get("sec-fetch-site") === "cross-site") return fail("需要管理员权限",403);
    const body = await request.json().catch(() => null);
    if (legacyFlag === "isReviewer" || body?.role === "reviewer") return fail("审核员身份已暂停使用",403);
    const targetId = body?.targetUserId;
    if (typeof targetId !== "string" || !targetId.trim()) return fail("请选择用户",400);
    if (targetId === actor.id) return fail("当前登录账号的身份为只读",403);
    if (legacyFlag ? typeof body[legacyFlag] !== "boolean" : !Object.hasOwn(accountRoleLabels,body.role)) {
      return fail("身份无效",400);
    }

    function nextRole(target: AccountRoles): AccountRole {
      if (!legacyFlag) return body.role;
      const requested = legacyRoles[legacyFlag];
      if (body[legacyFlag]) return requested;
      return storedAccountRole(target) === requested ? "user" : storedAccountRole(target);
    }

    function success(role: AccountRole) {
      const flags = accountRoleFlags(role);
      const data = legacyFlag === "isAdmin" ? {id:targetId, isAdmin:flags.isAdmin}
        : legacyFlag ? {id:targetId, isDesigner:flags.isDesigner, isReviewer:flags.isReviewer} : {id:targetId, ...flags};
      return NextResponse.json({success:true, data});
    }
    if (actor.preview) {
      const target = await readDevPreviewUserById(targetId,true);
      if (!target) return fail("用户不存在",404);
      const role = nextRole(target);
      await updateDevPreviewUser(targetId,accountRoleFlags(role));
      return success(role);
    }

    const db = await getDb();
    return await db.transaction(async tx => {
      // Recheck the actor under lock so two admins cannot remove each other's access concurrently.
      const rows = await tx.select({id:users.id,isAdmin:users.isAdmin,isDesigner:users.isDesigner,isReviewer:users.isReviewer,isActive:users.isActive})
        .from(users).where(inArray(users.id,[actor.id,targetId])).orderBy(users.id).for("update");
      const admin = rows.find(row=>row.id===actor.id);
      const target = rows.find(row=>row.id===targetId);
      if (!admin?.isActive || !admin.isAdmin) return fail("需要管理员权限",403);
      if (!target) return fail("用户不存在",404);
      const role = nextRole(target);
      await tx.update(users).set({...accountRoleFlags(role),updatedAt:sql`UTC_TIMESTAMP()`}).where(eq(users.id,targetId));
      return success(role);
    });
  } catch (error) {
    console.error("[用户管理] 身份更新失败",error);
    return fail("身份更新失败，请重试",503);
  }
}
