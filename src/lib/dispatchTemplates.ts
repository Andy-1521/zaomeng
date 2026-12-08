import catalog from "./dispatchTemplateCatalog.json";

export const caseTemplates = catalog.map(template => {
  const extension = template.file.slice(template.file.lastIndexOf("."));
  const suffix = template.archived ? "-" + template.variant : "";
  return { ...template, filename: template.displayName ?? (template.material + "模板" + suffix + extension) };
});
const standardTemplates = new Map(caseTemplates.filter(item => !item.archived).map(item => [item.material, item]));
export const dispatchMaterials = [...standardTemplates.keys()];

export function standardMaterialTemplate(material: string) {
  return standardTemplates.get(material);
}
export type MaterialTemplate = { id: string } | { key: string; name: string } | { none: true };
export function orderTemplatePreset(material: string, selection?: MaterialTemplate | null) {
  if (selection) {
    if ("id" in selection) return caseTemplates.find(item => item.material === material && item.id === selection.id);
    return undefined;
  }
  // These materials had no default before new orders started saving a catalog ID.
  if (material === "自定义" || material === "透明壳") return undefined;
  return standardMaterialTemplate(material);
}
export const maxTemplateBytes = 120 * 1024 * 1024;

export function normalizeMaterialTemplate(material: string, input: unknown, userId?: string): MaterialTemplate | null {
  if (input == null) {
    const match = standardMaterialTemplate(material);
    return match ? { id: match.id } : null;
  }
  if (typeof input === "object") {
    if ("none" in input) {
      if (input.none === true && Object.keys(input).length === 1) return { none: true };
      throw new Error("无效的模板选择");
    }
    if ("id" in input && standardMaterialTemplate(material)?.id === input.id && typeof input.id === "string") {
      return { id: String(input.id) };
    }
    if ("key" in input && typeof input.key === "string" && userId && input.key.startsWith(`dispatch-templates/users/${userId}/`)
      && /^[a-f0-9-]{36}\.psd$/.test(input.key.slice(`dispatch-templates/users/${userId}/`.length))
      && "name" in input && typeof input.name === "string" && /^.{1,150}\.psd$/i.test(input.name)) {
      return { key: input.key, name: input.name };
    }
  }
  throw new Error("请选择对应材质的模板或重新上传 PSD");
}
