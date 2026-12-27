import { getCompositeImageData, getLayerImageData, readPsd, type Layer } from "market-ag-psd";
import { getAliyunOSSUrl } from "./aliyunOSS";
import { MAX_PSD_PARSE_BYTES, renderPsdPixels } from "./marketPsd";
import { ReviewInputError } from "./dispatchReviewFiles";
import { assertSafeRemoteImageUrl, readLimitedResponseBuffer } from "./safeRemoteImage";
import { renderMarketPreviewImage } from "./marketPreviewImage";
import { z } from "zod";

export type ReviewLayer = {
  id: number; name: string; parentId: number | null; isGroup: boolean; left: number; top: number; width: number; height: number; visible: boolean; canPreview: boolean;
  hidden?: boolean; opacity?: number;
};

// Decode one image at a time so a many-layer PSD never requires a full-document bitmap per layer in memory.
export function openReviewPsd(bytes: Buffer) {
  const psd = readPsd(bytes, { useRawData: true, skipThumbnail: true, skipLinkedFilesData: true, imageResourcesWhitelist: [] });
  const nodes: Layer[] = [];
  const layers: ReviewLayer[] = [];
  const leaves: ReviewLayer[] = [];
  let groupId = 0;
  function visit(children: Layer[], parentId: number | null, parentVisible: boolean) {
    // ag-psd stores siblings bottom first. Photoshop's Layers panel lists the top layer first.
    for (const node of [...children].reverse()) {
      const visible = parentVisible && !node.hidden;
      const isGroup = Array.isArray(node.children);
      const id = isGroup ? --groupId : nodes.push(node);
      const left = node.left ?? 0;
      const top = node.top ?? 0;
      const width = Math.max(0, (node.right ?? left) - left);
      const height = Math.max(0, (node.bottom ?? top) - top);
      const layer = { id, name: node.name ?? "", parentId, isGroup, left, top, width, height, visible,
        hidden: !!node.hidden, opacity: node.opacity ?? 1,
        canPreview: !isGroup && width > 0 && height > 0 && !!node.rawData?.channels.some(channel => channel.id >= -1 && channel.data?.length) };
      layers.push(layer);
      if (node.children) visit(node.children, id, visible);
      else leaves.push(layer);
    }
  }
  visit(psd.children ?? [], null, true);
  return {
    info: { layers, width: psd.width, height: psd.height },
    async image(id: number, original = false) {
      const selected = id === 0 ? psd : leaves[id - 1];
      if (!selected || (id !== 0 && !leaves[id - 1].canPreview)) throw new ReviewInputError("此图层没有独立像素预览", 404);
      const sampleBytes = Math.max(1, (psd.bitsPerChannel ?? 8) / 8);
      if (selected.width * selected.height * 5 * sampleBytes > 192 * 1024 * 1024)
        throw new ReviewInputError("该图层像素尺寸过大，请下载 PSD 查看", 422);
      const pixels = id === 0 ? getCompositeImageData(psd) : getLayerImageData(nodes[id - 1]);
      if (!pixels) throw new ReviewInputError("此图层没有独立像素预览", 404);
      return renderPsdPixels(pixels.data, pixels.width, pixels.height, original ? null : 960);
    },
  };
}

// Paired reviews alternate layer requests between two files. Keep the same total byte budget.
type CachedPsd = { key: string; bytes: number; doc: ReturnType<typeof openReviewPsd> };
let cached: CachedPsd | undefined;
let reference: CachedPsd | undefined;
let queue: Promise<void> = Promise.resolve();
let pending = 0;

type PsdSource = string | { url: string };
export async function readReviewPsd(source: PsdSource, layer: number | null | "original", paired = false) {
  const key = typeof source === "string" ? "oss:" + source : "url:" + source.url;
  if (pending >= 48) throw new ReviewInputError("正在生成其他图层，请稍后重试", 503);
  pending++;
  const work = queue.then(async () => {
    if (!paired) reference = undefined;
    if (reference?.key === key) [cached,reference] = [reference,cached];
    if (cached?.key !== key) {
      reference = paired ? cached : undefined;
      cached = undefined;
      const url = typeof source === "string" ? await getAliyunOSSUrl(source, 120) : source.url;
      if (typeof source !== "string") await assertSafeRemoteImageUrl(url);
      const response = await fetch(url, {
        redirect: "error", cache: "no-store", signal: AbortSignal.timeout(60_000),
      });
      if (!response.ok || Number(response.headers.get("content-length")) > MAX_PSD_PARSE_BYTES)
        throw new ReviewInputError("PSD 文件暂时无法读取，请重新打开预览", 502);
      const bytes = await readLimitedResponseBuffer(response, MAX_PSD_PARSE_BYTES);
      if (reference && reference.bytes + bytes.length > MAX_PSD_PARSE_BYTES) reference = undefined;
      cached = { key, bytes: bytes.length, doc: openReviewPsd(bytes) };
    }
    if (layer === null) return cached.doc.info;
    return layer === "original" ? cached.doc.image(0, true) : cached.doc.image(layer);
  });
  queue = work.then(() => {}, () => {});
  try { return await work; } finally { pending--; }
}

const layerIndex = z.string().regex(/^\d+$/).transform(Number).pipe(z.number().int().nonnegative()).nullable();

export async function respondWithPsdPreview(key: PsdSource, params: URLSearchParams, audience: boolean | "market" | "review" = false) {
  const data = await readReviewPsd(key, layerIndex.parse(params.get("layer")), audience === 'review');
  const headers = { "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" };
  if (!Buffer.isBuffer(data)) return Response.json(data, { headers });
  const bytes = audience === true || audience === 'market' ? await renderMarketPreviewImage(data, "layer", audience === "market" ? "market" : "dispatch") : data;
  return new Response(new Uint8Array(bytes), { headers: { ...headers, "Content-Type": "image/webp" } });
}
