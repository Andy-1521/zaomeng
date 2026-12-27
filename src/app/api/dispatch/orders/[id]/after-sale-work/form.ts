import {createHash} from "node:crypto";
import {z} from "zod";
import {getDispatchActor} from "@/lib/dispatchActor";
import {ReviewInputError,uploadManualDraft} from "@/lib/dispatchReviewFiles";
import type {NextRequest} from "next/server";

export async function workActor(request:NextRequest) {
  const actor=await getDispatchActor(request);
  if (!actor) throw new ReviewInputError("请先登录",401);
  if (request.headers.get("sec-fetch-site")==="cross-site" && request.method!=="GET") throw new ReviewInputError("请在站内操作",403);
  return actor;
}

export function workFile(value:FormDataEntryValue|null,max:number,label:string) {
  if (!(value instanceof File) || !value.size || value.size>max*1024*1024) throw new ReviewInputError(`请上传 ${max} MB 内的${label}`);
  return value;
}

export function draftFiles(data: FormData) {
  const effect = workFile(data.get("effect"),15,"效果图");
  const psd = data.has("psd") ? workFile(data.get("psd"),120,"PSD") : null;
  async function upload(jobId: string, imageOnly: boolean) {
    if (imageOnly && psd) throw new ReviewInputError("本单只交付成稿，无需上传 PSD");
    if (!imageOnly && !psd) throw new ReviewInputError("请上传分层 PSD 文件");
    const {effectKey,psdKey} = await uploadManualDraft(jobId,effect,psd);
    if (!effectKey) throw new ReviewInputError("请上传效果图");
    return {effectKey,psdKey};
  }
  return {files:psd ? [effect,psd] : [effect], upload};
}

export const versionField=z.string().regex(/^\d+$/).transform(Number).pipe(z.number().int().nonnegative());
export const buyerMessageField = z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/).optional();
export function workTicket(data:FormData) {
  if (!data.has('ticketNo')) return undefined;
  return {ticketNo:z.coerce.number().int().positive().parse(data.get('ticketNo')),
    buyerMessageId:buyerMessageField.parse(data.get('buyerMessageId') ?? undefined)};
}

export async function submissionIdentity(data:FormData,version:number,note:string,files:File[]) {
  const clientId=z.uuid().parse(data.get("clientId"));
  const parts=await Promise.all(files.map(async file=>[file.name,createHash("sha256").update(new Uint8Array(await file.arrayBuffer())).digest("hex")]));
  return {clientId,fingerprint:createHash("sha256").update(JSON.stringify([version,note,parts])).digest("hex")};
}
