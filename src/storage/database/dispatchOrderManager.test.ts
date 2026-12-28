import assert from "node:assert/strict";
import { caseTemplates, isImageOnly, orderTemplatePreset, standardMaterialTemplate, templateUploadError } from "@/lib/dispatchTemplates";
import test from "node:test";
import { normalizeDispatchOrderInput } from "./dispatchOrderManager";

test('客户 PSD 模板最多 60 MB，含上限', () => {
  const file = {name:'印刷模板.PSD', size:60 * 1024 * 1024};
  assert.equal(templateUploadError(file), '');
  assert.equal(templateUploadError({...file, size:file.size + 1}), 'PSD 模板不能超过 60 MB');
  assert.ok(templateUploadError({...file, size:0}));
  assert.ok(templateUploadError({...file, name:'印刷模板.png'}));
  assert.ok(templateUploadError(null));
});

test('不交 PSD 必须明确选择，不从无模板、空值或备注推断', () => {
  const base = {title:'成稿测试', sourceImageUrl:'https://oss.example/main.jpg', deliveryHours:24, allowMarketListing:false, note:'只要成稿'};
  for (const material of ['通用','全屏图']) {
    const normalize = (materialTemplate?: unknown) => normalizeDispatchOrderInput({...base,material,materialTemplate}).materialTemplate;
    const selected = normalize({imageOnly:true});
    assert.equal(isImageOnly(selected),true);
    assert.equal(orderTemplatePreset(material,selected),undefined);
    assert.equal(isImageOnly(normalize({none:true})),false);
    assert.equal(isImageOnly(normalize()),false);
    for (const input of [{imageOnly:false},{imageOnly:'true'},{imageOnly:true,none:true},{imageOnly:true,id:standardMaterialTemplate(material)!.id}]) {
      assert.throws(() => normalize(input), /格式/);
    }
  }
});

test('两种模板匹配原分层 PSD，镂空不需要附加文字', () => {
  for (const [material, source] of [['通用','自定义'], ['全屏图','菲林壳']]) {
    const base = {title:'测试印花', sourceImageUrl:'https://oss.example/main.jpg', material, hollow:true, deliveryHours:24, allowMarketListing:true};
    const result = normalizeDispatchOrderInput(base);
    assert.equal(result.hollow, true);
    assert.equal(result.hollowDetails, null);
    assert.deepEqual(result.hollowAttachments, []);
    const preset = orderTemplatePreset(material, result.materialTemplate)!;
    assert.equal(preset.object, standardMaterialTemplate(source)!.object);
    assert.equal(caseTemplates.filter(item => item.id === preset.id).length, 1);
    assert.throws(() => normalizeDispatchOrderInput({...base,materialTemplate:{id:standardMaterialTemplate(source)!.id}}), /模板/);
    const upload = {key:'dispatch-templates/users/buyer/01234567-89ab-cdef-0123-456789abcdef.psd',name:'我的模板.psd'};
    assert.deepEqual(normalizeDispatchOrderInput({...base, materialTemplate:upload}, 'buyer').materialTemplate, upload);
    assert.equal(orderTemplatePreset(material, upload), undefined);
    assert.throws(() => normalizeDispatchOrderInput({...base,materialTemplate:upload},'other'), /模板/);
  }
});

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
