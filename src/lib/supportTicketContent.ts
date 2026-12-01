import { MAX_DISPATCH_REVISION_ATTACHMENT_SIZE, type DispatchRevisionAttachment } from "./dispatchRevision";

export const MAX_SUPPORT_ATTACHMENTS = 6;
export const MAX_SUPPORT_ATTACHMENT_BYTES = MAX_DISPATCH_REVISION_ATTACHMENT_SIZE;

type ReadableTicket = {
  description: string;
  attachments?: { name: string; url: string; size?: number }[] | null;
};

function readAttachmentUrl(value: string) {
  if (/^\/(?![/\\])[^\\\s]*$/.test(value)) return value;
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:" ? url.href : null;
  } catch {
    return null;
  }
}

export function readSupportTicketContent(ticket: ReadableTicket, allowLegacyUrl: (url: string) => boolean = () => true) {
  const files = new Map<string, DispatchRevisionAttachment>();
  for (const file of ticket.attachments || []) {
    const url = readAttachmentUrl(file.url);
    if (url) files.set(url, { name: file.name, url, size: file.size || 0 });
  }

  let description = ticket.description;
  // 老入口把附件写入描述末尾，数据库中的换行也可能已被合并为空格。
  const suffix = /\s+附件：\s+(?=1\. )/.exec(description);
  if (suffix) {
    const entries = description.slice(suffix.index + suffix[0].length).trimEnd();
    const pattern = /(\d+)\. ([^\r\n]+?)：(https?:\/\/\S+|\/\S+)(?:\s+|$)/gy;
    const attachments: DispatchRevisionAttachment[] = [];
    let end = 0;
    for (const match of entries.matchAll(pattern)) {
      const url = readAttachmentUrl(match[3]);
      if (!url || !allowLegacyUrl(url) || Number(match[1]) !== attachments.length + 1) break;
      attachments.push({ name: match[2], url, size: 0 });
      end = match.index + match[0].length;
    }
    if (end === entries.length && attachments.length) {
      for (const file of attachments) {
        if (!files.has(file.url)) files.set(file.url, file);
      }
      description = description.slice(0, suffix.index);
    }
  }
  return { description, attachments: Array.from(files.values()) };
}
