import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import sharp from "sharp";
import { z } from "zod";
import type { ReviewScreenshot } from "@/storage/database/shared/dispatchAutomationSchema";
import { MAX_DISPATCH_REVISION_ATTACHMENT_SIZE } from "@/lib/dispatchRevision";
import { getAliyunOSSUrl, uploadToAliyunOSS } from "@/lib/aliyunOSS";

export type ReviewFileKind = "effect" | "comparison" | "psd" | "annotation";
export class ReviewInputError extends Error {
  constructor(message: string, readonly status = 400) { super(message); }
}

export function isWorkerAuthorized(header: string | null, token = process.env.DISPATCH_WORKER_TOKEN) {
  if (!token || token.length < 32 || !header?.startsWith("Bearer ")) return false;
  const hash = (s: string) => createHash("sha256").update(s).digest();
  return timingSafeEqual(hash(header.slice(7)), hash(token));
}

export function validReviewKey(jobId: string, kind: ReviewFileKind, key: string) {
  const prefix = `dispatch-review/${jobId}/${kind}-`;
  if (!z.uuid().safeParse(jobId).success || !key.startsWith(prefix)) return false;
  const [id, ext, ...rest] = key.slice(prefix.length).split(".");
  return !rest.length && z.uuid().safeParse(id).success &&
    (kind === "psd" ? ext === "psd" : ["png", "jpg", "webp"].includes(ext));
}

export async function uploadReviewFile(jobId: string, kind: ReviewFileKind, file: FormDataEntryValue | null) {
  const maxBytes = kind === "annotation" ? MAX_DISPATCH_REVISION_ATTACHMENT_SIZE : (kind === "psd" ? 120 : 15) * 1024 * 1024;
  if (!z.uuid().safeParse(jobId).success || !(file instanceof File) || !file.size || file.size > maxBytes)
    throw new ReviewInputError(`请选择 ${maxBytes / 1024 / 1024} MB 内的${kind === "psd" ? " PSD" : "图片"}文件`);
  const bytes = Buffer.from(await file.arrayBuffer());
  let ext: string;
  let mime: string;
  if (kind === "psd") {
    if (bytes.length < 26 || bytes.toString("ascii", 0, 4) !== "8BPS" || bytes.readUInt16BE(4) !== 1)
      throw new ReviewInputError("PSD 文件格式无效");
    ext = "psd"; mime = "application/octet-stream";
  } else {
    const meta = await sharp(bytes, { limitInputPixels: 100_000_000 }).metadata().catch(() => null);
    if (!meta?.width || !meta.height || !["jpeg", "png", "webp"].includes(meta.format))
      throw new ReviewInputError("图片支持 PNG、JPG 和 WebP");
    ext = meta.format === "jpeg" ? "jpg" : meta.format;
    mime = "image/" + meta.format;
  }
  const key = `dispatch-review/${jobId}/${kind}-${randomUUID()}.${ext}`;
  await uploadToAliyunOSS(bytes, key, mime, true);
  return key;
}

export async function signReviewScreenshot(jobId: string, image: ReviewScreenshot) {
  if (!validReviewKey(jobId, "annotation", image.key)) throw new ReviewInputError("修改截图与稿件不匹配");
  return { name: image.name, size: image.size, url: await getAliyunOSSUrl(image.key, 1800) };
}
