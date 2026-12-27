import test from "node:test";
import assert from "node:assert/strict";
import { deliverySummary, nextDeliveryVersions } from "./dispatchDeliveryHistory";

const artist = { id: "d", username: "画师" };
const order = { status: "delivered", designerUserId: "d", designerName: "画师", comparisonImageUrl: "old", sourceFileKey: "private-old", deliveredAt: "2026-01-01T00:00:00Z" };
const update = { comparisonImageUrl: "new", sourceFileKey: null, clientId: "a" };

test('a selected PSD template requires both initial files, without breaking legacy or partial revisions', () => {
  const initial = {...order,status:'in_progress',comparisonImageUrl:null,sourceFileKey:null,deliveredAt:null};
  const source = {comparisonImageUrl:null,sourceFileKey:'new.psd',clientId:'b'};
  for (const materialTemplate of [{id:'format-preset'}, {key:'buyer/custom.psd',name:'自定义.psd'}]) {
    const current = {...initial,materialTemplate};
    for (const single of [update,source]) {
      assert.throws(() => nextDeliveryVersions(current,[],artist,single,0), /效果图和分层 PSD/);
      const revision = nextDeliveryVersions({...order,materialTemplate},[],artist,single,1).at(-1)!;
      assert.equal(revision.comparisonImageUrl,single.comparisonImageUrl ?? order.comparisonImageUrl);
      assert.equal(revision.sourceFileKey,single.sourceFileKey ?? order.sourceFileKey);
    }
    const [first] = nextDeliveryVersions(current,[],artist,{...update,sourceFileKey:source.sourceFileKey},0);
    assert.equal(first.comparisonImageUrl,update.comparisonImageUrl);
    assert.equal(first.sourceFileKey,source.sourceFileKey);
  }
  for (const materialTemplate of [undefined,null,{none:true as const}]) {
    for (const single of [update,source]) assert.equal(nextDeliveryVersions({...initial,materialTemplate},[],artist,single,0).length,1);
  }
  assert.equal(nextDeliveryVersions({...initial,materialTemplate:{imageOnly:true}},[],artist,update,0)[0].sourceFileKey,null);
});

test('image-only delivery cannot upload or carry forward a source file', () => {
  const imageOnly = {...order, materialTemplate:{imageOnly:true as const}};
  const [old,repair] = nextDeliveryVersions(imageOnly, [], artist, update, 1);
  assert.equal(old.sourceFileKey, 'private-old');
  assert.equal(repair.sourceFileKey, null);
  assert.throws(() => nextDeliveryVersions(imageOnly, [], artist, {...update,sourceFileKey:'new.psd'}, 1), /只交付成稿/);
  assert.throws(() => nextDeliveryVersions(imageOnly, [], artist, {...update,comparisonImageUrl:null}, 1), /只交付成稿/);
});

test("each delivery uses its own approved finish and falls back only to the original order", () => {
  const [first, repair] = nextDeliveryVersions(order, [], artist, update, 2);
  const history = [first, { ...repair, revisionHollow: false }, { ...repair, version: 2, revisionHollow: true },
    { ...repair, version: 3, revisionHollow: null }];
  for (const hollow of [true, false]) {
    const summary = deliverySummary({ ...order, hollow }, history, 2);
    assert.deepEqual(summary.deliveryVersions.map(row => row.hollow), [hollow, false, true, hollow]);
    assert.equal(deliverySummary({ ...order, hollow }, [], 2).deliveryVersions[0].hollow, hollow);
  }
});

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
    const staff = {id:"admin", username:"审核", isReviewer:false, isAdmin:true, isDesigner:false};
    const opened=await previewRevisionConversation("order", buyer, {description:"先问",attachments:[]});
    assert.equal(opened.messages[0].beforeDelivery,true);
    assert.equal(opened.messages[0].ticketNo,undefined);
    await assert.rejects(previewRevisionConversation("order", buyer, {description:"提前售后",attachments:[],newTicket:true}), /交付后/);
    await assert.rejects(previewRevisionConversation("order", {...staff,id:"reviewer",isReviewer:true,isAdmin:false}, {description:"先问",attachments:[]}), {status:403});
    await previewRevisionConversation("order",staff,{description:"要保留边框吗",attachments:[]});
    const conversation = await previewRevisionConversation("order",buyer,{description:"保留边框",attachments:[]});
    assert.equal(conversation.canApply,false);
    assert.deepEqual(conversation.messages.map(m=>m.text),['先问','要保留边框吗','保留边框']);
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
