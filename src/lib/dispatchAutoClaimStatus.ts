export type AutoClaimActivity = {
  ordinaryPollAgeMs?: number | null;
  trialPollAgeMs?: number | null;
  leaseRemainingMs?: number | null;
};

const recentMs = 90_000;

function pollLabel(age: number | null | undefined, elapsedMs: number) {
  if (age === null) return '未见取单';
  if (typeof age !== 'number' || !Number.isSafeInteger(age) || age < 0) return '未知';
  const ms = age + elapsedMs;
  if (ms <= recentMs) return '近90秒有轮询';
  if (ms < 120_000) return `${Math.floor(ms / 1000)}秒未取单`;
  if (ms < 3_600_000) return `${Math.floor(ms / 60_000)}分钟未取单`;
  if (ms < 86_400_000) return `${Math.floor(ms / 3_600_000)}小时未取单`;
  return `${Math.floor(ms / 86_400_000)}天未取单`;
}

export function describeAutoClaimActivity(activity: AutoClaimActivity | undefined, elapsedMs: number) {
  if (!activity || !Number.isFinite(elapsedMs) || elapsedMs < 0 || elapsedMs >= recentMs) return null;
  const { ordinaryPollAgeMs, trialPollAgeMs, leaseRemainingMs } = activity;
  const leased = typeof leaseRemainingMs === 'number' && Number.isSafeInteger(leaseRemainingMs) && leaseRemainingMs > elapsedMs;
  if (ordinaryPollAgeMs === undefined && trialPollAgeMs === undefined && !leased) return null;
  return { ordinary: pollLabel(ordinaryPollAgeMs, elapsedMs), trial: pollLabel(trialPollAgeMs, elapsedMs), leased };
}
