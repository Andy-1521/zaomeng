import type { NextRequest } from "next/server";
import type { RowDataPacket } from "mysql2/promise";
import { z } from "zod";
import { eq, sql } from "drizzle-orm";
import { getDispatchActor } from "@/lib/dispatchActor";
import { reviewError, reviewJson } from "@/lib/dispatchReviewApi";
import { getDb, getMysqlPool } from "@/storage/database/client";
import { automationSettings } from "@/storage/database/shared/dispatchAutomationSchema";

export async function GET(request: NextRequest) {
  try {
    if (!(await getDispatchActor(request))?.isAdmin) return reviewJson({message:"仅管理员可查看接单设置"},403);
    // Read the singleton as stored: before migration, a missing trial column is unknown, not a NULL poll.
    const [[row]] = await (await getMysqlPool()).query<RowDataPacket[]>(`
      SELECT s.*, UTC_TIMESTAMP(3) AS observed_at,
        (SELECT MAX(lease_expires_at) FROM dispatch_automation_jobs
         WHERE status='processing' AND production_mode='automation' AND lease <> ''
           AND lease_expires_at > UTC_TIMESTAMP(3)) AS active_until
      FROM dispatch_automation_settings s WHERE id=1`);
    if (!row) return reviewJson({message:"自动接单设置未初始化"},503);
    const age = (date?: Date | null) => date == null ? date : row.observed_at.getTime() - date.getTime();
    return reviewJson({enabled: Boolean(row.enabled), activity: {
      ordinaryPollAgeMs: age(row.worker_poll_at),
      trialPollAgeMs: age(row.trial_poll_at),
      leaseRemainingMs: row.active_until ? row.active_until.getTime() - row.observed_at.getTime() : null,
    }});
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
