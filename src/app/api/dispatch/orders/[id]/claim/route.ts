import { NextRequest, NextResponse } from "next/server";
import { getCookieUserId } from "@/lib/serverAuth";

// Older hall pages may still submit to this route after an update.
export function POST(request: NextRequest) {
  if (!getCookieUserId(request)) {
    return NextResponse.json({ success: false, message: "请先登录" }, { status: 401 });
  }
  return NextResponse.json({ success: false, message: "制作订单由系统或人工指派" }, { status: 403 });
}
