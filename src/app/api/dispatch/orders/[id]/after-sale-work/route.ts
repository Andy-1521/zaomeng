import {NextRequest} from "next/server";
import {z} from "zod";
import {readAfterSaleWork,requestAfterSaleWork} from "@/storage/database/dispatchAfterSaleWork";
import {reviewError,reviewJson} from "@/lib/dispatchReviewApi";
import {signReviewScreenshot,uploadReviewFile,ReviewInputError} from "@/lib/dispatchReviewFiles";
import {refreshAliyunOSSUrlFromUrl} from "@/lib/aliyunOSS";
import {submissionIdentity,workActor,workFile,versionField} from "./form";

type Context={params:Promise<{id:string}>};
export async function GET(request:NextRequest,ctx:Context) {
  try {
    const actor=await workActor(request);
    const data=await readAfterSaleWork((await ctx.params).id,actor);
    const task=data.manualTask;
    const attachments=task && await Promise.all(task.attachments.map(async image=>"key" in image
      ? signReviewScreenshot(task.jobId,image) : {...image,url:await refreshAliyunOSSUrlFromUrl(image.url,1800)}));
    return reviewJson({success:true,data:{...data,manualTask:task && {...task,attachments}}});
  } catch(e) { return reviewError(e); }
}

export async function POST(request:NextRequest,ctx:Context) {
  try {
    const actor=await workActor(request);
    if (!actor.isAdmin && !actor.isReviewer) throw new ReviewInputError("需要售后接待权限",403);
    const data=await request.formData();
    const version=versionField.parse(data.get("deliveryVersion")), note=z.string().trim().max(2000).parse(data.get("note") ?? "");
    const items=data.getAll("files");
    if (items.length>3) throw new ReviewInputError("最多上传 3 张标注图");
    const files=items.map(f=>workFile(f,8,"截图"));
    const ticketNo=data.has("ticketNo") ? z.coerce.number().int().positive().parse(data.get("ticketNo")) : undefined;
    const identity=await submissionIdentity(data,version,ticketNo ? JSON.stringify([ticketNo,note]) : note,files);
    const result=await requestAfterSaleWork((await ctx.params).id,actor,version,note,identity,jobId=>Promise.all(files.map(async f=>({
      name:f.name.slice(0,255) || "修稿标注",size:f.size,key:await uploadReviewFile(jobId,"annotation",f)}))),ticketNo);
    return reviewJson({success:true,...result});
  } catch(e) {return reviewError(e);}
}
