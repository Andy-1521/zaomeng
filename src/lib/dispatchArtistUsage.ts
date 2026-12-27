import { z } from 'zod';

const count = z.number().int().nonnegative();

// One cumulative snapshot per worker lease. Costs are explicitly reported USD millionths, never buyer diamonds.
export const artistUsageSchema = z.strictObject({
  inputTokens: count, cachedInputTokens: count, outputTokens: count, reasoningOutputTokens: count,
  turns: count, missingTurns: count, artistCostMicros: count, unpricedTurns: count,
  googleImages: count, gptImages: count, reusedImages: count, unknownImages: count,
  imageInputTokens: count, imageOutputTokens: count, imageTokens: count, imageCostMicros: count, unpricedImages: count,
}).refine(u => u.cachedInputTokens <= u.inputTokens && u.reasoningOutputTokens <= u.outputTokens &&
  u.missingTurns <= u.turns && u.unpricedTurns <= u.turns && u.unpricedImages <= u.googleImages + u.gptImages &&
  Object.values(u).reduce((sum, n) => sum + n, 0) <= Number.MAX_SAFE_INTEGER);

export type ArtistUsage = z.infer<typeof artistUsageSchema>;
export type ArtistUsageTotal = ArtistUsage & { incompleteAttempts: number };
export const usageFields = artistUsageSchema.keyof().options;

export function summarizeUsage(attempts: number, reports: { usage: ArtistUsage; complete: boolean }[]): ArtistUsageTotal | null {
  if (!reports.length) return null;
  const total = { ...reports[0].usage, incompleteAttempts: attempts - reports.filter(row => row.complete).length };
  for (const { usage } of reports.slice(1)) {
    for (const key of usageFields) total[key] += usage[key];
  }
  if (!Number.isSafeInteger(Object.values(total).reduce((sum, n) => sum + n, 0))) throw new Error('画师用量超出统计范围');
  return total;
}
