import { NextRequest, NextResponse } from "next/server";
import { getDispatchActor } from "@/lib/dispatchActor";
import { updateDevPreviewUser } from "@/lib/devPreviewUser";
import { userManager } from "@/storage/database/userManager";

export async function POST(request: NextRequest) {
  const actor = await getDispatchActor(request);
  if (!actor?.isAdmin || request.headers.get("sec-fetch-site") === "cross-site")
    return NextResponse.json({ message: "仅管理员可分配审核员" }, { status: 403 });
  const body = await request.json().catch(() => null);
  if (typeof body?.targetUserId !== "string" || !body.targetUserId || typeof body.isReviewer !== "boolean")
    return NextResponse.json({ message: "用户或角色无效" }, { status: 400 });
  const update = { isReviewer: body.isReviewer };
  const user = actor.preview ? await updateDevPreviewUser(body.targetUserId, update)
    : await userManager.updateUser(body.targetUserId, update);
  if (!user) return NextResponse.json({ message: "用户不存在" }, { status: 404 });
  return NextResponse.json({ success: true, data: { id: user.id, isDesigner: user.isDesigner, isReviewer: user.isReviewer } });
}
