import { type NextRequest } from "next/server";
import { z } from "zod";
import { getDispatchActor } from "@/lib/dispatchActor";
import { reviewError, reviewJson } from "@/lib/dispatchReviewApi";
import { artistReleaseHistory } from "@/storage/database/dispatchArtistRelease";
import { changeDispatchReviewer, reviewerHistory } from "@/storage/database/dispatchReviewer";

const id = z.string().min(1).max(36);
const change = z.discriminatedUnion("action", [
  z.object({ action:z.literal("claim") }), z.object({ action:z.literal("release") }),
  z.object({ action:z.literal("assign"), reviewerId:id.nullable(), expectedReviewerId:id.nullable() }),
]);

export async function POST(request:NextRequest, context:{params:Promise<{id:string}>}) {
  try {
    const actor = await getDispatchActor(request);
    if (!(actor?.isAdmin || actor?.isReviewer) || request.headers.get("sec-fetch-site")==="cross-site")
      return reviewJson({message:"无权限操作"},403);
    await changeDispatchReviewer((await context.params).id,actor.id,change.parse(await request.json()));
    return reviewJson({success:true});
  } catch (error) { return reviewError(error); }
}


export async function GET(request:NextRequest, context:{params:Promise<{id:string}>}) {
  try {
    const actor = await getDispatchActor(request);
    if (!(actor?.isAdmin || actor?.isReviewer)) return reviewJson({message:"无权限查看审核分配记录"},403);
    const {id} = await context.params;
    const [history, artistReleases] = await Promise.all([actor.isAdmin ? reviewerHistory(id) : [], artistReleaseHistory(id)]);
    return reviewJson({history, artistReleases});
  } catch (error) { return reviewError(error); }
}
