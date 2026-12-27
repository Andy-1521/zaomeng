import type { NextRequest } from "next/server";
import type { RowDataPacket } from "mysql2/promise";
import { z } from "zod";
import { and, eq, inArray, sql } from "drizzle-orm";
import { getDispatchActor } from "@/lib/dispatchActor";
import { isWindowsReady } from "@/lib/dispatchAutoClaimStatus";
import { readDevelopmentPilot } from "@/lib/dispatchTrial";
import { isLocalDispatchPreviewRequest } from "@/lib/localPreviewDispatchOrders";
import { reviewError, reviewJson } from "@/lib/dispatchReviewApi";
import { getDb, getMysqlPool } from "@/storage/database/client";
import { readStation, stationReport } from "@/storage/database/dispatchStation";
import { automationJobs, automationSettings } from "@/storage/database/shared/dispatchAutomationSchema";

const source = z.enum(['legacy', 'windows']);
const change = z.union([
  z.strictObject({ enabled: z.boolean() }),
  z.strictObject({ previous: source, owner: z.literal('paused') }),
  z.strictObject({ previous: z.literal('paused'), owner: source }),
]);

export async function GET(request: NextRequest) {
  try {
    if (!(await getDispatchActor(request))?.isAdmin) return reviewJson({message:"仅管理员可查看接单设置"},403);
    // Missing columns from an older schema are unknown, not evidence of an idle worker.
    const [[row]] = await (await getMysqlPool()).query<RowDataPacket[]>(`
      SELECT s.*, UTC_TIMESTAMP(3) AS observed_at,
        (SELECT MAX(lease_expires_at) FROM dispatch_automation_jobs
         WHERE status='processing' AND production_mode='automation' AND lease <> ''
           AND lease_expires_at > UTC_TIMESTAMP(3)) AS active_until
      FROM dispatch_automation_settings s WHERE id=1`);
    if (!row) return reviewJson({message:"自动接单设置未初始化"},503);
    const age = (date?: Date | null) => date == null ? date : row.observed_at.getTime() - date.getTime();
    const station = readStation(row);
    const pilotReady = request.nextUrl.port === '5001' && isLocalDispatchPreviewRequest(request.nextUrl) &&
      readDevelopmentPilot() !== null && Boolean(row.enabled) && station?.scope === 'development_pilot' &&
      station.state === 'ready' && station.ageMs >= 0 && station.ageMs < 90_000;
    return reviewJson({enabled: Boolean(row.enabled), activity: {
      ordinaryPollAgeMs: age(row.worker_poll_at),
      trialPollAgeMs: age(row.trial_poll_at),
      station,
      owner: row.station_owner,
      leaseRemainingMs: row.active_until ? row.active_until.getTime() - row.observed_at.getTime() : null,
      ...(request.nextUrl.port === '5001' && isLocalDispatchPreviewRequest(request.nextUrl) && {pilotReady}),
    }});
  } catch (error) { return reviewError(error); }
}

export async function PATCH(request: NextRequest) {
  try {
    const actor = await getDispatchActor(request);
    if (!actor?.isAdmin || request.headers.get("sec-fetch-site") === "cross-site") return reviewJson({message:"无权限操作"},403);
    const input = change.parse(await request.json());
    if ('owner' in input) {
      const { owner, previous } = input;
      return await (await getDb()).transaction(async tx => {
        const [current] = await tx.select({enabled:automationSettings.enabled, owner:automationSettings.stationOwner, pausedFrom:automationSettings.pausedFrom,
          station:automationSettings.station, ageUs:sql<number | null>`TIMESTAMPDIFF(MICROSECOND,${automationSettings.stationAt},UTC_TIMESTAMP(3))`})
          .from(automationSettings).where(eq(automationSettings.id,1)).for('update');
        if (!current || current.owner !== previous) return reviewJson({message:'取单端已变化，请刷新后重试'},409);
        if (owner !== 'paused') {
          const station = stationReport.safeParse({...current.station, action:'station'});
          const localPilotReady = request.nextUrl.port === '5001' && isLocalDispatchPreviewRequest(request.nextUrl) &&
            readDevelopmentPilot() !== null && current.enabled && station.success && station.data.scope === 'development_pilot' &&
            station.data.state === 'ready' && current.ageUs != null && current.ageUs >= 0 && current.ageUs < 90_000_000;
          const ready = station.success && current.ageUs != null &&
            isWindowsReady({...station.data,ageMs:Math.floor(current.ageUs / 1000)}) || localPilotReady;
          if (owner === 'windows' && !ready) return reviewJson({message:'Windows 画师尚未就绪，请核对心跳和自检'},409);
          if (owner !== current.pausedFrom) {
            // Resuming the same machine is safe with a backlog. Changing machines is not:
            // the new machine cannot know the old one's pending charges or local drafts.
            const [pending] = await tx.select({id:automationJobs.id}).from(automationJobs)
              .where(and(eq(automationJobs.mode,'automation'),inArray(automationJobs.status,['processing','queued'])))
              .limit(1).for('update');
            const stopped = station.success && station.data.scope === undefined && station.data.state === 'stopped' &&
              current.ageUs != null && current.ageUs >= 0;
            if (pending || (current.pausedFrom === 'windows' && !ready && !stopped))
              return reviewJson({message:'请先核对画师状态、在制、排队任务和费用，暂不能更换取单端'},409);
          }
        }
        await tx.update(automationSettings).set({stationOwner:owner,
          pausedFrom: previous === 'paused' ? null : previous, lastPollAt:null,
          updatedBy:actor.id,updatedAt:sql`UTC_TIMESTAMP(3)`}).where(eq(automationSettings.id,1));
        return reviewJson({owner});
      });
    }
    const {enabled} = input;
    const [result] = await (await getDb()).update(automationSettings)
      .set({enabled,updatedBy:actor.id,updatedAt:sql`UTC_TIMESTAMP(3)`}).where(eq(automationSettings.id,1));
    return result.affectedRows ? reviewJson({enabled}) : reviewJson({message:"自动接单设置未初始化"},503);
  } catch(error) { return reviewError(error); }
}
