import {NextRequest} from "next/server";
import {submitManualAfterSaleDraft} from "@/storage/database/dispatchAfterSaleWork";
import {reviewError,reviewJson} from "@/lib/dispatchReviewApi";
import {draftFiles,submissionIdentity,workActor,workTicket,versionField} from "../form";

export async function POST(request:NextRequest,ctx:{params:Promise<{id:string}>}) {
  try {
    const actor=await workActor(request);
    const data=await request.formData();
    const version=versionField.parse(data.get("version"));
    const {files,upload}=draftFiles(data);
    const ticket=workTicket(data);
    const identity=await submissionIdentity(data,version,ticket ? JSON.stringify([actor.id,ticket.ticketNo]) : "",files);
    const result=await submitManualAfterSaleDraft((await ctx.params).id,actor,version,identity,upload,ticket);
    return reviewJson({success:true,...result});
  } catch(e) {return reviewError(e);}
}
