import { isConfiguredAliyunOSSUrl } from "@/lib/aliyunOSS";

function isAliyunOssHostname(hostname: string) {
  return hostname.endsWith(".aliyuncs.com") && hostname.length > ".aliyuncs.com".length;
}

export function isAllowedDispatchAssetUrl(
  url: string,
  isLocalPreview: boolean,
  configuredAssetPredicate: (value: string) => boolean = isConfiguredAliyunOSSUrl,
) {
  if (configuredAssetPredicate(url)) return true;
  if (!isLocalPreview) return false;

  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" && isAliyunOssHostname(parsed.hostname);
  } catch {
    return false;
  }
}
