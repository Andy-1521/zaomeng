import type { NextRequest } from "next/server";
import { changeAccountRole } from "@/lib/adminAccountRole";

export function POST(request: NextRequest) {
  return changeAccountRole(request, "isReviewer");
}
