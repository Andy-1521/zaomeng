import assert from "node:assert/strict";
import test from "node:test";
import { getDispatchClaimError } from "./dispatchClaim";

test("allows another user to claim a waiting dispatch", () => {
  assert.equal(getDispatchClaimError({ userId: "buyer-1", status: "pending_assignment" }, "designer-1"), null);
});

test("prevents the publisher from claiming their own dispatch", () => {
  assert.equal(getDispatchClaimError({ userId: "buyer-1", status: "pending_assignment" }, "buyer-1"), "不能接自己发布的需求");
});

test("prevents claiming a dispatch that is no longer waiting", () => {
  assert.equal(getDispatchClaimError({ userId: "buyer-1", status: "in_progress" }, "designer-1"), "该需求已被其他设计师接单");
});
