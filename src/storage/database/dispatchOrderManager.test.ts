import assert from "node:assert/strict";
import { caseTemplates } from "@/lib/dispatchTemplates";
import test from "node:test";
import { normalizeDispatchOrderInput } from "./dispatchOrderManager";

test("normalizes a valid phone-case dispatch request", () => {
  const result = normalizeDispatchOrderInput({
    title: "海浪蓝鲸",
    sourceImageUrl: "https://oss.example/source.jpg",
    material: "菲林壳",
    hollow: true,
    hollowDetails: "摄像头周围留空",
    hollowAttachments: [{ name: "孔位.png", url: "https://oss.example/hole.png", size: 2048 }],
    note: "保留原图颜色",
    noteAttachments: [],
    deliveryHours: 9, allowMarketListing: true,
  });

  assert.deepEqual(result, {
    title: "海浪蓝鲸",
    sourceImageUrls: ["https://oss.example/source.jpg"],
    sourceImageUrl: "https://oss.example/source.jpg",
    material: "菲林壳",
    materialTemplate: { id: caseTemplates.find(item => item.material === "菲林壳")!.id },
    customMaterial: null,
    hollow: true,
    hollowDetails: "摄像头周围留空",
    hollowAttachments: [{ name: "孔位.png", url: "https://oss.example/hole.png", size: 2048 }],
    note: "保留原图颜色",
    noteAttachments: [],
    deliveryHours: 9, allowMarketListing: true,
  });
});

test("requires and trims a custom material only when custom is selected", () => {
  assert.throws(
    () => normalizeDispatchOrderInput({ title: "图案", sourceImageUrl: "https://oss.example/a.jpg", material: "自定义", customMaterial: " " }),
    /请填写自定义材质/,
  );

  const result = normalizeDispatchOrderInput({
    title: "图案",
    sourceImageUrl: "https://oss.example/a.jpg",
    material: "自定义",
    customMaterial: "  磨砂壳  ",
    allowMarketListing: true, deliveryHours: 24,
  });
  assert.equal(result.customMaterial, "磨砂壳");
});

test("rejects unsupported material, delivery time, and hollow details without hollowing", () => {
  const base = { title: "图案", sourceImageUrl: "https://oss.example/a.jpg", material: "菲林壳" };
  assert.throws(() => normalizeDispatchOrderInput({ ...base, material: "陶瓷壳" }), /材质选项无效/);
  assert.throws(() => normalizeDispatchOrderInput({ ...base, deliveryHours: 6 }), /交付时效无效/);
  assert.throws(() => normalizeDispatchOrderInput({ ...base, hollow: false, hollowDetails: "摄像头" }), /未选择镂空/);
});

test("preserves the order of all source images and derives the cover from the first", () => {
  const urls = ["https://oss.example/one.jpg", "https://oss.example/two.jpg"];
  const result = normalizeDispatchOrderInput({ title: "图案", material: "透明 PC 硬壳", sourceImageUrls: urls, allowMarketListing: true, deliveryHours: 24 });
  assert.deepEqual(result.sourceImageUrls, urls);
  assert.equal(result.sourceImageUrl, urls[0]);
});

test("requires a valid bounded list when a multi-image field is provided", () => {
  const base = { title: "图案", material: "透明 PC 硬壳", sourceImageUrl: "https://oss.example/one.jpg", allowMarketListing: true, deliveryHours: 24 };
  assert.throws(() => normalizeDispatchOrderInput({ ...base, sourceImageUrls: [] }), /主图/);
  assert.throws(() => normalizeDispatchOrderInput({ ...base, sourceImageUrls: "image" }), /主图/);
  assert.throws(() => normalizeDispatchOrderInput({ ...base, sourceImageUrls: Array(7).fill(base.sourceImageUrl) }), /主图/);
  assert.throws(() => normalizeDispatchOrderInput({ ...base, sourceImageUrls: [base.sourceImageUrl, "bad"] }), /图片地址/);
});
