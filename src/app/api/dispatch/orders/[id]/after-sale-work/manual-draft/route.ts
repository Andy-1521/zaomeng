import {z} from "zod";
import {NextRequest} from "next/server";
import {submitManualAfterSaleDraft} from "@/storage/database/dispatchAfterSaleWork";
import {reviewError,reviewJson} from "@/lib/dispatchReviewApi";
import {uploadReviewFile} from "@/lib/dispatchReviewFiles";
import {submissionIdentity,workActor,workFile,versionField} from "../form";

export async function POST(request:NextRequest,ctx:{params:Promise<{id:string}>}) {
  try {
    const actor=await workActor(request);
    const data=await request.formData();
    const version=versionField.parse(data.get("version"));
    const effect=workFile(data.get("effect"),15,"效果图"),psd=workFile(data.get("psd"),120,"PSD");
    const ticketNo=data.has("ticketNo") ? z.coerce.number().int().positive().parse(data.get("ticketNo")) : undefined;
    const identity=await submissionIdentity(data,version,ticketNo ? JSON.stringify([actor.id,ticketNo]) : "",[effect,psd]);
    const result=await submitManualAfterSaleDraft((await ctx.params).id,actor,version,identity,async jobId=>{
      const [effectKey,psdKey]=await Promise.all([uploadReviewFile(jobId,"effect",effect),uploadReviewFile(jobId,"psd",psd)]);
      return {effectKey,psdKey};
    },ticketNo);
    return reviewJson({success:true,...result});
  } catch(e) {return reviewError(e);}
}
