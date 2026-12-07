import assert from "node:assert/strict";
import test from "node:test";
import { canAccessDispatchView, canDeliverDispatchOrders, dispatchWorkLinks, dispatchLandingView, getHallStatus, isDispatchHallOrder } from "./dispatchPermissions";

test("ordinary accounts can only open their own dispatch view", () => {
  const user = { isAdmin: false, isDesigner: false };
  assert.equal(canAccessDispatchView(user, "mine"), true);
  assert.equal(canAccessDispatchView(user, "hall"), false);
  assert.equal(canAccessDispatchView(user, "accepted"), false);
  assert.equal(canDeliverDispatchOrders(user), false);
});

test("designers can access the shared hall and their accepted-order history", () => {
  const designer = { isAdmin: false, isDesigner: true };
  assert.equal(canAccessDispatchView(designer, "mine"), false);
  assert.equal(canAccessDispatchView(designer, "hall"), true);
  assert.equal(canAccessDispatchView(designer, "accepted"), true);
  assert.equal(canDeliverDispatchOrders(designer), true);
});

test("admins retain access to all dispatch views and actions", () => {
  const admin = { isAdmin: true, isDesigner: false };
  assert.equal(canAccessDispatchView(admin, "mine"), true);
  assert.equal(canAccessDispatchView(admin, "hall"), true);
  assert.equal(canAccessDispatchView(admin, "accepted"), true);
  assert.equal(canDeliverDispatchOrders(admin), true);
});

test("the public hall only contains orders waiting for a designer", () => {
  assert.equal(isDispatchHallOrder({ status: "pending_assignment" }), true);
  assert.equal(isDispatchHallOrder({ status: "in_progress" }), false);
  assert.equal(isDispatchHallOrder({ status: "delivered" }), false);
  assert.equal(isDispatchHallOrder({ status: "completed" }), false);
});

test("admins can browse other artists' work while the designer hall stays claimable", () => {
  assert.equal(getHallStatus(true, null), "all");
  assert.equal(getHallStatus(true, "in_progress"), "in_progress");
  assert.equal(getHallStatus(true, "unknown"), "all");
  assert.equal(getHallStatus(false, "completed"), "pending_assignment");
  assert.equal(isDispatchHallOrder({ status: "completed" }, true), true);
});

test("reviewers can supervise the hall without receiving designer privileges", () => {
  const reviewer = {isAdmin:false, isReviewer:true, isDesigner:false};
  assert.equal(canAccessDispatchView(reviewer, "hall"), true);
  assert.equal(canAccessDispatchView(reviewer, "mine"), true);
  assert.equal(canAccessDispatchView(reviewer, "accepted"), false);
  assert.equal(canDeliverDispatchOrders(reviewer), false);
});

test("the after-sale filter is available only to hall supervisors", () => {
  assert.equal(getHallStatus(true, "aftersale"), "aftersale");
  assert.equal(getHallStatus(false, "aftersale"), "pending_assignment");
});


test("work navigation reflects exclusive work roles and preserves the buyer entry for a reviewer", () => {
  for (const role of [{}, {isDesigner:true}, {isReviewer:true}, {isDesigner:true,isReviewer:true}, {isAdmin:true}]) {
    const links = dispatchWorkLinks(role);
    assert.equal(links[0].href, "/dispatch?view=" + dispatchLandingView(role));
    for (const link of links) {
      const params = new URL(link.href, "https://example.test").searchParams;
      const view = params.get("view");
      assert.ok(view === "accepted" || view === "mine" || view === "hall");
      assert.ok(canAccessDispatchView(role, view));
    }
    assert.equal(links.some(link => link.href.endsWith("aftersale")), !!((role.isReviewer && !role.isDesigner) || role.isAdmin));
    assert.equal(links.some(link => link.href.endsWith("accepted")), !!(role.isDesigner || role.isAdmin));
  }
});
