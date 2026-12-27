import type { ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { z } from 'zod';
import { stationIssues, stationStates, validStationLoad, type StationActivity } from '@/lib/dispatchAutoClaimStatus';
import { DispatchAutomationError } from '@/lib/dispatchAutomationError';
import { getMysqlPool } from './client';

const issue = z.enum(stationIssues);
const snapshot = z.strictObject({
  platform: z.literal('windows'), scope: z.enum(['trial','development_pilot']).optional(), state: z.enum(stationStates),
  active: z.int(), capacity: z.int(),
}).refine(validStationLoad);

export const stationReport = snapshot.safeExtend({ action: z.literal('station') });

export async function recordStation({ platform, scope, state, active, capacity }: z.infer<typeof stationReport>) {
  const problem = issue.safeParse(state).data ?? null;
  const report = JSON.stringify({ platform, scope, state, active, capacity });
  // MySQL evaluates assignments left to right: check the previous scope before replacing station_json.
  const [result] = await (await getMysqlPool()).execute<ResultSetHeader>(`UPDATE dispatch_automation_settings SET
    station_issue = CASE WHEN ? IS NOT NULL THEN ?
      WHEN JSON_UNQUOTE(JSON_EXTRACT(station_json, '$.scope')) <=> ? THEN station_issue ELSE NULL END,
    station_issue_at = CASE WHEN ? IS NOT NULL THEN UTC_TIMESTAMP(3)
      WHEN JSON_UNQUOTE(JSON_EXTRACT(station_json, '$.scope')) <=> ? THEN station_issue_at ELSE NULL END,
    station_json = ?, station_at = UTC_TIMESTAMP(3) WHERE id=1`,
  [problem, problem, scope ?? null, problem, scope ?? null, report]);
  if (!result.affectedRows) throw new DispatchAutomationError(503, '制作端状态尚未初始化');
}

export function readStation(row: RowDataPacket): StationActivity | null | undefined {
  if (row.station_json === null && row.station_at === null) return null;
  const saved = snapshot.safeParse(row.station_json);
  if (!saved.success || !(row.station_at instanceof Date)) return undefined;
  const ageMs = row.observed_at.getTime() - row.station_at.getTime();
  const last = issue.safeParse(row.station_issue);
  const issueAge = row.station_issue_at instanceof Date ? row.observed_at.getTime() - row.station_issue_at.getTime() : -1;
  return { ...saved.data, ageMs, ...(last.success && issueAge >= ageMs && { lastIssue: { state: last.data, ageMs: issueAge } }) };
}
