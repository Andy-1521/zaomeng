import catalog from "./dispatchTemplateCatalog.json";

import editions from "./dispatchTemplateEditions.json";

const originalTemplates = catalog.map(template => {
  const extension = template.file.slice(template.file.lastIndexOf("."));
  const suffix = template.archived ? "-" + template.variant : "";
  return { ...template, filename: template.displayName ?? (template.material + "模板" + suffix + extension) };
});
const preparedTemplates = originalTemplates.map(original => {
  const source = original.object.slice(0, 16);
  const edition = editions[source as keyof typeof editions];
  const guide = { url: "/assets/case-templates/guides/" + source + ".png", label: edition.guide, width: edition.width, height: edition.height };
  return { ...original, id: original.id + "-v2", guide, object: edition.object,
    filename: original.filename.replace(/\.[^.]+$/, ".psd") };
});
// Keep existing order IDs intact. New orders reuse the prepared PSD objects and guides.
export const orderFormats = ["通用", "全屏图"] as const;
export const formatLabel = (value: string) => value === '全屏图' ? '全屏图（菲林壳）' : value === '通用' ? '非全屏图' : value;
const formatTemplates = orderFormats.map(material => {
  const source = material === "通用" ? "自定义" : "菲林壳";
  const preset = preparedTemplates.find(item => !item.archived && item.material === source)!;
  return { ...preset, material, id: `format-${preset.id}`, filename: `${material}模板.psd` };
});
preparedTemplates.push(...formatTemplates);
export const caseTemplates = [...preparedTemplates, ...originalTemplates.map(item => ({ ...item, guide: null }))];
const standardTemplates = new Map(preparedTemplates.filter(item => !item.archived).map(item => [item.material, item]));
export const dispatchMaterials = [...standardTemplates.keys()];

export function standardMaterialTemplate(material: string) {
  return standardTemplates.get(material);
}
// `none` is a legacy order without a template, not a waiver of PSD delivery.
export type MaterialTemplate = { id: string } | { key: string; name: string } | { none: true } | { imageOnly: true };
type OrderMaterial = { material: string; customMaterial: string | null; materialTemplate?: MaterialTemplate | null };

// Format orders use these two columns for the PSD choice. Older orders used
// them for the actual case material, which a template change must not erase.
export function activeMaterialFields(order: OrderMaterial, selection = order.materialTemplate) {
  const {material, customMaterial, materialTemplate} = order;
  const fileLabel = material === '自定义' && (!customMaterial || /\.psd$/i.test(customMaterial) ||
    (materialTemplate && 'key' in materialTemplate && customMaterial === materialTemplate.name.slice(0,60)));
  if (selection && 'key' in selection && (fileLabel || orderFormats.some(value => value === material))) {
    return {material:'自定义', customMaterial:selection.name};
  }
  return {material, customMaterial};
}

export function isImageOnly(selection?: MaterialTemplate | null): selection is { imageOnly: true } {
  return !!selection && 'imageOnly' in selection && selection.imageOnly === true;
}
export function requiresInitialPsdPair(selection?: MaterialTemplate | null) {
  return !!selection && ('id' in selection || 'key' in selection);
}
export function orderTemplatePreset(material: string, selection?: MaterialTemplate | null) {
  if (selection) {
    if ("id" in selection) return caseTemplates.find(item => item.material === material && item.id === selection.id);
    return undefined;
  }
  // These materials had no default before new orders started saving a catalog ID.
  if (material === "自定义" || material === "透明壳") return undefined;
  return caseTemplates.find(item => !item.guide && !item.archived && item.material === material);
}
export function reviewTemplate(material: string, template: MaterialTemplate | null) {
  if (template && 'key' in template) return { kind: 'custom', key: template.key } as const;
  const preset = orderTemplatePreset(material, template);
  if (preset?.object.endsWith('.psd')) return { kind: 'preset', key: 'dispatch-templates/catalog/' + preset.object } as const;
  return null;
}
const maxTemplateMB = 60;
export const maxTemplateBytes = maxTemplateMB * 1024 * 1024;
export const templateSizeLimit = `${maxTemplateMB} MB`;

export function templateUploadError(file: Pick<File, 'name' | 'size'> | null) {
  if (!file || !/^.{1,150}\.psd$/i.test(file.name) || !file.size) return '请选择有效的 PSD 模板文件';
  return file.size > maxTemplateBytes ? `PSD 模板不能超过 ${templateSizeLimit}` : '';
}

export function normalizeMaterialTemplate(material: string, input: unknown, userId?: string): MaterialTemplate | null {
  if (input == null) {
    const match = standardMaterialTemplate(material);
    return match ? { id: match.id } : null;
  }
  if (typeof input === "object") {
    if ("imageOnly" in input) {
      if (input.imageOnly === true && Object.keys(input).length === 1 && orderFormats.some(format => format === material)) return { imageOnly: true };
      throw new Error("请重新选择交付格式");
    }
    if ("none" in input) {
      if (input.none === true && Object.keys(input).length === 1) return { none: true };
      throw new Error("无效的模板选择");
    }
    if ("id" in input && caseTemplates.some(t => t.id === input.id && t.material === material && !t.archived) && typeof input.id === "string") {
      return { id: String(input.id) };
    }
    if ("key" in input && typeof input.key === "string" && userId && input.key.startsWith(`dispatch-templates/users/${userId}/`)
      && /^[a-f0-9-]{36}\.psd$/.test(input.key.slice(`dispatch-templates/users/${userId}/`.length))
      && "name" in input && typeof input.name === "string" && /^.{1,150}\.psd$/i.test(input.name)) {
      return { key: input.key, name: input.name };
    }
  }
  throw new Error("请选择对应的模板或重新上传 PSD");
}
