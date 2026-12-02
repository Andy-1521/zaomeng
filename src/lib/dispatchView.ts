export type DispatchView = "mine" | "hall" | "accepted";

export const DISPATCH_HALL_HREF = "/dispatch?view=hall";
export const DISPATCH_HALL_HINT = "公开派单，设计师可自行接单";

export function dispatchReviewsHref(jobId?: string | null) {
  if (!jobId) return DISPATCH_HALL_HREF;
  const query = new URLSearchParams({ view: "hall", panel: "reviews", job: jobId });
  return `/dispatch?${query}`;
}

export function getDispatchView(value: string | null | undefined): DispatchView {
  if (value === "hall" || value === "accepted") return value;
  return "mine";
}
