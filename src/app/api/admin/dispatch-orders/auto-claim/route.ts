import type { NextRequest } from "next/server";
import { z } from "zod";
import { eq, sql } from "drizzle-orm";
import { getDispatchActor } from "@/lib/dispatchActor";
import { reviewError, reviewJson } from "@/lib/dispatchReviewApi";
import { getDb } from "@/storage/database/client";
import { automationSettings } from "@/storage/database/shared/dispatchAutomationSchema";

export async function GET(request: NextRequest) {
  try {
    if (!(await getDispatchActor(request))?.isAdmin) return reviewJson({message:"仅管理员可查看接单设置"},403);
    const [row] = await (await getDb()).select({enabled:automationSettings.enabled})
      .from(automationSettings).where(eq(automationSettings.id,1));
    return row ? reviewJson(row) : reviewJson({message:"自动接单设置未初始化"},503);
  } catch (error) { return reviewError(error); }
}

export async function PATCH(request: NextRequest) {
  try {
    const actor = await getDispatchActor(request);
    if (!actor?.isAdmin || request.headers.get("sec-fetch-site") === "cross-site") return reviewJson({message:"无权限操作"},403);
    const {enabled} = z.object({enabled:z.boolean()}).parse(await request.json());
    const [result] = await (await getDb()).update(automationSettings)
      .set({enabled,updatedBy:actor.id,updatedAt:sql`UTC_TIMESTAMP(3)`}).where(eq(automationSettings.id,1));
    return result.affectedRows ? reviewJson({enabled}) : reviewJson({message:"自动接单设置未初始化"},503);
  } catch(error) { return reviewError(error); }
}
