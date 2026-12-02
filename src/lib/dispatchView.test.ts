import assert from "node:assert/strict";
import test from "node:test";
import { DISPATCH_HALL_HINT, DISPATCH_HALL_HREF, dispatchReviewsHref, getDispatchView, type DispatchView } from "./dispatchView";

test("defaults dispatch view to mine", () => {
  assert.equal(getDispatchView(null), "mine");
  assert.equal(getDispatchView("unknown"), "mine");
});

test("preserves the independent hall view", () => {
  const view: DispatchView = getDispatchView("hall");
  assert.equal(view, "hall");
});

test("provides a separate view for orders claimed by the current designer", () => {
  assert.equal(getDispatchView("accepted"), "accepted");
});

test("keeps the public hall copy independent from admin operations", () => {
  assert.equal(DISPATCH_HALL_HINT, "公开派单，设计师可自行接单");
});

test("uses one canonical route for the dispatch hall", () => {
  assert.equal(DISPATCH_HALL_HREF, "/dispatch?view=hall");
});

test("review notifications and the hall share the same deep link", () => {
  assert.equal(dispatchReviewsHref(), "/dispatch?view=hall");
  assert.equal(dispatchReviewsHref("a/b"), "/dispatch?view=hall&panel=reviews&job=a%2Fb");
});
