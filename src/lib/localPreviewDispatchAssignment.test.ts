import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import {
  assignPreviewDispatchArtist,
  listPreviewDispatchOrders,
  previewAfterSaleAssignmentIds,
  previewDispatchAssignmentMode,
  type PreviewDispatchOrder,
} from "./localPreviewDispatchOrders";

test("local preview keeps after-sale assignment separate and enforces assignment ownership", async () => {
  const original = process.cwd();
  const directory = await mkdtemp(join("/Users/andy/Documents/zaomeng/", ".dispatch-assignment-test-"));
  const databaseUrl = process.env.MYSQL_URL;
  try {
    delete process.env.MYSQL_URL;
    await mkdir(join(directory, ".cache"));
    process.chdir(directory);

    const users = [
      { id: "buyer", username: "买家", points: 100, isAdmin: false, isReviewer: false, isDesigner: false },
      { id: "reviewer", username: "审核员", points: 100, isAdmin: false, isReviewer: true, isDesigner: false },
      { id: "admin", username: "管理员", points: 100, isAdmin: true, isReviewer: false, isDesigner: false },
      { id: "artist-a", username: "画师甲", points: 100, isAdmin: false, isReviewer: false, isDesigner: true },
      { id: "artist-b", username: "画师乙", points: 100, isAdmin: false, isReviewer: false, isDesigner: true },
    ];
    const delivered = {
      id: "after-sale", orderNumber: "DP-after-sale", userId: "buyer", status: "delivered",
      reviewerId: null, designerUserId: "artist-a", designerName: "画师甲", assignmentVersion: 0,
    } as PreviewDispatchOrder;
    const ordinary = {
      id: "ordinary", orderNumber: "DP-ordinary", userId: "buyer", status: "in_progress",
      reviewerId: "reviewer", designerUserId: "artist-a", designerName: "画师甲", assignmentVersion: 0,
    } as PreviewDispatchOrder;
    const completedClosed = {
      id: "completed-closed", orderNumber: "DP-completed-closed", userId: "buyer", status: "completed",
      reviewerId: null, designerUserId: "artist-a", designerName: "画师甲", assignmentVersion: 0,
    } as PreviewDispatchOrder;
    const completedOpen = {
      id: "completed-open", orderNumber: "DP-completed-open", userId: "buyer", status: "completed",
      reviewerId: null, designerUserId: "artist-a", designerName: "画师甲", assignmentVersion: 0,
    } as PreviewDispatchOrder;
    await writeFile(join(directory, ".cache", "dev-users-preview.json"), JSON.stringify({ users }));
    await writeFile(join(directory, ".cache", "dispatch-orders-preview.json"), JSON.stringify({ orders: [delivered, ordinary, completedClosed, completedOpen] }));
    await writeFile(join(directory, ".cache", "dispatch-revision-messages-preview.json"), JSON.stringify({ messages: [
      { id: "buyer-ticket", orderId: delivered.id, senderId: "buyer", role: "buyer", text: "请修正边缘", attachments: [],
        createdAt: new Date().toISOString(), beforeDelivery: false, ticketNo: 1, ticketState: "open", clientId: null },
      { id: "closed-ticket", orderId: completedClosed.id, senderId: "buyer", role: "buyer", text: "已解决", attachments: [],
        createdAt: new Date().toISOString(), beforeDelivery: false, ticketNo: 1, ticketState: "resolved", clientId: null },
      { id: "open-completed-ticket", orderId: completedOpen.id, senderId: "buyer", role: "buyer", text: "还需调整", attachments: [],
        createdAt: new Date().toISOString(), beforeDelivery: false, ticketNo: 1, ticketState: "open", clientId: null },
    ] }));
    await writeFile(join(directory, ".cache", "support-tickets-preview.json"), JSON.stringify({ tickets: [] }));

    assert.deepEqual(await previewAfterSaleAssignmentIds([delivered, ordinary, completedClosed, completedOpen]), new Set([delivered.id, completedOpen.id]));
    assert.deepEqual(previewDispatchAssignmentMode(ordinary, false), { afterSaleOnly: false, canAssign: true });
    assert.deepEqual(previewDispatchAssignmentMode(delivered, false), { afterSaleOnly: false, canAssign: false });
    assert.deepEqual(previewDispatchAssignmentMode(delivered, true), { afterSaleOnly: true, canAssign: true });
    assert.deepEqual(previewDispatchAssignmentMode(completedClosed, false), { afterSaleOnly: false, canAssign: false });
    assert.deepEqual(previewDispatchAssignmentMode(completedOpen, true), { afterSaleOnly: true, canAssign: true });

    const reviewer = { id: "reviewer", username: "审核员", isAdmin: false, isReviewer: true, isDesigner: false };
    const admin = { id: "admin", username: "管理员", isAdmin: true, isReviewer: false, isDesigner: false };
    await assert.rejects(
      assignPreviewDispatchArtist(reviewer, {
        orderId: delivered.id, designerId: "artist-b", expectedDesignerId: "artist-a", expectedVersion: 0,
        expectedStatus: "delivered", afterSaleRevision: null,
      }),
      (error: unknown) => error instanceof Error && "status" in error && error.status === 403,
    );

    await assert.rejects(assignPreviewDispatchArtist(admin, {
      orderId: delivered.id, designerId: "artist-b", expectedDesignerId: "artist-a", expectedVersion: 0,
      expectedStatus: "delivered", afterSaleRevision: null, claimReview: true,
    }), {status:403});
    await assignPreviewDispatchArtist(admin, {
      orderId: delivered.id, designerId: "artist-b", expectedDesignerId: "artist-a", expectedVersion: 0,
      expectedStatus: "delivered", afterSaleRevision: null,
    });
    const afterSaleOrder = (await listPreviewDispatchOrders())?.find(order => order.id === delivered.id);
    assert.equal(afterSaleOrder?.designerUserId, "artist-a");
    assert.equal(afterSaleOrder?.reviewerId, null);
    assert.equal(afterSaleOrder?.afterSalePreference?.artistId, "artist-b");
    assert.ok(afterSaleOrder?.afterSalePreference?.revision);

    await assert.rejects(
      assignPreviewDispatchArtist(admin, {
        orderId: delivered.id, designerId: "artist-b", expectedDesignerId: "artist-a", expectedVersion: 0,
        expectedStatus: "delivered", afterSaleRevision: null,
      }),
      (error: unknown) => error instanceof Error && "status" in error && error.status === 409,
    );
    await assignPreviewDispatchArtist(admin, {
      orderId: ordinary.id, designerId: "artist-b", expectedDesignerId: "artist-a", expectedVersion: 0,
      expectedStatus: "in_progress",
    });
    assert.equal((await listPreviewDispatchOrders())?.find(order => order.id === ordinary.id)?.designerUserId, "artist-b");
    assert.equal((await listPreviewDispatchOrders())?.find(order => order.id === ordinary.id)?.reviewerId, reviewer.id);
  } finally {
    process.chdir(original);
    if (databaseUrl !== undefined) process.env.MYSQL_URL = databaseUrl;
    await rm(directory, { recursive: true, force: true });
  }
});
