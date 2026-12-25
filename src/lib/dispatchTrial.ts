import { z } from 'zod';

const utc = z.union([z.iso.datetime({precision:0}), z.iso.datetime({precision:3})]).transform(Date.parse);
const config = z.object({
  DISPATCH_SINGLE_REVIEW: z.literal('1'),
  DISPATCH_TRIAL_BUYER_ID: z.uuid(),
  DISPATCH_TRIAL_FROM: utc,
  DISPATCH_TRIAL_UNTIL: utc,
  DISPATCH_TRIAL_LIMIT: z.string().regex(/^[1-5]$/).transform(Number),
});

export type DispatchTrial = { buyerId:string; from:number; until:number; limit:number };

export function readDispatchTrial(env: Record<string,string | undefined> = process.env, now = Date.now()): DispatchTrial | null {
  const parsed = config.safeParse(env);
  if (!parsed.success) return null;
  const { DISPATCH_TRIAL_BUYER_ID:buyerId, DISPATCH_TRIAL_FROM:from, DISPATCH_TRIAL_UNTIL:until, DISPATCH_TRIAL_LIMIT:limit } = parsed.data;
  if (!(from <= now && now < until && until - from <= 4 * 60 * 60_000)) return null;
  return {buyerId, from, until, limit};
}
