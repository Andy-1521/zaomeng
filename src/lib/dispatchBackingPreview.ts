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

// Pillow ImageOps.contain uses Python's nearest-even rounding for half pixels.
function roundPixel(value: number) {
  const lower = Math.floor(value);
  return value - lower === 0.5 && lower % 2 === 0 ? lower : Math.round(value);
}

async function readSheet(key: string, panel: number, panelHeight: number) {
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
  if (meta.format !== "jpeg" || meta.height < panelHeight || meta.height > 1200 || first < 1 || first > 1000) return null;
  // An original narrower than 1000 must fill the 1200px height of the contain box.
  if (first < 1000 && meta.height !== 1200) return null;
  const top = Math.floor((meta.height - panelHeight) / 2);
  const left = panels.map((_, i) => first + i * (panel + 16) + 16);
  const raw = await image.toColourspace("srgb").removeAlpha().raw().toBuffer();
  const white = (x: number, y: number, minimum = 245) => {
    const offset = (y * meta.width + x) * 3;
    return raw[offset] >= minimum && raw[offset+1] >= minimum && raw[offset+2] >= minimum;
  };
  for (const x of left) {
    for (let y = 0; y < meta.height; y++) {
      if (!white(x - 8, y)) return null;
      if (y >= top && y < top + panelHeight) continue;
      // Only padding in the same 8px JPEG block as an ink edge can pick up ringing.
      const nearInk = y >= Math.floor(top / 8) * 8 && y < Math.ceil((top + panelHeight) / 8) * 8;
      for (let col = x; col < x + panel; col++) if (!white(col, y, nearInk ? 215 : 245)) return null;
    }
  }
  // Verify that the same transparent areas reveal all three expected colors, allowing JPEG noise.
  let matches = 0;
  for (let y = top; y < top + panelHeight; y += 10) {
    for (let x = 0; x < panel; x += 10) {
      if (panels.every(({rgb}, i) => {
        const offset = (y * meta.width + left[i] + x) * 3;
        return rgb.every((value, c) => Math.abs(raw[offset + c] - value) <= 24);
      }) && ++matches >= 8) return {raw, left, top, width: meta.width, height: meta.height};
    }
  }
  return null;
}

export async function dispatchBackingPreview(sheet: Sheet | null, watermark: boolean) {
  const empty = () => new Response(null, {status: 204, headers});
  if (!sheet?.key || !validReviewKey(sheet.jobId, "comparison", sheet.key)) return empty();
  const key = sheet.key, width = Number(sheet.width), height = Number(sheet.height);
  if (![width, height].every(value => Number.isSafeInteger(value) && value > 0)) return empty();
  const wide = width / height > 1000 / 1200;
  const panel = wide ? 1000 : roundPixel(width / height * 1200);
  const panelHeight = wide ? roundPixel(height / width * 1000) : 1200;
  if (!panel || !panelHeight) return empty();
  let reading: ReturnType<typeof readSheet> | undefined;
  const form = new FormData();
  for (const [index, {name}] of panels.entries()) {
    const preview = await cachedPreviewImage(JSON.stringify(["dispatch-backing", key, panel, panelHeight, name, watermark]), async () => {
      const data = await (reading ??= readSheet(key, panel, panelHeight));
      if (!data) return Buffer.alloc(0);
      const crop = await sharp(data.raw, {raw: {width: data.width, height: data.height, channels: 3}})
        .extract({left: data.left[index], top: data.top, width: panel, height: panelHeight}).png().toBuffer();
      return renderMarketPreviewImage(crop, "image", watermark ? "dispatch" : false);
    });
    if (!preview.length) return empty();
    form.set(name, new Blob([new Uint8Array(preview)], {type: "image/webp"}), name + ".webp");
  }
  return new Response(form, {headers});
}
