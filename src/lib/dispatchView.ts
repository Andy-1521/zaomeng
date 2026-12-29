export type DispatchView = "mine" | "hall" | "accepted";

export const DISPATCH_TITLE = "临摹画图";
export const DISPATCH_REVIEW_TITLE = "审核工作台";
export const DISPATCH_HALL_HREF = "/dispatch?view=hall";
export const DISPATCH_HALL_HINT = "制作订单由系统或人工指派";

// Old notifications and bookmarks carry detail, chat, delivery or batch parameters.
export function dispatchListParams(query: string, landing: DispatchView) {
  const params = new URLSearchParams(query);
  const previous = params.get('view');
  if (previous === null || previous === landing) return params;
  params.set('view', landing);
  if (landing === 'hall') {
    const group = params.get('group');
    const status = group === 'processing' ? 'in_progress' : group === 'review' ? 'delivered' : group;
    if (!params.has('status') && status && status !== 'all') params.set('status', status);
    params.delete('group');
  } else {
    params.delete('status');
  }
  return params;
}

export function dispatchReviewsHref(jobId?: string | null) {
  if (!jobId) return `${DISPATCH_HALL_HREF}&status=artwork`;
  const query = new URLSearchParams({ view: "hall", panel: "reviews", job: jobId });
  return `/dispatch?${query}`;
}

export function getDispatchView(value: string | null | undefined): DispatchView {
  if (value === "hall" || value === "accepted") return value;
  return "mine";
}
