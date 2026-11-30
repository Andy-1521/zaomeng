import assert from "node:assert/strict";
import test from "node:test";
import { isAllowedDispatchAssetUrl } from "./dispatchAccess";

test("accepts configured OSS assets in production", () => {
  assert.equal(
    isAllowedDispatchAssetUrl(
      "https://oss-pai-ka782xl0c1sqwpwipw-cn-shanghai.oss-cn-shanghai.aliyuncs.com/plugin-capture/a.webp",
      false,
      (url) => url.includes("oss-pai-ka782xl0c1sqwpwipw-cn-shanghai"),
    ),
    true,
  );
});

test("accepts an Aliyun OSS material URL in local preview", () => {
  assert.equal(
    isAllowedDispatchAssetUrl("https://zaomengai-hk-20260527.oss-cn-hongkong.aliyuncs.com/plugin-capture/a.webp?Expires=1", true),
    true,
  );
});

test("rejects non-OSS assets in production and preview", () => {
  assert.equal(isAllowedDispatchAssetUrl("https://example.com/source.webp", false), false);
  assert.equal(isAllowedDispatchAssetUrl("https://example.com/source.webp", true), false);
});
