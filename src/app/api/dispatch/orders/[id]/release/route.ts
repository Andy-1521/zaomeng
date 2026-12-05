import { NextRequest } from "next/server";
import { z } from "zod";
import { getDispatchActor } from "@/lib/dispatchActor";
import { reviewJson, reviewError } from "@/lib/dispatchReviewApi";
import { releaseArtistOrder } from "@/storage/database/dispatchArtistRelease";
import { releasePreviewArtistOrder } from "@/lib/localPreviewDispatchOrders";

export async function POST(request: NextRequest, context: {params: Promise<{id: string}>}) {
  try {
    const actor = await getDispatchActor(request);
    if (!actor || (!actor.isDesigner && !actor.isAdmin) || request.headers.get("sec-fetch-site") === "cross-site")
      return reviewJson({message: "仅接单画师可放弃此单"}, 403);
    const { id } = await context.params;
    const { reason, requestId } = z.object({reason:z.string().trim().max(300), requestId:z.uuid()}).parse(await request.json());
    if (actor.preview) {
      const status = await releasePreviewArtistOrder(id,actor,reason,requestId);
      if (status !== 200) return reviewJson({message:"请刷新并确认自己仍是此单的接单画师"},status);
    } else await releaseArtistOrder(id, actor, reason, requestId);
    return reviewJson({success:true});
  } catch (error) { return reviewError(error); }
}
