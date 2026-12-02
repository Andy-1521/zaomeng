import { NextRequest } from "next/server";
import { z } from "zod";
import { getDispatchActor } from "@/lib/dispatchActor";
import { reviewJson, reviewError } from "@/lib/dispatchReviewApi";
import { dispatchAutomation } from "@/storage/database/dispatchAutomation";

const hour = z.number().int().min(0).max(23);
const schema = z.object({ enabled: z.boolean(), startHour: hour, endHour: hour,
  capacity: z.number().int().min(1).max(8), urgent9: z.boolean(), urgent3: z.boolean() }).strict();

async function handle(request: NextRequest) {
  try {
    const actor = await getDispatchActor(request);
    if (!actor?.isAdmin) return reviewJson({ message: "需要管理员权限" }, 403);
    if (request.method === "GET") return reviewJson({ settings: await dispatchAutomation.settings() });
    if (!request.headers.get("content-type")?.includes("application/json") || request.headers.get("sec-fetch-site") === "cross-site")
      return reviewJson({ message: "请在接单设置中保存" }, 403);
    const settings = schema.parse(await request.json());
    return reviewJson({ settings: await dispatchAutomation.saveSettings(settings, actor.id) });
  } catch (error) { return reviewError(error); }
}
export const GET = handle;
export const POST = handle;
