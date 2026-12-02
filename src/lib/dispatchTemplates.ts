import catalog from "./dispatchTemplateCatalog.json";

export const caseTemplates = catalog.map(template => {
  const extension = template.file.slice(template.file.lastIndexOf("."));
  const multiple = catalog.some(other => other.material === template.material && other.id !== template.id);
  const suffix = multiple && template.variant !== "机型待核对" ? "-" + template.variant : "";
  return { ...template, filename: template.material + "模板" + suffix + extension };
});
export const dispatchMaterials = [...new Set(catalog.map(item => item.material)), "自定义"];
export type MaterialTemplate = { id: string } | { key: string; name: string };
export const maxTemplateBytes = 120 * 1024 * 1024;

export function normalizeMaterialTemplate(material: string, input: unknown, userId?: string): MaterialTemplate | null {
  if (input == null) {
    const match = catalog.find(entry => entry.material === material);
    return match ? { id: match.id } : null;
  }
  if (typeof input === "object") {
    if ("id" in input && catalog.some(entry => entry.material === material && entry.id === input.id)) {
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
