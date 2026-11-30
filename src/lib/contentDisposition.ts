function encodeFileName(value: string) {
  return encodeURIComponent(value).replace(/['()]/g, (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`);
}

export function buildAttachmentContentDisposition(fileName: string) {
  const fallback = fileName
    .replace(/[\r\n\t]/g, "_")
    .replace(/[^\x20-\x7E]/g, "_")
    .replace(/[\\"]/g, "_")
    .trim() || "image";

  return `attachment; filename="${fallback}"; filename*=UTF-8''${encodeFileName(fileName)}`;
}
