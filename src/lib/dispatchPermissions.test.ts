import assert from "node:assert/strict";
import test from "node:test";
import { canAccessDispatchView, canClaimDispatchOrders, isDispatchHallOrder } from "./dispatchPermissions";

test("ordinary accounts can only open their own dispatch view", () => {
  const user = { isAdmin: false, isDesigner: false };
  assert.equal(canAccessDispatchView(user, "mine"), true);
  assert.equal(canAccessDispatchView(user, "hall"), false);
  assert.equal(canAccessDispatchView(user, "accepted"), false);
  assert.equal(canClaimDispatchOrders(user), false);
});

test("designers can access the shared hall and their accepted-order history", () => {
  const designer = { isAdmin: false, isDesigner: true };
  assert.equal(canAccessDispatchView(designer, "mine"), false);
  assert.equal(canAccessDispatchView(designer, "hall"), true);
  assert.equal(canAccessDispatchView(designer, "accepted"), true);
  assert.equal(canClaimDispatchOrders(designer), true);
});

test("admins retain access to all dispatch views and actions", () => {
  const admin = { isAdmin: true, isDesigner: false };
  assert.equal(canAccessDispatchView(admin, "mine"), true);
  assert.equal(canAccessDispatchView(admin, "hall"), true);
  assert.equal(canAccessDispatchView(admin, "accepted"), true);
  assert.equal(canClaimDispatchOrders(admin), true);
});

test("the public hall only contains orders waiting for a designer", () => {
  assert.equal(isDispatchHallOrder({ status: "pending_assignment" }), true);
  assert.equal(isDispatchHallOrder({ status: "in_progress" }), false);
  assert.equal(isDispatchHallOrder({ status: "delivered" }), false);
  assert.equal(isDispatchHallOrder({ status: "completed" }), false);
});
