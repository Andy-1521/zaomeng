import { maxProductionSlots } from './dispatchAutomationArtists';

export const stationIssues = ['photoshop', 'disk', 'check', 'network', 'review'] as const;
export const stationStates = ['starting', 'ready', 'busy', ...stationIssues, 'draining', 'stopped'] as const;
export type ClaimOwner = 'legacy' | 'paused' | 'windows';

export type StationActivity = {
  platform: 'windows';
  scope?: 'trial' | 'development_pilot';
  state: typeof stationStates[number];
  active: number;
  capacity: number;
  ageMs: number;
  lastIssue?: { state: typeof stationIssues[number]; ageMs: number };
};

export type AutoClaimActivity = {
  ordinaryPollAgeMs?: number | null;
  trialPollAgeMs?: number | null;
  leaseRemainingMs?: number | null;
  pilotReady?: boolean;
  station?: StationActivity | null;
  owner?: ClaimOwner;
};

const recentMs = 90_000;
const issueNames = {
  photoshop: 'Photoshop 忙碌', disk: '磁盘空间不足', check: '自检未通过',
  network: '网络异常', review: '订单或费用待核对',
};

function duration(ms: number) {
  if (ms < 120_000) return `${Math.floor(ms / 1000)}秒`;
  if (ms < 3_600_000) return `${Math.floor(ms / 60_000)}分钟`;
  if (ms < 86_400_000) return `${Math.floor(ms / 3_600_000)}小时`;
  return `${Math.floor(ms / 86_400_000)}天`;
}

type StationStatus = { label: string; warning?: boolean; load?: string; detail?: string; history?: string };

export function validStationLoad({ state, active, capacity }: Pick<StationActivity, 'state' | 'active' | 'capacity'>) {
  if (!stationStates.includes(state) || !Number.isInteger(capacity) || capacity < 1 || capacity > maxProductionSlots ||
      !Number.isInteger(active) || active < 0 || active > capacity) return false;
  if (state === 'busy') return active > 0;
  if (state === 'starting' || state === 'ready' || state === 'stopped') return active === 0;
  return true;
}

export function isWindowsReady(station: StationActivity | null | undefined, elapsedMs = 0) {
  return station?.platform === 'windows' && station.scope === undefined && station.state === 'ready' && validStationLoad(station) &&
    Number.isSafeInteger(station.ageMs) && station.ageMs >= 0 && elapsedMs >= 0 && station.ageMs + elapsedMs < recentMs;
}

function describeStation(station: StationActivity | null, elapsedMs: number): StationStatus {
  if (station === null) return { label: 'Windows 画师未上报' };
  const { platform, scope, state, active, capacity, ageMs, lastIssue } = station;
  if (platform !== 'windows' || (scope !== undefined && scope !== 'trial' && scope !== 'development_pilot') ||
      !Number.isSafeInteger(ageMs) || ageMs < 0 || !validStationLoad(station)) {
    return { label: 'Windows 画师状态未知' };
  }

  const name = scope === 'trial' ? 'Windows 试单画师' : scope === 'development_pilot' ? 'Windows 开发试点' : 'Windows 画师';
  const age = ageMs + elapsedMs;
  const online = age < recentMs && state !== 'stopped';
  const history = lastIssue && stationIssues.includes(lastIssue.state) && Number.isSafeInteger(lastIssue.ageMs) &&
    lastIssue.ageMs >= ageMs && (!online || lastIssue.state !== state)
    ? `最近异常：${issueNames[lastIssue.state]}（${duration(lastIssue.ageMs + elapsedMs)}前）` : undefined;
  if (!online) return {
    label: state === 'stopped' ? `${name}已停止` : `${name}离线 · ${duration(age)}前上报`,
    warning: true, history,
  };
  const detail = state === 'starting' ? '启动中' : state === 'draining' ? '停领收尾中' :
    state === 'ready' || state === 'busy' ? undefined : `暂停取单：${issueNames[state]}`;
  return { label: `${name}在线`, load: `在制 ${active}/${capacity}`, warning: !!detail, detail, history };
}

function pollLabel(age: number | null | undefined, elapsedMs: number) {
  if (age === null) return '未见轮询';
  if (typeof age !== 'number' || !Number.isSafeInteger(age) || age < 0) return '未知';
  const ms = age + elapsedMs;
  if (ms <= recentMs) return '近90秒有轮询';
  return `${duration(ms)}未轮询`;
}

export function describeAutoClaimActivity(activity: AutoClaimActivity | undefined, elapsedMs: number) {
  if (!activity || !Number.isFinite(elapsedMs) || elapsedMs < 0 || elapsedMs >= recentMs) return null;
  const { ordinaryPollAgeMs, trialPollAgeMs, leaseRemainingMs, owner } = activity;
  const leased = typeof leaseRemainingMs === 'number' && Number.isSafeInteger(leaseRemainingMs) && leaseRemainingMs > elapsedMs;
  const station = activity.station === undefined ? undefined : describeStation(activity.station, elapsedMs);
  const pilotReady = activity.pilotReady === true && activity.station?.scope === 'development_pilot' &&
    activity.station.state === 'ready' && validStationLoad(activity.station) && Number.isSafeInteger(activity.station.ageMs) &&
    activity.station.ageMs >= 0 && activity.station.ageMs + elapsedMs < recentMs;
  const control = owner === 'paused' || owner === 'windows' ||
    (owner === 'legacy' && activity.station?.platform === 'windows' && activity.station.scope === undefined)
    ? { owner, windowsReady: isWindowsReady(activity.station, elapsedMs) || pilotReady } : undefined;
  if (ordinaryPollAgeMs === undefined && trialPollAgeMs === undefined && !leased && !station && !control) return null;
  return { ordinary: pollLabel(ordinaryPollAgeMs, elapsedMs), trial: pollLabel(trialPollAgeMs, elapsedMs), leased,
    ...(station && { station }), ...(control && { control }) };
}
