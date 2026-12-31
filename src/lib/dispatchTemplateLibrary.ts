export type TemplateFile = { key: string; name: string };
export type SavedTemplate = TemplateFile & {
  label: string; width: number; height: number; thumbnail: string;
};
export type TemplateLibrary = {
  version: number; items: SavedTemplate[]; defaultKey: string | null;
};
export type TemplateChange =
  | { action: 'save'; file: TemplateFile; label: string; makeDefault: boolean }
  | { action: 'replace'; key: string; file: TemplateFile }
  | { action: 'rename'; key: string; label: string }
  | { action: 'default'; key: string | null }
  | { action: 'remove'; key: string };

export function orderTemplateFile({key, name}: TemplateFile): TemplateFile {
  return {key, name};
}
