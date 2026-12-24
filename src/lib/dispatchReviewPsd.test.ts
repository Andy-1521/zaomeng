import assert from "node:assert/strict";
import test from "node:test";
import { writePsdBuffer } from "market-ag-psd";
import sharp from "sharp";
import { openReviewPsd } from "./dispatchReviewPsd";
import { dispatchOrderFields } from './dispatchReviewer';
import { orderFormats, reviewTemplate, standardMaterialTemplate } from './dispatchTemplates';

test('the order summary resolves stale labels from the active PSD without rewriting old case materials', () => {
  const materialTemplate = {key:'dispatch-templates/users/fixture/updated.psd',name:'分区'.repeat(40)+'.psd'};
  for (const [material,customMaterial] of [['通用',null],['全屏图',null],['自定义','旧稿.psd'],['自定义',materialTemplate.name.slice(0,60)]] as const) {
    const order = {material,customMaterial,materialTemplate};
    const current = dispatchOrderFields(order);
    assert.equal(current.material,'自定义');
    assert.equal(current.customMaterial,materialTemplate.name);
    assert.equal(order.customMaterial,customMaterial);
  }
  for (const [material,customMaterial] of [['透明 PC 硬壳',null],['自定义','磨砂壳']] as const) {
    const order = {material,customMaterial,materialTemplate};
    assert.deepEqual(dispatchOrderFields(order),{...order,hasSourceFile:false});
  }
});

test('review uses the order format PSD, respects replacements and omits image-only or template-free orders', () => {
  for (const material of orderFormats) {
    const preset=standardMaterialTemplate(material)!;
    assert.deepEqual(reviewTemplate(material,{id:preset.id}),{kind:'preset',key:'dispatch-templates/catalog/'+preset.object});
    const custom={name:'我的模板.psd',key:'dispatch-templates/users/fixture/custom.psd'};
    assert.deepEqual(reviewTemplate(material,custom),{kind:'custom',key:custom.key});
    for (const template of [{imageOnly:true},{none:true},{id:'unknown'}] as const) assert.equal(reviewTemplate(material,template),null);
  }
});

test("review can inspect every PSD layer including hidden groups beyond the market listing limit", async () => {
  const pixel = { width: 1, height: 1, data: Uint8ClampedArray.of(240, 15, 8, 255) };
  const bytes = writePsdBuffer({ width: 1, height: 1, imageData: pixel, children: [
    ...Array.from({ length: 97 }, (_, i) => ({ name: "图案" + i, imageData: pixel })),
    { name: "参考", hidden: true, opacity:0.5, children: [{ name: "定位", imageData: pixel }] },
    { name: "空白" },
  ] });
  const view = openReviewPsd(bytes);
  assert.equal(view.info.layers.length, 100);
  const [empty, group, hidden] = view.info.layers;
  assert.equal(empty.name, "空白");
  assert.equal(empty.canPreview, false);
  assert.equal(group.name, "参考");
  assert.equal(group.isGroup, true);
  assert.equal(group.hidden,true);
  assert.ok(Math.abs((group.opacity ?? 1)-0.5)<0.01);
  assert.equal(hidden.hidden,false);
  assert.equal(hidden.opacity,1);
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
