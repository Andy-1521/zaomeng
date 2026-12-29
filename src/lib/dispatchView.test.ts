import assert from "node:assert/strict";
import test from "node:test";
import { DISPATCH_HALL_HINT, DISPATCH_HALL_HREF, dispatchListParams, dispatchReviewsHref, getDispatchView, type DispatchView } from "./dispatchView";

test("defaults dispatch view to mine", () => {
  assert.equal(getDispatchView(null), "mine");
  assert.equal(getDispatchView("unknown"), "mine");
});

test("recognizes the hall route", () => {
  const view: DispatchView = getDispatchView("hall");
  assert.equal(view, "hall");
});

test("old orders and notifications open in the same hall with their detail and filters intact", () => {
  assert.equal(getDispatchView("accepted"), "accepted");
  for (const previous of ['mine', 'accepted']) {
    const rest = 'order=a%2Fb&chat=1&message=abc&detail=1&files=1&delivery=job&panel=reviews&job=abc&page=2&q=test';
    const params = dispatchListParams(`view=${previous}&group=review&${rest}`, 'hall');
    assert.equal(params.get('view'), 'hall');
    assert.equal(params.get('status'), 'delivered');
    assert.ok(!params.has('group'));
    for (const [key, value] of new URLSearchParams(rest)) assert.equal(params.get(key), value);
  }
  assert.equal(dispatchListParams('view=accepted&group=processing', 'hall').get('status'), 'in_progress');
  assert.equal(dispatchListParams('view=mine&batch=1', 'hall').toString(), 'view=hall&batch=1');
  assert.equal(dispatchListParams('view=hall&status=artwork&order=123', 'mine').toString(), 'view=mine&order=123');
  assert.equal(dispatchListParams('view=mine&group=processing', 'mine').toString(), 'view=mine&group=processing');
});

test("does not offer self-claim when orders are assigned", () => {
  assert.equal(DISPATCH_HALL_HINT, "制作订单由系统或人工指派");
});

test("uses one canonical route for the dispatch hall", () => {
  assert.equal(DISPATCH_HALL_HREF, "/dispatch?view=hall");
});

test("review entry opens the review queue and preserves legacy job links", () => {
  assert.equal(dispatchReviewsHref(), "/dispatch?view=hall&status=artwork");
  assert.equal(dispatchReviewsHref("a/b"), "/dispatch?view=hall&panel=reviews&job=a%2Fb");
});
