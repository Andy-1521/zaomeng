import assert from "node:assert/strict";
import test from "node:test";
import { isValidDispatchDeliverySubmission } from "./dispatchDelivery";

const isConfiguredUrl = (url: string) => url.startsWith("https://bucket.oss-region.aliyuncs.com/");

test("accepts a configured comparison image and a PSD key owned by the designer", () => {
  assert.equal(isValidDispatchDeliverySubmission(
    "designer-1",
    "https://bucket.oss-region.aliyuncs.com/dispatch-comparisons/result.webp",
    "dispatch-source/designer-1/result.psd",
    isConfiguredUrl,
  ), true);
});

test("rejects another designer's PSD key, traversal, and non-OSS comparison URLs", () => {
  assert.equal(isValidDispatchDeliverySubmission("designer-1", "https://bucket.oss-region.aliyuncs.com/result.webp", "dispatch-source/designer-2/result.psd", isConfiguredUrl), false);
  assert.equal(isValidDispatchDeliverySubmission("designer-1", "https://bucket.oss-region.aliyuncs.com/result.webp", "dispatch-source/designer-1/../designer-2/result.psd", isConfiguredUrl), false);
  assert.equal(isValidDispatchDeliverySubmission("designer-1", "https://example.com/result.webp", "dispatch-source/designer-1/result.psd", isConfiguredUrl), false);
});

test("allows either file alone and requires at least one valid delivery file", () => {
  const image = "https://bucket.oss-region.aliyuncs.com/result.webp";
  const psd = "dispatch-source/designer-1/result.psd";
  const valid = (url: string, key: string) => isValidDispatchDeliverySubmission("designer-1", url, key, isConfiguredUrl);
  assert.equal(valid(image, ""), true);
  assert.equal(valid("", psd), true);
  assert.equal(valid("", ""), false);
  assert.equal(valid("", "dispatch-source/designer-2/result.psd"), false);
  assert.equal(valid("https://example.com/result.webp", ""), false);
});
