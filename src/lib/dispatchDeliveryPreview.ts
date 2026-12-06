import { NextResponse } from "next/server";
import { getAliyunOSSDownloadUrl, getAliyunOSSProcessedUrl, getAliyunOSSUrl } from "./aliyunOSS";
import { cachedPreviewImage, renderMarketPreviewImage } from "./marketPreviewImage";
import { readLimitedResponseBuffer } from "./safeRemoteImage";
import { ReviewInputError } from "./dispatchReviewFiles";

export function deliveryImageUrl(id: string, version: number, image: string | null) {
  if (!image) return null;
  const prefix = "/api/dispatch/orders/" + encodeURIComponent(id);
  const approved = prefix + "/approved-effect?version=";
  if (image.startsWith(approved) && /^\d+$/.test(image.slice(approved.length))) return image;
  return prefix + "/delivery-image?version=" + version;
}

export function deliveryPreviewFields<
  T extends { id: string; comparisonImageUrl: string | null },
  H extends { revisionCount: number; deliveryVersions: { version?: number; comparisonImageUrl: string | null; deliveredAt: string | null }[] },
>(order: T, history: H | undefined) {
  const seen = new Map<string, string>();
  const deliveryVersions = history?.deliveryVersions.map((row, index) => {
    const version = row.version ?? index;
    const image = row.comparisonImageUrl;
    const url = image && (seen.get(image) || deliveryImageUrl(order.id, version, image));
    if (image && url) seen.set(image, url);
    return { ...row, comparisonImageUrl: url };
  });
  const image = order.comparisonImageUrl;
  return { ...history, deliveryVersions, comparisonImageUrl: image && (seen.get(image) || deliveryImageUrl(order.id, history?.revisionCount ?? 0, image)) };
}

const headers = { "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" };
export async function respondWithDispatchEffect(key: string, canReadOriginal: boolean, download: boolean, version: number, preview = false) {
  if (!canReadOriginal && download) throw new ReviewInputError("确认收货后即可下载效果图", 403);
  if (canReadOriginal) {
    const filename = "交付效果图-v" + (version + 1) + "." + key.split(".").at(-1);
    if (preview && !download) return NextResponse.redirect(await getAliyunOSSProcessedUrl(key,
      "image/resize,m_lfit,w_960,h_960/quality,q_80/format,webp", 600), { headers });
    const target = download ? await getAliyunOSSDownloadUrl(key, filename, 600) : await getAliyunOSSUrl(key, 600);
    return NextResponse.redirect(target, { headers });
  }
  const bytes = await cachedPreviewImage(JSON.stringify(["dispatch-delivery", key]), async () => {
    const response = await fetch(await getAliyunOSSUrl(key, 90), {
      redirect: "error", cache: "no-store", signal: AbortSignal.timeout(20_000),
    });
    if (!response.ok) throw new ReviewInputError("交付预览暂时无法读取", 502);
    return renderMarketPreviewImage(await readLimitedResponseBuffer(response, 24 * 1024 * 1024), "image", "dispatch");
  });
  return dispatchPreviewResponse(bytes);
}

export function dispatchPreviewResponse(bytes: Buffer) {
  return new Response(new Uint8Array(bytes), { headers: { ...headers, "Content-Type": "image/webp" } });
}
