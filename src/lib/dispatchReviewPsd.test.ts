import assert from "node:assert/strict";
import test from "node:test";
import { writePsdBuffer } from "market-ag-psd";
import sharp from "sharp";
import { openReviewPsd } from "./dispatchReviewPsd";

test("review can inspect every PSD layer including hidden groups beyond the market listing limit", async () => {
  const pixel = { width: 1, height: 1, data: Uint8ClampedArray.of(240, 15, 8, 255) };
  const bytes = writePsdBuffer({ width: 1, height: 1, imageData: pixel, children: [
    ...Array.from({ length: 97 }, (_, i) => ({ name: "图案" + i, imageData: pixel })),
    { name: "参考", hidden: true, children: [{ name: "定位", imageData: pixel }] },
    { name: "空白" },
  ] });
  const view = openReviewPsd(bytes);
  assert.equal(view.info.layers.length, 100);
  const [empty, group, hidden] = view.info.layers;
  assert.equal(empty.name, "空白");
  assert.equal(empty.canPreview, false);
  assert.equal(group.name, "参考");
  assert.equal(group.isGroup, true);
  assert.equal(hidden.parentId, group.id);
  assert.equal(group.parentId, null);
  assert.equal(hidden.visible, false);
  assert.equal(hidden.canPreview, true);
  await assert.rejects(view.image(empty.id), /没有独立像素/);
  for (const id of [0, hidden.id, 99]) {
    const rgba = await sharp(await view.image(id)).raw().toBuffer();
    assert.ok(rgba[0] > 220 && rgba[1] < 30 && rgba[2] < 28);
  }
});
