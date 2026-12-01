import { isConfiguredAliyunOSSUrl } from "@/lib/aliyunOSS";

export function isValidDispatchDeliverySubmission(
  actorId: string,
  comparisonImageUrl: string,
  sourceFileKey: string,
  isConfiguredUrl: (url: string) => boolean = isConfiguredAliyunOSSUrl,
) {
  const sourcePrefix = `dispatch-source/${actorId}/`;
  if (!actorId || actorId.includes("/") || (!comparisonImageUrl && !sourceFileKey)) return false;
  if (comparisonImageUrl && !isConfiguredUrl(comparisonImageUrl)) return false;
  if (!sourceFileKey) return true;
  if (!sourceFileKey.startsWith(sourcePrefix) || sourceFileKey.length > 500) return false;
  const filePath = sourceFileKey.slice(sourcePrefix.length);
  return Boolean(filePath)
    && !filePath.includes("\\")
    && filePath.split("/").every((segment) => segment !== "" && segment !== "." && segment !== "..");
}
