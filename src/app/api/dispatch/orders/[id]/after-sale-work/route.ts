import {NextRequest} from "next/server";
import {z} from "zod";
import {artistCheckIds} from "@/lib/dispatchArtistChecks";
import {handoffQueuedAfterSaleWork,readAfterSaleWork,requestAfterSaleWork} from "@/storage/database/dispatchAfterSaleWork";
import {reviewError,reviewJson} from "@/lib/dispatchReviewApi";
import {signReviewScreenshot,uploadReviewFile,ReviewInputError,validReviewKey} from "@/lib/dispatchReviewFiles";
import {getAliyunOSSUrl,getAliyunOSSDownloadUrl,refreshAliyunOSSUrlFromUrl} from "@/lib/aliyunOSS";
import {isPsdName, MAX_DISPATCH_REVISION_ATTACHMENTS, MAX_DISPATCH_REVISION_PSD_SIZE, MAX_DISPATCH_REVISION_ATTACHMENT_SIZE} from "@/lib/dispatchRevision";
import {buyerMessageField,submissionIdentity,workActor,workFile,workTicket,versionField} from "./form";

type Context={params:Promise<{id:string}>};
export async function GET(request:NextRequest,ctx:Context) {
  try {
    const actor=await workActor(request);
    const data=await readAfterSaleWork((await ctx.params).id,actor);
    const task=data.manualTask;
    const attachments=task && await Promise.all(task.attachments.map(async image=>"key" in image
      ? signReviewScreenshot(task.jobId,image) : {...image,url:await refreshAliyunOSSUrlFromUrl(image.url,1800)}));
    if (!task) return reviewJson({success:true,data});
    const {effectKey,psdKey,...brief} = task;
    const [effectUrl, psdUrl] = await Promise.all([
      effectKey && validReviewKey(task.jobId,"effect",effectKey) ? getAliyunOSSUrl(effectKey,1800) : null,
      psdKey && validReviewKey(task.jobId,"psd",psdKey) ? getAliyunOSSDownloadUrl(psdKey,"上一版稿件.psd",1800) : null,
    ]);
    return reviewJson({success:true,data:{...data,manualTask:{...brief,attachments,effectUrl,psdUrl}}});
  } catch(e) { return reviewError(e); }
}

export async function POST(request:NextRequest,ctx:Context) {
  try {
    const actor=await workActor(request);
    if (!actor.isAdmin && !actor.isReviewer) throw new ReviewInputError("需要售后接待权限",403);
    const data=await request.formData();
    const version=versionField.parse(data.get("deliveryVersion")), note=z.string().trim().max(2000).parse(data.get("note") ?? "");
    const items=data.getAll("files");
    if (items.length > MAX_DISPATCH_REVISION_ATTACHMENTS) throw new ReviewInputError("最多上传 3 个附件");
    const files = items.map(item => {
      const psd = item instanceof File && isPsdName(item.name);
      return workFile(item, (psd ? MAX_DISPATCH_REVISION_PSD_SIZE : MAX_DISPATCH_REVISION_ATTACHMENT_SIZE) / 1024 / 1024, psd ? "PSD" : "截图");
    });
    const ticket=workTicket(data);
    const target=z.enum(["automation"]).optional().parse(data.get("target") ?? undefined);
    const afterSaleRevision=z.string().uuid().optional().parse(data.get("afterSaleRevision") ?? undefined);
    const automation=target ? {jobVersion:data.get("jobVersion")==="" ? null : versionField.parse(data.get("jobVersion"))} : undefined;
    const brief=ticket ? JSON.stringify([ticket.ticketNo,note]) : note;
    const reminder = data.has("artistCheck") || data.has("checkArtistId") ? {
      artistCheck:z.enum(artistCheckIds).parse(data.get("artistCheck")),
      checkArtistId:z.string().min(1).max(36).parse(data.get("checkArtistId")),
    } : undefined;
    const workBrief=automation ? JSON.stringify([target,automation.jobVersion,brief]) : brief;
    const briefWithAssignment=afterSaleRevision ? JSON.stringify([afterSaleRevision,workBrief]) : workBrief;
    const identity=await submissionIdentity(data,version,reminder ? JSON.stringify(["artist-check",reminder,briefWithAssignment]) : briefWithAssignment,files);
    const result=await requestAfterSaleWork((await ctx.params).id,actor,version,note,identity,jobId=>Promise.all(files.map(async f=>({
      name:f.name.slice(0,255) || "修稿标注",size:f.size,key:await uploadReviewFile(jobId,"annotation",f)}))),ticket,undefined,automation,reminder,afterSaleRevision);
    return reviewJson({success:true,...result});
  } catch(e) {return reviewError(e);}
}

export async function PATCH(request:NextRequest,ctx:Context) {
  try {
    const actor=await workActor(request);
    const expected=z.object({deliveryVersion:z.number().int().nonnegative(),jobVersion:z.number().int().nonnegative(),
      ticketNo:z.number().int().positive().nullable(),buyerMessageId:buyerMessageField,
      additionalNote:z.string().trim().max(2000).optional()}).parse(await request.json());
    const result=await handoffQueuedAfterSaleWork((await ctx.params).id,actor,expected);
    return reviewJson({success:true,...result});
  } catch(e) {return reviewError(e);}
}
