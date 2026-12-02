import {createHash} from "node:crypto";
import {z} from "zod";
import {getDispatchActor} from "@/lib/dispatchActor";
import {ReviewInputError} from "@/lib/dispatchReviewFiles";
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

export const versionField=z.string().regex(/^\d+$/).transform(Number).pipe(z.number().int().nonnegative());
export async function submissionIdentity(data:FormData,version:number,note:string,files:File[]) {
  const clientId=z.uuid().parse(data.get("clientId"));
  const parts=await Promise.all(files.map(async file=>[file.name,createHash("sha256").update(new Uint8Array(await file.arrayBuffer())).digest("hex")]));
  return {clientId,fingerprint:createHash("sha256").update(JSON.stringify([version,note,parts])).digest("hex")};
}
