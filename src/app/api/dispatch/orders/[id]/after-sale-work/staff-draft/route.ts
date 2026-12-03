import { NextRequest } from "next/server";
import { z } from "zod";
import { reviewError, reviewJson } from "@/lib/dispatchReviewApi";
import { ReviewInputError, uploadReviewFile } from "@/lib/dispatchReviewFiles";
import { requestAfterSaleWork } from "@/storage/database/dispatchAfterSaleWork";
import { submissionIdentity, versionField, workActor, workFile } from "../form";

export async function POST(request: NextRequest, ctx: {params: Promise<{id: string}>}) {
  try {
    const actor = await workActor(request);
    if (!actor.isAdmin && !actor.isReviewer) throw new ReviewInputError("需要售后接待权限", 403);
    const data = await request.formData();
    const version = versionField.parse(data.get("deliveryVersion"));
    const ticket = data.has("ticketNo") ? z.coerce.number().int().positive().parse(data.get("ticketNo")) : undefined;
    const effect = workFile(data.get("effect"), 15, "效果图");
    const psd = workFile(data.get("psd"), 120, "PSD");
    const note = "人工修改稿已提交审核";
    const requestId = await submissionIdentity(data, version, JSON.stringify(["staff-draft",ticket]), [effect,psd]);
    const result = await requestAfterSaleWork((await ctx.params).id, actor, version, note, requestId,
      async () => [], ticket, async jobId => {
        const [effectKey, psdKey] = await Promise.all([
          uploadReviewFile(jobId, "effect", effect), uploadReviewFile(jobId, "psd", psd),
        ]);
        return {effectKey, psdKey};
      });
    return reviewJson({success:true,...result});
  } catch (error) { return reviewError(error); }
}
