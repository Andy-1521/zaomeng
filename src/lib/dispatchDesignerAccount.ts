export function getDispatchDesignerName(username: string | null | undefined) {
  return username?.trim().replace(/账号$/, "").trim() || "等待画师接单";
}
