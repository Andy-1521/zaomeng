import { NextRequest } from "next/server";
import { reviewError, reviewJson } from "@/lib/dispatchReviewApi";
import { ReviewInputError } from "@/lib/dispatchReviewFiles";
import { requestAfterSaleWork } from "@/storage/database/dispatchAfterSaleWork";
import { draftFiles, submissionIdentity, versionField, workActor, workTicket } from "../form";

export async function POST(request: NextRequest, ctx: {params: Promise<{id: string}>}) {
  try {
    const actor = await workActor(request);
    if (!actor.isAdmin && !actor.isReviewer) throw new ReviewInputError("需要售后接待权限", 403);
    const data = await request.formData();
    const version = versionField.parse(data.get("deliveryVersion"));
    const ticket = workTicket(data);
    const {files,upload} = draftFiles(data);
    const note = "人工修改稿已提交审核";
    const requestId = await submissionIdentity(data, version, JSON.stringify(["staff-draft",ticket?.ticketNo]), files);
    const result = await requestAfterSaleWork((await ctx.params).id, actor, version, note, requestId,
      async () => [], ticket, upload);
    return reviewJson({success:true,...result});
  } catch (error) { return reviewError(error); }
}
