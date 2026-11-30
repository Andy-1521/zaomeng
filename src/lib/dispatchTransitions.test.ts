import assert from "node:assert/strict";
import test from "node:test";
import { canConfirmDispatchOrder, canDeliverDispatchOrder, isDispatchTransitionAllowed } from "./dispatchTransitions";

test("only the assigned designer can deliver an in-progress order", () => {
  const order = {
    userId: "buyer-1",
    status: "in_progress",
    designerName: "画师甲",
    designerUserId: "designer-1",
  };

  assert.equal(canDeliverDispatchOrder(order, { id: "designer-1", username: "画师甲" }), true);
  assert.equal(canDeliverDispatchOrder(order, { id: "designer-2", username: "画师甲" }), false);
  assert.equal(canDeliverDispatchOrder({ ...order, status: "completed" }, { id: "designer-1", username: "画师甲" }), false);
});

test("allows legacy name ownership but only the buyer can confirm a delivered order", () => {
  const legacyOrder = {
    userId: "buyer-1",
    status: "in_progress",
    designerName: "画师甲",
    designerUserId: null,
  };
  assert.equal(canDeliverDispatchOrder(legacyOrder, { id: "designer-1", username: "画师甲" }), true);
  assert.equal(canDeliverDispatchOrder(legacyOrder, { id: "designer-2", username: "画师乙" }), false);

  const deliveredOrder = { userId: "buyer-1", status: "delivered" };
  assert.equal(canConfirmDispatchOrder(deliveredOrder, "buyer-1"), true);
  assert.equal(canConfirmDispatchOrder(deliveredOrder, "buyer-2"), false);
  assert.equal(canConfirmDispatchOrder({ ...deliveredOrder, status: "completed" }, "buyer-1"), false);
});

test("rejects a stale transition after the order has already advanced", () => {
  const completedOrder = {
    userId: "buyer-1",
    status: "completed",
    designerName: "画师甲",
    designerUserId: "designer-1",
  };

  assert.equal(isDispatchTransitionAllowed(completedOrder, {
    status: "in_progress",
    designer: { id: "designer-1", username: "画师甲" },
  }), false);
  assert.equal(isDispatchTransitionAllowed(completedOrder, { status: "delivered", userId: "buyer-1" }), false);
});
