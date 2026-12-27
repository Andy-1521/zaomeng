import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { setImmediate } from "node:timers/promises";
import { createInflate } from "node:zlib";
import sharp from "sharp";
import { z } from "zod";
import type { ReviewScreenshot } from "@/storage/database/shared/dispatchAutomationSchema";
import { isPsdName, MAX_DISPATCH_REVISION_PSD_SIZE, MAX_DISPATCH_REVISION_ATTACHMENT_SIZE } from "@/lib/dispatchRevision";
import { getAliyunOSSDownloadUrl, getAliyunOSSUrl, uploadToAliyunOSS } from "@/lib/aliyunOSS";
import { MAX_DISPATCH_COMPARISON_BYTES } from "./dispatchPublishImages";
import { isImageValidationError, validateUploadedImageBuffer } from "./serverImageValidation";

export type ReviewFileKind = "effect" | "comparison" | "psd" | "annotation";
export class ReviewInputError extends Error {
  constructor(message: string, readonly status = 400) { super(message); }
}

export function isWorkerAuthorized(header: string | null, token = process.env.DISPATCH_WORKER_TOKEN) {
  if (!token || token.length < 32 || !header?.startsWith("Bearer ")) return false;
  const hash = (s: string) => createHash("sha256").update(s).digest();
  return timingSafeEqual(hash(header.slice(7)), hash(token));
}

// A paired Windows desktop keeps its randomly generated key in Credential Manager.
// The server stores only the verifier, independently revocable from the Mac.
export function isPairedWindowsWorker(header: string | null, verifier = process.env.DISPATCH_WINDOWS_TOKEN_SHA256) {
  if (!verifier || !/^[a-f0-9]{64}$/.test(verifier) || !header || !/^Bearer [a-f0-9]{64}$/.test(header)) return false;
  return timingSafeEqual(createHash('sha256').update(header.slice(7)).digest(), Buffer.from(verifier, 'hex'));
}

export function validReviewKey(jobId: string, kind: ReviewFileKind, key: string) {
  const prefix = `dispatch-review/${jobId}/${kind}-`;
  if (!z.uuid().safeParse(jobId).success || !key.startsWith(prefix)) return false;
  const [id, ext, ...rest] = key.slice(prefix.length).split(".");
  return !rest.length && z.uuid().safeParse(id).success &&
    (kind === "psd" ? ext === "psd" : ["png", "jpg", "webp"].includes(ext) || (kind === "annotation" && ["gif", "psd"].includes(ext)));
}

const incomplete = () => new ReviewInputError("PSD 文件不完整，请重新导出");

// Count PackBits runs without allocating a full-size composite or decoding its colors.
async function checkRleRows(bytes: Buffer, offset: number, rows: number, rowBytes: number) {
  let cursor = offset + 2 * rows;
  if (cursor > bytes.length) throw incomplete();
  let nextYield = cursor + 4 * 1024 * 1024;
  for (let row = 0; row < rows; row++) {
    const end = cursor + bytes.readUInt16BE(offset + 2 * row);
    if (end > bytes.length) throw incomplete();
    let decoded = 0;
    while (cursor < end) {
      const code = bytes[cursor++];
      if (code === 128) continue;
      cursor += code < 128 ? code + 1 : 1;
      decoded += code < 128 ? code + 1 : 257 - code;
    }
    if (cursor !== end || decoded !== rowBytes) throw incomplete();
    if (cursor >= nextYield) {
      await setImmediate();
      nextYield = cursor + 4 * 1024 * 1024;
    }
  }
}

async function checkZipComposite(data: Buffer, expected: number) {
  // Bound decompression work even for a tiny file claiming an enormous canvas.
  if (expected > 512 * 1024 * 1024) throw new ReviewInputError("PSD 合成图解压后超过 512 MB，请缩小画布后重新导出");
  const stream = createInflate({ chunkSize: 64 * 1024 });
  let decoded = 0;
  try {
    stream.end(data);
    for await (const chunk of stream) {
      decoded += chunk.length;
      if (decoded > expected) throw incomplete();
    }
  } catch {
    throw incomplete();
  }
  if (decoded !== expected) throw incomplete();
}

export async function readDispatchPsd(file: File) {
  if (!file.size || file.size > MAX_DISPATCH_REVISION_PSD_SIZE) throw new ReviewInputError("请选择 120MB 内的 PSD 文件");
  const bytes = Buffer.from(await file.arrayBuffer());
  if (bytes.length < 26 || bytes.toString("latin1", 0, 4) !== "8BPS" || bytes.readUInt16BE(4) !== 1)
    throw new ReviewInputError("PSD 文件格式无效");
  const channels = bytes.readUInt16BE(12), height = bytes.readUInt32BE(14), width = bytes.readUInt32BE(18);
  const depth = bytes.readUInt16BE(22);
  if (!channels || channels > 56 || !height || !width || height > 30000 || width > 30000 || ![1, 8, 16, 32].includes(depth))
    throw new ReviewInputError("PSD 文件头无效，请重新导出");
  // PSD v1 stores the color data, resources and layer/mask blocks with 32-bit lengths.
  let offset = 26, layerBytes = 0;
  for (let block = 0; block < 3; block++) {
    if (offset + 4 > bytes.length) throw incomplete();
    const size = bytes.readUInt32BE(offset);
    offset += 4 + size;
    if (offset > bytes.length) throw incomplete();
    if (block === 2) layerBytes = size;
  }
  // A layered file saved without a compatibility composite can end here.
  if (layerBytes && offset === bytes.length) return bytes;
  if (offset + 2 >= bytes.length) throw incomplete();
  const compression = bytes.readUInt16BE(offset);
  offset += 2;
  const rows = height * channels, rowBytes = Math.ceil(width * depth / 8);
  if (compression === 0 && offset + rowBytes * rows > bytes.length) throw incomplete();
  if (compression === 1) await checkRleRows(bytes, offset, rows, rowBytes);
  if (compression === 2 || compression === 3) await checkZipComposite(bytes.subarray(offset), rowBytes * rows);
  if (compression > 3) throw new ReviewInputError("PSD 合成图格式无效，请重新导出");
  return bytes;
}

async function storeReviewFile(jobId: string, kind: ReviewFileKind, bytes: Buffer, ext: string, mime: string) {
  const key = `dispatch-review/${jobId}/${kind}-${randomUUID()}.${ext}`;
  await uploadToAliyunOSS(bytes, key, mime, true);
  return key;
}

// Validate both halves of a human submission before writing either private object.
export async function uploadManualDraft(jobId: string, effect: FormDataEntryValue | null, psd: FormDataEntryValue | null) {
  if (!z.uuid().safeParse(jobId).success || (effect !== null && !(effect instanceof File)) || (psd !== null && !(psd instanceof File)))
    throw new ReviewInputError("附件无效");
  if (effect && effect.size > MAX_DISPATCH_COMPARISON_BYTES) throw new ReviewInputError("请选择 15 MB 内的效果图");
  const image = effect && Buffer.from(await effect.arrayBuffer());
  const info = image && await validateUploadedImageBuffer(image, { dispatchEffect: true, maxBytes: MAX_DISPATCH_COMPARISON_BYTES })
    .catch(error => {
      if (isImageValidationError(error)) throw new ReviewInputError(error.message);
      throw error;
    });
  if (info?.format === "gif") throw new ReviewInputError("图片支持 PNG、JPG 和 WebP");
  const source = psd && await readDispatchPsd(psd);
  const [effectKey, psdKey] = await Promise.all([
    image && info && storeReviewFile(jobId, "effect", image, info.extension, info.contentType),
    source && storeReviewFile(jobId, "psd", source, "psd", "application/octet-stream"),
  ]);
  return {effectKey, psdKey};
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
    const image = sharp(bytes, { limitInputPixels: 100_000_000 });
    const meta = await image.metadata().catch(() => null);
    const formats = kind === "annotation" ? ["jpeg", "png", "webp", "gif"] : ["jpeg", "png", "webp"];
    if (!meta?.width || !meta.height || !formats.includes(meta.format))
      throw new ReviewInputError(kind === "annotation" ? "附件支持 PNG、JPG、WebP、GIF 和 PSD" : "图片支持 PNG、JPG 和 WebP");
    if (kind === "effect" || kind === "comparison") {
      // Read the pixel stream once; only the original bytes are stored and used for flat approval.
      await image.resize(1, 1, { fit: "fill" }).raw().toBuffer().catch(() => {
        throw new ReviewInputError("图片文件无法读取，请重新上传");
      });
    }
    ext = meta.format === "jpeg" ? "jpg" : meta.format;
    mime = "image/" + meta.format;
  }
  return storeReviewFile(jobId, kind, bytes, ext, mime);
}

export async function signReviewScreenshot(jobId: string, image: ReviewScreenshot) {
  if (!validReviewKey(jobId, "annotation", image.key)) throw new ReviewInputError("修改截图与稿件不匹配");
  return { name: image.name, size: image.size, url: await (isPsdName(image.key) ? getAliyunOSSDownloadUrl(image.key, image.name, 1800) : getAliyunOSSUrl(image.key, 1800)) };
}
