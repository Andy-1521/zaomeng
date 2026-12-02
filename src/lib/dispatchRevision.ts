export type DispatchRevisionAttachment = {
  name: string;
  url: string;
  size: number;
};

export const DISPATCH_REVISION_UPLOAD_FOLDER = "uploads/support-feedback";
export const MAX_DISPATCH_REVISION_ATTACHMENTS = 3;
export const MAX_DISPATCH_REVISION_ATTACHMENT_SIZE = 8 * 1024 * 1024;

function isRevisionUpload(url: string, userId: string, isConfiguredAsset: (url: string) => boolean) {
  if (!URL.canParse(url)) return false;
  const parsed = new URL(url);
  const prefix = `/${DISPATCH_REVISION_UPLOAD_FOLDER}/${encodeURIComponent(userId)}/`;
  return parsed.protocol === "https:" && !parsed.username && !parsed.password && !parsed.port
    && isConfiguredAsset(url) && parsed.pathname.startsWith(prefix)
    && /^[0-9]+_[0-9]+\.(?:jpg|png|webp|gif)$/.test(parsed.pathname.slice(prefix.length));
}

export function normalizeFeedbackAttachments(
  value: unknown,
  userId: string,
  isAllowedAssetUrl: (url: string) => boolean,
  limit: number,
) {
  const rawAttachments = value === undefined ? [] : value;
  if (!Array.isArray(rawAttachments) || rawAttachments.length > limit) {
    throw new Error(`最多上传 ${limit} 张图片`);
  }

  return rawAttachments.map((value): DispatchRevisionAttachment => {
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("附件信息无效");
    const attachment = value as Record<string, unknown>;
    const name = typeof attachment.name === "string" ? attachment.name.trim().slice(0, 255) : "";
    const url = typeof attachment.url === "string" ? attachment.url.trim() : "";
    const size = attachment.size;
    if (!name || typeof size !== "number" || !Number.isSafeInteger(size) || size < 1 || size > MAX_DISPATCH_REVISION_ATTACHMENT_SIZE) {
      throw new Error("仅支持 8MB 以内的图片附件");
    }
    if (!isRevisionUpload(url, userId, isAllowedAssetUrl)) throw new Error("附件地址无效");
    return { name, url, size };
  });
}

export function normalizeDispatchRevisionSubmission(
  value: unknown,
  userId: string,
  isAllowedAssetUrl: (url: string) => boolean,
) {
  const body = value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
  const description = typeof body.description === "string" ? body.description.trim().slice(0, 3000) : "";
  const clientId = body.clientId;
  if (clientId !== undefined && (typeof clientId !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(clientId))) {
    throw new Error("消息标识无效");
  }

  const attachments = normalizeFeedbackAttachments(body.attachments, userId, isAllowedAssetUrl, MAX_DISPATCH_REVISION_ATTACHMENTS);

  if (!description && !attachments.length) throw new Error("请填写修改内容");
  if (body.newTicket !== undefined && typeof body.newTicket !== "boolean") throw new Error("工单类型无效");
  const quotedTicket = body.quotedTicket;
  if (quotedTicket !== undefined && (typeof quotedTicket !== "number" || !Number.isSafeInteger(quotedTicket) || quotedTicket < 1 || body.newTicket)) throw new Error("引用工单无效");
  const resolvesTicket = body.resolvesTicket;
  if (resolvesTicket !== undefined && (typeof resolvesTicket !== "number" || !Number.isSafeInteger(resolvesTicket) || resolvesTicket < 1 || body.newTicket)) throw new Error("工单编号无效");
  if ((body.newTicket || resolvesTicket) && !clientId) throw new Error("缺少工单提交标识");
  if (resolvesTicket && quotedTicket && resolvesTicket !== quotedTicket) throw new Error("解决说明需对应所引用的工单");
  return { description, attachments, ...(typeof quotedTicket === "number" ? {quotedTicket} : {}), ...(body.newTicket === true ? {newTicket:true} : {}), ...(typeof resolvesTicket === "number" ? {resolvesTicket} : {}), ...(typeof clientId === "string" ? { clientId } : {}) };
}
