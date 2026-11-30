import assert from "node:assert/strict";
import test from "node:test";
import { createDispatchClaimQueue } from "./dispatchClaimQueue";

test("serializes preview claims so only the first designer can claim", async () => {
  const queue = createDispatchClaimQueue();
  let status = "pending_assignment";
  const claim = (designerId: string) => queue.run(async () => {
    if (status !== "pending_assignment") return false;
    await new Promise((resolve) => setTimeout(resolve, 5));
    status = `in_progress:${designerId}`;
    return true;
  });

  const results = await Promise.all([claim("designer-a"), claim("designer-b")]);
  assert.deepEqual(results, [true, false]);
  assert.equal(status, "in_progress:designer-a");
});
