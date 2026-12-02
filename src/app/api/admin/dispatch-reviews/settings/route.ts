import { NextRequest } from "next/server";
import { getDispatchActor } from "@/lib/dispatchActor";
import { reviewJson, reviewError } from "@/lib/dispatchReviewApi";
async function handle(request: NextRequest) {
  try {
    const actor = await getDispatchActor(request);
    if (!actor?.isAdmin) return reviewJson({ message: "需要管理员权限" }, 403);
    return reviewJson({ message: "派单已改为全天自动接单" }, 410);
  } catch (error) { return reviewError(error); }
}
export const GET = handle;
export const POST = handle;
