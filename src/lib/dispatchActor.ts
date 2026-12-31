import type { NextRequest } from "next/server";
import { getCookieUserId } from "@/lib/serverAuth";
import { readDevPreviewUserById } from "@/lib/devPreviewUser";
import { userManager } from "@/storage/database/userManager";
import { isLocalDispatchPreviewRequest } from "@/lib/localPreviewDispatchOrders";

export type DispatchActor = {
  id: string;
  username: string;
  preview?: boolean;
  afterSaleDesk?: boolean;
  isAdmin: boolean;
  isReviewer?: boolean;
  isDesigner: boolean;
};

function isDatabaseUnavailable(error: unknown) {
  const message = [error instanceof Error ? error.message : "", error instanceof Error && error.cause instanceof Error ? error.cause.message : ""].join(" ");
  return /ECONNREFUSED|ETIMEDOUT|connect |缺少 MYSQL_URL/i.test(message);
}

export async function getDispatchActor(request: NextRequest): Promise<DispatchActor | null> {
  const id = getCookieUserId(request);
  if (!id) return null;

  try {
    const user = await userManager.getUserById(id);
    if (!user?.isActive) return null;
    return { id: user.id, username: user.username, isAdmin: user.isAdmin, isDesigner: user.isDesigner,
      ...(user.isAdmin && request.headers.get('x-dispatch-view') === 'hall' && {afterSaleDesk:true}) };
  } catch (error) {
    if (!isDatabaseUnavailable(error) || !isLocalDispatchPreviewRequest(request.nextUrl)) throw error;
    const user = await readDevPreviewUserById(id, true);
    if (!user) return null;
    return { preview: true, id: user.id, username: user.username, isAdmin: user.isAdmin, isDesigner: user.isDesigner };
  }
}
