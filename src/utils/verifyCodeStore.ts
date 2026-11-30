import { deleteCache, getCache, setCache } from "@/lib/redis";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

type VerifyCodePayload = {
  code: string;
  expireAt: number;
};

const memoryVerifyCodeStore = new Map<string, VerifyCodePayload>();
const previewVerifyCodesPath = join(
  process.cwd(),
  ".cache",
  "verify-codes-preview.json",
);

function getKey(identifier: string) {
  return `verify-code:${identifier}`;
}

function canUseMemoryFallback() {
  return process.env.NODE_ENV !== 'production';
}

function shouldUseMemoryFirst() {
  return canUseMemoryFallback() && !process.env.REDIS_URL;
}

function readPreviewVerifyCodes() {
  if (!canUseMemoryFallback()) return {};
  try {
    if (!existsSync(previewVerifyCodesPath)) return {};
    const parsed = JSON.parse(readFileSync(previewVerifyCodesPath, "utf8")) as Record<
      string,
      VerifyCodePayload
    >;
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function writePreviewVerifyCodes(codes: Record<string, VerifyCodePayload>) {
  if (!canUseMemoryFallback()) return;
  mkdirSync(dirname(previewVerifyCodesPath), { recursive: true });
  writeFileSync(previewVerifyCodesPath, `${JSON.stringify(codes, null, 2)}\n`, "utf8");
}

function setPreviewVerifyCode(key: string, payload: VerifyCodePayload) {
  memoryVerifyCodeStore.set(key, payload);
  const codes = readPreviewVerifyCodes();
  codes[key] = payload;
  writePreviewVerifyCodes(codes);
}

function getPreviewVerifyCode(key: string) {
  return memoryVerifyCodeStore.get(key) || readPreviewVerifyCodes()[key] || null;
}

function removePreviewVerifyCode(key: string) {
  const removedFromMemory = memoryVerifyCodeStore.delete(key);
  const codes = readPreviewVerifyCodes();
  const existedInFile = key in codes;
  if (existedInFile) {
    delete codes[key];
    writePreviewVerifyCodes(codes);
  }
  return removedFromMemory || existedInFile;
}

function shouldUseMemoryFallbackForError(error: unknown) {
  if (!canUseMemoryFallback()) return false;
  const message = [
    error instanceof Error ? error.message : '',
    error instanceof Error && error.cause instanceof Error ? error.cause.message : '',
  ].join(' ');
  // 开发环境里 Redis 经常未启动；任何缓存层异常都允许退回内存，避免阻断注册/登录测试。
  return Boolean(message) || true;
}

class VerifyCodeStore {
  async set(identifier: string, code: string, expireMinutes = 5) {
    const expireAt = Date.now() + expireMinutes * 60 * 1000;
    const key = getKey(identifier);
    const payload = { code, expireAt } satisfies VerifyCodePayload;

    if (shouldUseMemoryFirst()) {
      setPreviewVerifyCode(key, payload);
      return;
    }

    try {
      await setCache<VerifyCodePayload>(key, payload, expireMinutes * 60);
    } catch (error) {
      if (!canUseMemoryFallback() || !shouldUseMemoryFallbackForError(error)) throw error;
      setPreviewVerifyCode(key, payload);
      console.warn('[VerifyCodeStore] Redis 不可用，开发环境使用内存验证码兜底');
    }
  }

  async check(identifier: string, code: string): Promise<boolean> {
    const key = getKey(identifier);
    let stored: VerifyCodePayload | null = null;

    if (shouldUseMemoryFirst()) {
      stored = getPreviewVerifyCode(key);
    } else try {
      stored = await getCache<VerifyCodePayload>(key);
    } catch (error) {
      if (!canUseMemoryFallback() || !shouldUseMemoryFallbackForError(error)) throw error;
      stored = getPreviewVerifyCode(key);
    }

    if (!stored) {
      return false;
    }

    if (Date.now() > stored.expireAt) {
      await this.remove(identifier);
      return false;
    }

    return stored.code === code;
  }

  async verify(identifier: string, code: string): Promise<boolean> {
    const isValid = await this.check(identifier, code);

    if (isValid) {
      await this.remove(identifier);
    }

    return isValid;
  }

  async remove(identifier: string): Promise<boolean> {
    const key = getKey(identifier);
    if (shouldUseMemoryFirst()) {
      return removePreviewVerifyCode(key);
    }

    try {
      return (await deleteCache(key)) > 0;
    } catch (error) {
      if (!canUseMemoryFallback() || !shouldUseMemoryFallbackForError(error)) throw error;
      return removePreviewVerifyCode(key);
    }
  }

  async cleanup() {
    const now = Date.now();
    for (const [key, payload] of memoryVerifyCodeStore.entries()) {
      if (now > payload.expireAt) memoryVerifyCodeStore.delete(key);
    }
    const codes = readPreviewVerifyCodes();
    let changed = false;
    for (const [key, payload] of Object.entries(codes)) {
      if (now > payload.expireAt) {
        delete codes[key];
        changed = true;
      }
    }
    if (changed) writePreviewVerifyCodes(codes);
  }
}

export const verifyCodeStore = new VerifyCodeStore();
