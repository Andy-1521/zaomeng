import test from "node:test";
import assert from "node:assert/strict";
import { deliverySummary, nextDeliveryVersions } from "./dispatchDeliveryHistory";

const artist = { id: "d", username: "画师" };
const order = { status: "delivered", designerUserId: "d", designerName: "画师", comparisonImageUrl: "old", sourceFileKey: "private-old", deliveredAt: "2026-01-01T00:00:00Z" };
const update = { comparisonImageUrl: "new", sourceFileKey: null, clientId: "a" };

test("old initial delivery is preserved; retries and equal-time buyer replies stay ordered", () => {
  const versions = nextDeliveryVersions(order, [], artist, update, 2);
  assert.equal(versions.length, 2);
  const latest = versions[1];
  assert.equal(latest.designerId, "d");
  assert.equal(latest.sourceFileKey, "private-old");
  assert.deepEqual(nextDeliveryVersions(order, versions, artist, update, 3), []);
  assert.throws(() => nextDeliveryVersions(order, versions, artist, { ...update, comparisonImageUrl: "different" }, 2));
  const summary = deliverySummary(order, versions, 2);
  assert.equal(summary.revisionCount, 1);
  assert.equal(summary.revisionAwaitingReview, true);
  assert.deepEqual(summary.deliveryVersions.map(v => v.comparisonImageUrl), ["old", "new"]);
  assert.ok(!JSON.stringify(summary).includes("private-old"));
  assert.equal(deliverySummary(order, versions, 3).revisionAwaitingReview, false);
  assert.equal(deliverySummary({ ...order, status: "completed" }, versions, 2).revisionAwaitingReview, false);
  assert.equal(deliverySummary(order, [], 2).revisionCount, 0);
});

test("the first repair of a legacy received order preserves its original delivery", () => {
  const received = { ...order, status: "completed" };
  const versions = nextDeliveryVersions(received, [], artist, update, 1);
  assert.deepEqual(versions.map(row => [row.version, row.comparisonImageUrl]), [[0,"old"],[1,"new"]]);
  assert.equal(deliverySummary(received,versions,1).revisionAwaitingReview,false);
});

test("preview keeps chronological deliveries through concurrent retries and accepts follow-up requests", async () => {
  const { mkdir, mkdtemp, rm, writeFile } = await import("node:fs/promises");
  const { join } = await import("node:path");
  const { deliverPreviewDispatchOrder, listPreviewDispatchOrders, previewDeliverySummaries, updatePreviewDispatchOrder } = await import("./localPreviewDispatchOrders");
  const { previewRevisionConversation } = await import("./localPreviewRevisionMessages");
  const cwd = process.cwd();
  const dir = await mkdtemp(join(cwd, ".delivery-history-test-"));
  const buyer = { id: "buyer", username: "买家", isAdmin: false, isDesigner: false };
  const current = { ...order, status: "in_progress", reviewerId:"reviewer", userId: buyer.id, id: "order", orderNumber: "DP1", comparisonImageUrl: null, sourceFileKey: null, deliveredAt: null };
  try {
    process.chdir(dir);
    await mkdir(".cache");
    await writeFile(".cache/dispatch-orders-preview.json", JSON.stringify({orders:[current]}));
    const staff = {id:"reviewer", username:"审核", isReviewer:true, isAdmin:false, isDesigner:false};
    await assert.rejects(previewRevisionConversation("order", buyer, {description:"先问",attachments:[]}), /无法发送/);
    await assert.rejects(previewRevisionConversation("order", {...staff,id:"other"}, {description:"先问",attachments:[]}), /接手/);
    await previewRevisionConversation("order",staff,{description:"要保留边框吗",attachments:[]});
    const conversation = await previewRevisionConversation("order",buyer,{description:"保留边框",attachments:[]});
    assert.equal(conversation.canApply,false);
    assert.equal(conversation.messages.length,2);
    const initial = { comparisonImageUrl: "image-a", sourceFileKey: "private", clientId: "initial" };
    const commit = (data: typeof initial | typeof update) => deliverPreviewDispatchOrder("order", artist, data);
    await Promise.all([commit(initial), commit(initial)]);
    const summary = async () => (await previewDeliverySummaries((await listPreviewDispatchOrders())!)).get("order")!;
    assert.equal((await summary()).deliveryVersions.length, 1);
    assert.equal((await summary()).hasOrderConversation,true);
    const {previewPublishedVersions} = await import("./localPreviewDispatchOrders");
    assert.equal((await previewPublishedVersions("order"))[0].buyerMessages,0);
    await assert.rejects(commit(update), /状态/);
    await previewRevisionConversation("order", buyer, {description: "请改", attachments: []});
    await assert.rejects(commit(update), /内部工单/);
    assert.equal((await summary()).revisionAwaitingReview, false);
    await previewRevisionConversation("order", buyer, {description: "继续调整", attachments: []});
    const after = await summary();
    assert.equal(after.revisionCount, 0);
    assert.equal(after.revisionAwaitingReview, false);
    assert.deepEqual(after.deliveryVersions.map(v => v.comparisonImageUrl), ["image-a"]);
    assert.ok(!JSON.stringify(after).includes("private"));
    const [delivered] = (await listPreviewDispatchOrders())!;
    const versions = nextDeliveryVersions(delivered, [], artist, update, 2).map(version => ({...version, orderId: "order"}));
    await writeFile(".cache/dispatch-orders-preview.json", JSON.stringify({orders:[delivered], versions}));
    const confirm = (deliveryVersion: number) => updatePreviewDispatchOrder("order", {status:"completed"}, true,
      {status:"delivered",userId:buyer.id,deliveryVersion});
    assert.equal(await confirm(0), null);
    assert.equal((await confirm(1))?.status, "completed");
  } finally {
    process.chdir(cwd);
    await rm(dir, {recursive:true, force:true});
  }
});
