import { storedAccountRole, accountRoleFlags, exclusiveWorkRolePatch } from './accountIdentity';
import { mkdir, readFile, writeFile } from 'fs/promises';
import { join } from 'path';
import { randomUUID } from 'crypto';

type MaterialPreviewUserCache = {
  user?: {
    id?: unknown;
    username?: unknown;
    avatar?: unknown;
    email?: unknown;
    points?: unknown;
    isAdmin?: unknown;
    isReviewer?: unknown;
    isDesigner?: unknown;
    createdAt?: unknown;
  };
};

type DevPreviewUsersCache = {
  users?: DevPreviewUser[];
};

export type DevPreviewUser = {
  id: string;
  username: string;
  avatar?: string;
  email?: string;
  password?: string;
  points: number;
  isAdmin: boolean;
  isReviewer: boolean;
  isDesigner: boolean;
  createdAt?: string;
};

export function isLocalDevPreviewWorkspace() {
  const workspace = process.cwd();
  return workspace.startsWith('/Users/andy/Documents/zaomeng/')
    || workspace.startsWith('/Users/andy/.codex/worktrees/');
}

function isAllowed(allowLocalPreview: boolean) {
  return allowLocalPreview && isLocalDevPreviewWorkspace();
}

function devUsersCachePath() {
  return join(process.cwd(), '.cache', 'dev-users-preview.json');
}

function normalizePreviewUser(user: MaterialPreviewUserCache['user'] | Partial<DevPreviewUser> | undefined | null): DevPreviewUser | null {
  const id = typeof user?.id === 'string' ? user.id : '';
  if (!id) return null;

  return {
    id,
    username: typeof user?.username === 'string' && user.username.trim() ? user.username : '本地预览',
    avatar: typeof user?.avatar === 'string' ? user.avatar : undefined,
    email: typeof user?.email === 'string' ? user.email : undefined,
    password: typeof (user as Partial<DevPreviewUser>)?.password === 'string' ? (user as Partial<DevPreviewUser>).password : undefined,
    points: typeof user?.points === 'number' && Number.isFinite(user.points) ? user.points : 0,
    ...accountRoleFlags(storedAccountRole({
      isAdmin: user?.isAdmin === true || user?.isAdmin === 1,
      isReviewer: user?.isReviewer === true || user?.isReviewer === 1,
      isDesigner: user?.isDesigner === true || user?.isDesigner === 1,
    })),
    createdAt: typeof user?.createdAt === 'string' ? user.createdAt : undefined,
  };
}

async function readMaterialPreviewUser(allowLocalPreview = process.env.NODE_ENV !== 'production'): Promise<DevPreviewUser | null> {
  if (!isAllowed(allowLocalPreview)) return null;

  try {
    const filePath = join(process.cwd(), '.cache', 'material-preview.json');
    const raw = await readFile(filePath, 'utf8');
    const parsed = JSON.parse(raw) as MaterialPreviewUserCache;
    return normalizePreviewUser(parsed.user);
  } catch {
    return null;
  }
}

async function readDevUsersCache(allowLocalPreview = process.env.NODE_ENV !== 'production'): Promise<DevPreviewUser[]> {
  if (!isAllowed(allowLocalPreview)) return [];

  try {
    const raw = await readFile(devUsersCachePath(), 'utf8');
    const parsed = JSON.parse(raw) as DevPreviewUsersCache;
    return (Array.isArray(parsed.users) ? parsed.users : [])
      .map((user) => normalizePreviewUser(user))
      .filter((user): user is DevPreviewUser => Boolean(user));
  } catch {
    return [];
  }
}

async function writeDevUsersCache(users: DevPreviewUser[]) {
  await mkdir(join(process.cwd(), '.cache'), { recursive: true });
  await writeFile(devUsersCachePath(), JSON.stringify({ users }, null, 2), 'utf8');
}

export function isLocalDevPreviewHost(hostname: string) {
  const isLocalHost = hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1';
  return isLocalHost && isLocalDevPreviewWorkspace();
}

export async function readDevPreviewUsers(allowLocalPreview = process.env.NODE_ENV !== 'production') {
  if (!isAllowed(allowLocalPreview)) return [];
  const [materialUser, cacheUsers] = await Promise.all([
    readMaterialPreviewUser(allowLocalPreview),
    readDevUsersCache(allowLocalPreview),
  ]);
  const users = materialUser ? [materialUser, ...cacheUsers] : cacheUsers;
  const seen = new Set<string>();
  return users.filter((user) => {
    if (seen.has(user.id)) return false;
    seen.add(user.id);
    return true;
  });
}

export async function readDevPreviewUser(allowLocalPreview = process.env.NODE_ENV !== 'production'): Promise<DevPreviewUser | null> {
  return (await readMaterialPreviewUser(allowLocalPreview)) || (await readDevUsersCache(allowLocalPreview))[0] || null;
}

export async function readDevPreviewUserById(id: string, allowLocalPreview = process.env.NODE_ENV !== 'production'): Promise<DevPreviewUser | null> {
  const normalizedId = id.trim();
  if (!normalizedId) return null;
  const users = await readDevPreviewUsers(allowLocalPreview);
  return users.find((user) => user.id === normalizedId) || null;
}

export async function readDevPreviewUserByEmail(email: string, allowLocalPreview = process.env.NODE_ENV !== 'production'): Promise<DevPreviewUser | null> {
  const normalizedEmail = email.trim().toLowerCase();
  if (!normalizedEmail) return null;
  const users = await readDevPreviewUsers(allowLocalPreview);
  return users.find((user) => user.email?.toLowerCase() === normalizedEmail) || null;
}

export async function createDevPreviewUser(data: {
  username: string;
  email: string;
  password: string;
  points?: number;
  isAdmin?: boolean;
  isReviewer?: boolean;
  isDesigner?: boolean;
}, allowLocalPreview = process.env.NODE_ENV !== 'production') {
  if (!isAllowed(allowLocalPreview)) {
    throw new Error('本地预览账号仅允许在开发环境创建');
  }

  const email = data.email.trim().toLowerCase();
  const existing = await readDevPreviewUserByEmail(email, allowLocalPreview);
  if (existing) throw new Error('该邮箱已注册');

  const now = new Date().toISOString();
  const user: DevPreviewUser = {
    id: `local-user-${randomUUID()}`,
    username: data.username.trim() || email.split('@')[0] || '本地测试用户',
    email,
    password: data.password,
    points: Number.isFinite(data.points) ? Number(data.points) : 100,
    ...exclusiveWorkRolePatch({isAdmin: data.isAdmin === true, isDesigner: data.isDesigner === true, isReviewer: data.isReviewer === true}),
    createdAt: now,
  };

  const cacheUsers = await readDevUsersCache(allowLocalPreview);
  await writeDevUsersCache([user, ...cacheUsers].slice(0, 100));
  return user;
}

export async function updateDevPreviewUser(id: string, patch: Partial<Pick<DevPreviewUser, 'username' | 'password' | 'points' | 'isAdmin' | 'isReviewer' | 'isDesigner'>>) {
  const cacheUsers = await readDevUsersCache(true);
  const index = cacheUsers.findIndex((user) => user.id === id);
  if (index < 0) throw new Error('本地预览用户不存在');
  const updated = { ...cacheUsers[index], ...exclusiveWorkRolePatch(patch) };
  const nextUsers = [...cacheUsers];
  nextUsers[index] = updated;
  await writeDevUsersCache(nextUsers);
  return updated;
}

export async function deleteDevPreviewUserByEmail(email: string) {
  const normalizedEmail = email.trim().toLowerCase();
  const cacheUsers = await readDevUsersCache(true);
  const nextUsers = cacheUsers.filter((user) => user.email?.toLowerCase() !== normalizedEmail);
  if (nextUsers.length === cacheUsers.length) return null;
  await writeDevUsersCache(nextUsers);
  return true;
}
