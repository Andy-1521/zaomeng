export type DispatchRevisionAttachment = {
  kind?: "psd";
  name: string;
  url: string;
  size: number;
};

export const DISPATCH_REVISION_UPLOAD_FOLDER = "uploads/support-feedback";
export const MAX_DISPATCH_REVISION_ATTACHMENTS = 3;
export const MAX_DISPATCH_REVISION_ATTACHMENT_SIZE = 8 * 1024 * 1024;

export const DISPATCH_REVISION_PSD_FOLDER = "uploads/dispatch-revision-psd";
export const MAX_DISPATCH_REVISION_PSD_SIZE = 120 * 1024 * 1024;
export const REVISION_FILE_ACCEPT = "image/png,image/jpeg,image/webp,image/gif,.psd";

export function isPsdName(name: string) {
  return /\.psd$/i.test(name);
}

export function isRevisionPsd(attachment: { url: string; name: string; kind?: "psd" }) {
  if (attachment.kind === "psd") return true;
  if (attachment.url.startsWith("blob:")) return isPsdName(attachment.name);
  return isPsdName(attachment.url.split(/[?#]/, 1)[0]);
}

export function revisionFileError(file: File) {
  if (isPsdName(file.name)) return file.size > 0 && file.size <= MAX_DISPATCH_REVISION_PSD_SIZE ? "" : "请选择 120MB 内的 PSD 文件";
  if (!["image/png","image/jpeg","image/webp","image/gif"].includes(file.type) || !file.size || file.size > MAX_DISPATCH_REVISION_ATTACHMENT_SIZE)
    return "请选择 8MB 内的 PNG、JPG、WebP、GIF 图片或 120MB 内的 PSD";
  return "";
}

function uploadType(url: string, userId: string, isConfiguredAsset: (url: string) => boolean, allowPsd: boolean) {
  if (!URL.canParse(url)) return null;
  const parsed = new URL(url);
  if (parsed.protocol !== "https:" || parsed.username || parsed.password || parsed.port || !isConfiguredAsset(url)) return null;
  const segments = parsed.pathname.split("/");
  const filename = segments.pop()!;
  if (segments.pop() !== encodeURIComponent(userId)) return null;
  const folder = segments.slice(1).join("/");
  if (folder === DISPATCH_REVISION_UPLOAD_FOLDER && /^[0-9]+_[0-9]+\.(?:jpg|png|webp|gif)$/.test(filename)) return "image";
  if (allowPsd && folder === DISPATCH_REVISION_PSD_FOLDER && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}\.psd$/.test(filename)) return "psd";
  return null;
}

export function normalizeFeedbackAttachments(
  value: unknown,
  userId: string,
  isAllowedAssetUrl: (url: string) => boolean,
  limit: number,
  allowPsd = false,
) {
  const rawAttachments = value === undefined ? [] : value;
  if (!Array.isArray(rawAttachments) || rawAttachments.length > limit) {
    throw new Error(`最多上传 ${limit} ${allowPsd ? "个附件" : "张图片"}`);
  }

  return rawAttachments.map((value): DispatchRevisionAttachment => {
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("附件信息无效");
    const attachment = value as Record<string, unknown>;
    const name = typeof attachment.name === "string" ? attachment.name.trim().slice(0, 255) : "";
    const url = typeof attachment.url === "string" ? attachment.url.trim() : "";
    const size = attachment.size;
    const kind = uploadType(url, userId, isAllowedAssetUrl, allowPsd);
    if (!kind) throw new Error("附件地址无效");
    const max = kind === "psd" ? MAX_DISPATCH_REVISION_PSD_SIZE : MAX_DISPATCH_REVISION_ATTACHMENT_SIZE;
    if (kind === "psd" && !isPsdName(name)) throw new Error("PSD 附件名称无效");
    if (!name || typeof size !== "number" || !Number.isSafeInteger(size) || size < 1 || size > max) {
      throw new Error(kind === "psd" ? "仅支持 120MB 以内的 PSD" : "仅支持 8MB 以内的图片附件");
    }
    return { name, url, size };
  });
}

export const replyWaitOptions = [5, 10, 15, 30] as const;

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

  const attachments = normalizeFeedbackAttachments(body.attachments, userId, isAllowedAssetUrl, MAX_DISPATCH_REVISION_ATTACHMENTS, true);

  if (!description && !attachments.length) throw new Error("请填写修改内容");
  if (body.newTicket !== undefined && typeof body.newTicket !== "boolean") throw new Error("工单类型无效");
  const quotedTicket = body.quotedTicket;
  if (quotedTicket !== undefined && (typeof quotedTicket !== "number" || !Number.isSafeInteger(quotedTicket) || quotedTicket < 1 || body.newTicket)) throw new Error("引用工单无效");
  const resolvesTicket = body.resolvesTicket;
  if (resolvesTicket !== undefined && (typeof resolvesTicket !== "number" || !Number.isSafeInteger(resolvesTicket) || resolvesTicket < 1 || body.newTicket)) throw new Error("工单编号无效");
  const buyerMessageId = body.buyerMessageId;
  const resumeIntervention = body.resumeIntervention;
  const {replyToMessageId,replyFactsRevision} = body;
  if (replyToMessageId !== undefined || replyFactsRevision !== undefined) {
    if (typeof replyToMessageId !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(replyToMessageId) ||
        typeof replyFactsRevision !== 'string' || !/^[a-f0-9]{64}$/.test(replyFactsRevision) ||
        !description || !clientId || resumeIntervention !== undefined || buyerMessageId !== undefined ||
        body.newTicket || resolvesTicket || body.waitMinutes !== undefined || body.jobVersion !== undefined)
      throw new Error('请核对最新留言和订单状态，再单独发送拟答');
  }
  if (resumeIntervention !== undefined && (typeof resumeIntervention !== 'string' || !/^[a-zA-Z0-9_-]{1,36}$/.test(resumeIntervention) ||
      !buyerMessageId || !description || !clientId || body.newTicket || resolvesTicket || body.waitMinutes !== undefined || body.jobVersion !== undefined))
    throw new Error('请核对买家最新留言并填写回复，再解除暂停');
  if (buyerMessageId !== undefined && ((!resolvesTicket && !resumeIntervention) || typeof buyerMessageId !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(buyerMessageId)))
    throw new Error('买家留言标识无效');
  const jobVersion = body.jobVersion;
  const waitMinutes = body.waitMinutes;
  if (waitMinutes !== undefined && (!replyWaitOptions.some(value=>value===waitMinutes) || !clientId || !description || jobVersion === undefined || resolvesTicket || quotedTicket || body.newTicket))
    throw new Error('请填写要确认的问题，并选择等待时长');
  if (jobVersion !== undefined && ((!resolvesTicket && !waitMinutes) || typeof jobVersion !== "number" || !Number.isSafeInteger(jobVersion) || jobVersion < 0))
    throw new Error("修稿任务版本无效");
  if ((body.newTicket || resolvesTicket) && !clientId) throw new Error("缺少工单提交标识");
  if (resolvesTicket && quotedTicket && resolvesTicket !== quotedTicket) throw new Error("解决说明需对应所引用的工单");
  return { description, attachments, ...(typeof buyerMessageId === 'string' ? {buyerMessageId} : {}),
    ...(typeof replyToMessageId === 'string' && typeof replyFactsRevision === 'string' ? {replyToMessageId,replyFactsRevision} : {}),
    ...(typeof resumeIntervention === 'string' ? {resumeIntervention} : {}),
    ...(typeof waitMinutes === 'number' ? {waitMinutes} : {}), ...(typeof jobVersion === "number" ? {jobVersion} : {}), ...(typeof quotedTicket === "number" ? {quotedTicket} : {}), ...(body.newTicket === true ? {newTicket:true} : {}), ...(typeof resolvesTicket === "number" ? {resolvesTicket} : {}), ...(typeof clientId === "string" ? { clientId } : {}) };
}
