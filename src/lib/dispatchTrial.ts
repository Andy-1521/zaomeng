import { z } from 'zod';
import { isLocalDevPreviewWorkspace } from './devPreviewUser';

const utc = z.union([z.iso.datetime({precision:0}), z.iso.datetime({precision:3})]).transform(Date.parse);

// Misconfigured acceptance stations must not fall through to the unrestricted queue.
export function readResidentTest(env: Record<string,string | undefined> = process.env) {
  if (env.DISPATCH_RESIDENT_TEST === undefined && env.DISPATCH_RESIDENT_BUYER === undefined &&
      env.DISPATCH_RESIDENT_FROM === undefined) return null;
  const db = URL.parse(env.MYSQL_URL || '');
  const id = z.uuid().safeParse(env.DISPATCH_RESIDENT_BUYER);
  const from = utc.safeParse(env.DISPATCH_RESIDENT_FROM);
  if (env.DISPATCH_RESIDENT_TEST !== '1' || env.DISPATCH_SINGLE_REVIEW !== '1' || !id.success || !from.success ||
      db?.protocol !== 'mysql:' || db.host !== 'localhost' || db.username !== 'win_resident' ||
      db.pathname !== '/zaomeng_win_resident_01' || Array.from(db.searchParams).length !== 1 ||
      !db.searchParams.get('socketPath')?.endsWith('/ZaomengDev5001/WindowsResident/db.sock')) {
    throw new Error('常驻验收站配置不符，已拒绝接单');
  }
  return {buyerId:id.data, from:from.data};
}

export function residentBuyer(env: Record<string,string | undefined> = process.env) {
  return readResidentTest(env)?.buyerId ?? null;
}

const config = z.object({
  DISPATCH_SINGLE_REVIEW: z.literal('1'),
  DISPATCH_TRIAL_GUIDED: z.literal('0').optional(),
  DISPATCH_TRIAL_GUIDED_BACKLOG_ID: z.undefined(),
  DISPATCH_TRIAL_BUYER_ID: z.uuid(),
  DISPATCH_TRIAL_FROM: utc,
  DISPATCH_TRIAL_UNTIL: utc,
  DISPATCH_TRIAL_LIMIT: z.string().regex(/^[1-5]$/).transform(Number),
});

const guidedConfig = config.extend({
  DISPATCH_SINGLE_REVIEW: z.literal('0'),
  DISPATCH_TRIAL_GUIDED: z.literal('1'),
  DISPATCH_TRIAL_GUIDED_BACKLOG_ID: z.uuid().optional(),
  DISPATCH_TRIAL_BUYER_ID: z.union([z.uuid(),z.templateLiteral(['local-user-',z.uuid()])]),
  DISPATCH_TRIAL_LIMIT: z.literal('1').transform(Number),
});

export type DispatchTrial = { buyerId:string; from:number; until:number; limit:number; guided?:true; backlogId?:string };

const developmentPilotConfig = z.object({
  DISPATCH_SINGLE_REVIEW: z.literal('1'),
  DISPATCH_TRIAL_BUYER_ID: z.uuid(),
});

export function readDevelopmentPilot(env: Record<string,string | undefined> = process.env): {buyerId:string} | null {
  const cwd = process.cwd();
  const localWorkspace = isLocalDevPreviewWorkspace() || /^\/(?:private\/)?tmp\/zm-orders\.[^/]+\/preview5001\./.test(cwd);
  if (process.env.NODE_ENV === 'production' || !localWorkspace) return null;
  const parsed = developmentPilotConfig.safeParse(env);
  if (!parsed.success) return null;
  return {buyerId: parsed.data.DISPATCH_TRIAL_BUYER_ID};
}

export function readDispatchTrial(env: Record<string,string | undefined> = process.env, now = Date.now()): DispatchTrial | null {
  const guided = env.DISPATCH_TRIAL_GUIDED === '1';
  if (guided && (process.env.NODE_ENV !== 'development' ||
      process.cwd() !== '/Users/andy/.codex/worktrees/dispatch-six-20261213/projects')) return null;
  const parsed = (guided ? guidedConfig : config).safeParse(env);
  if (!parsed.success) return null;
  const { DISPATCH_TRIAL_BUYER_ID:buyerId, DISPATCH_TRIAL_FROM:from, DISPATCH_TRIAL_UNTIL:until, DISPATCH_TRIAL_LIMIT:limit } = parsed.data;
  if (!(from <= now && now < until && until - from <= (guided ? 2 : 4) * 60 * 60_000)) return null;
  const backlogId = parsed.data.DISPATCH_TRIAL_GUIDED_BACKLOG_ID;
  return {buyerId, from, until, limit, ...(guided && {guided:true as const}), ...(backlogId && {backlogId})};
}
