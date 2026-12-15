import sharp from "sharp";
import { getAliyunOSSUrl } from "./aliyunOSS";
import { ReviewInputError, validReviewKey } from "./dispatchReviewFiles";
import { cachedPreviewImage, renderMarketPreviewImage } from "./marketPreviewImage";
import { readLimitedResponseBuffer } from "./safeRemoteImage";

const headers = { "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" };
const panels = [
  { name: "pink", rgb: [237, 0, 125] },
  { name: "green", rgb: [0, 190, 136] },
  { name: "blue", rgb: [36, 67, 223] },
];
type Sheet = { jobId: string; key: string | null; width: number; height: number };

async function readSheet(key: string, panel: number) {
  // artwork.compare(): original, then three same-size panels with 16px white gutters.
  // Do not serve the source sheet, unknown layouts, or combined revision proofs.
  const response = await fetch(await getAliyunOSSUrl(key, 90), {
    redirect: "error", cache: "no-store", signal: AbortSignal.timeout(20_000),
  });
  if (!response.ok) throw new ReviewInputError("对比图暂时无法读取", 502);
  const bytes = await readLimitedResponseBuffer(response, 15 * 1024 * 1024);
  const image = sharp(bytes, {limitInputPixels: 16_000_000});
  const meta = await image.metadata();
  const first = meta.width - 3 * (panel + 16);
  if (meta.format !== "jpeg" || meta.height !== 1200 || first < 1 || first > 1000) return null;
  const left = panels.map((_, i) => first + i * (panel + 16) + 16);
  const raw = await image.toColourspace("srgb").removeAlpha().raw().toBuffer();
  for (const x of left) {
    for (let y = 0; y < meta.height; y++) {
      const offset = (y * meta.width + x - 8) * 3;
      if (raw[offset] < 245 || raw[offset+1] < 245 || raw[offset+2] < 245) return null;
    }
  }
  // Verify that the same transparent areas reveal all three expected colors, allowing JPEG noise.
  let matches = 0;
  for (let y = 0; y < meta.height; y += 10) {
    for (let x = 0; x < panel; x += 10) {
      if (panels.every(({rgb}, i) => {
        const offset = (y * meta.width + left[i] + x) * 3;
        return rgb.every((value, c) => Math.abs(raw[offset + c] - value) <= 24);
      }) && ++matches >= 8) return {raw, left, width: meta.width, height: meta.height};
    }
  }
  return null;
}

export async function dispatchBackingPreview(sheet: Sheet | null, watermark: boolean) {
  const empty = () => new Response(null, {status: 204, headers});
  if (!sheet?.key || !validReviewKey(sheet.jobId, "comparison", sheet.key)) return empty();
  const {key, width, height} = sheet;
  const panel = Math.round(1200 * width / height);
  if (!Number.isSafeInteger(panel) || panel < 1 || panel > 1000) return empty();
  let reading: ReturnType<typeof readSheet> | undefined;
  const form = new FormData();
  for (const [index, {name}] of panels.entries()) {
    const preview = await cachedPreviewImage(JSON.stringify(["dispatch-backing", key, panel, name, watermark]), async () => {
      const data = await (reading ??= readSheet(key, panel));
      if (!data) return Buffer.alloc(0);
      const crop = await sharp(data.raw, {raw: {width: data.width, height: data.height, channels: 3}})
        .extract({left: data.left[index], top: 0, width: panel, height: data.height}).png().toBuffer();
      return renderMarketPreviewImage(crop, "image", watermark ? "dispatch" : false);
    });
    if (!preview.length) return empty();
    form.set(name, new Blob([new Uint8Array(preview)], {type: "image/webp"}), name + ".webp");
  }
  return new Response(form, {headers});
}
