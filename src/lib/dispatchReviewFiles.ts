import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import sharp from "sharp";
import { z } from "zod";
import type { ReviewScreenshot } from "@/storage/database/shared/dispatchAutomationSchema";
import { isPsdName, MAX_DISPATCH_REVISION_PSD_SIZE, MAX_DISPATCH_REVISION_ATTACHMENT_SIZE } from "@/lib/dispatchRevision";
import { getAliyunOSSDownloadUrl, getAliyunOSSUrl, uploadToAliyunOSS } from "@/lib/aliyunOSS";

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
    (kind === "psd" ? ext === "psd" : ["png", "jpg", "webp"].includes(ext) || (kind === "annotation" && ["gif", "psd"].includes(ext)));
}

export async function readDispatchPsd(file: File) {
  if (!file.size || file.size > MAX_DISPATCH_REVISION_PSD_SIZE) throw new ReviewInputError("请选择 120MB 内的 PSD 文件");
  const bytes = Buffer.from(await file.arrayBuffer());
  if (bytes.length < 26 || bytes.toString("latin1", 0, 4) !== "8BPS" || bytes.readUInt16BE(4) !== 1)
    throw new ReviewInputError("PSD 文件格式无效");
  return bytes;
}

export async function uploadReviewFile(jobId: string, kind: ReviewFileKind, file: FormDataEntryValue | null) {
  if (!z.uuid().safeParse(jobId).success || !(file instanceof File)) throw new ReviewInputError("附件无效");
  const psd = kind === "psd" || (kind === "annotation" && isPsdName(file.name));
  const maxBytes = kind === "annotation" ? MAX_DISPATCH_REVISION_ATTACHMENT_SIZE : (kind === "effect" ? 120 : 15) * 1024 * 1024;
  if (!psd && (!file.size || file.size > maxBytes)) throw new ReviewInputError(`请选择 ${maxBytes / 1024 / 1024} MB 内的图片文件`);
  const bytes = psd ? await readDispatchPsd(file) : Buffer.from(await file.arrayBuffer());
  let ext: string;
  let mime: string;
  if (psd) {
    ext = "psd"; mime = "application/octet-stream";
  } else {
    const meta = await sharp(bytes, { limitInputPixels: 100_000_000 }).metadata().catch(() => null);
    const formats = kind === "annotation" ? ["jpeg", "png", "webp", "gif"] : ["jpeg", "png", "webp"];
    if (!meta?.width || !meta.height || !formats.includes(meta.format))
      throw new ReviewInputError(kind === "annotation" ? "附件支持 PNG、JPG、WebP、GIF 和 PSD" : "图片支持 PNG、JPG 和 WebP");
    ext = meta.format === "jpeg" ? "jpg" : meta.format;
    mime = "image/" + meta.format;
  }
  const key = `dispatch-review/${jobId}/${kind}-${randomUUID()}.${ext}`;
  await uploadToAliyunOSS(bytes, key, mime, true);
  return key;
}

export async function signReviewScreenshot(jobId: string, image: ReviewScreenshot) {
  if (!validReviewKey(jobId, "annotation", image.key)) throw new ReviewInputError("修改截图与稿件不匹配");
  return { name: image.name, size: image.size, url: await (isPsdName(image.key) ? getAliyunOSSDownloadUrl(image.key, image.name, 1800) : getAliyunOSSUrl(image.key, 1800)) };
}
