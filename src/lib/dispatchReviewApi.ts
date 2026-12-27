import { NextResponse } from "next/server";
import { ZodError } from "zod";
import { DispatchAutomationError } from "@/storage/database/dispatchAutomation";
import { ReviewInputError } from "./dispatchReviewFiles";

const headers = { "Cache-Control": "private, no-store" };
export function reviewJson(data: unknown, status = 200) {
  return NextResponse.json(data, { status, headers });
}
export function reviewError(error: unknown) {
  if (error instanceof DispatchAutomationError || error instanceof ReviewInputError)
    return reviewJson({ message: error.message, ...(error instanceof DispatchAutomationError && error.code && {code:error.code}) }, error.status);
  if (error instanceof ZodError || error instanceof SyntaxError)
    return reviewJson({ message: "请求参数无效，请刷新后重试" }, 400);
  console.error("[dispatch-review] request failed", error instanceof Error ? error.name : "UnknownError");
  return reviewJson({ message: "彩绘审稿服务暂时不可用，请稍后重试" }, 503);
}
