import assert from "node:assert/strict";
import test from "node:test";
import { canAccessDispatchView, canDeliverDispatchOrders, canReviewDispatchOrders, dispatchDeliveryAccess, dispatchWorkLinks, dispatchLandingView, getHallStatus, hallStatuses, isAssignedDispatchArtist, isDispatchHallOrder } from "./dispatchPermissions";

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

const artist = { id: "artist-1", username: "小白", isDesigner: true };
const admin = { id: "admin-1", username: "管理员", isAdmin: true };

test("the designer hall combines pending orders with this artist's assignments only", () => {
  assert.equal(isDispatchHallOrder({ status: "pending_assignment" }, artist), true);
  assert.equal(isDispatchHallOrder({ status: "pending_assignment" }, { ...artist, isDesigner: false }), false);
  for (const status of ["in_progress", "delivered", "completed", "cancelled"]) {
    assert.equal(isDispatchHallOrder({ status }, artist), false);
    assert.equal(isDispatchHallOrder({ status, designerUserId: artist.id }, artist), true);
    assert.equal(isDispatchHallOrder({ status, designerName: artist.username }, artist), true);
    const reassigned = { status, designerUserId: "other", designerName: artist.username };
    assert.equal(isDispatchHallOrder(reassigned, artist), false);
    assert.equal(isDispatchHallOrder(reassigned, admin), true);
  }
});

test("artist actions require a work role and honor IDs ahead of legacy names", () => {
  for (const actor of [artist, admin]) {
    assert.equal(isAssignedDispatchArtist({ designerUserId: actor.id, designerName: "旧名" }, actor), true);
    assert.equal(isAssignedDispatchArtist({ designerUserId: null, designerName: actor.username }, actor), true);
    assert.equal(isAssignedDispatchArtist({ designerUserId: "", designerName: actor.username }, actor), true);
    assert.equal(isAssignedDispatchArtist({ designerUserId: "other", designerName: actor.username }, actor), false);
    assert.equal(isAssignedDispatchArtist({}, actor), false);
  }
  assert.equal(isAssignedDispatchArtist({ designerUserId: artist.id }, { ...artist, isDesigner: false }), false);
  const order = { status: "delivered", designerUserId: artist.id, userId: admin.id };
  assert.equal(dispatchDeliveryAccess(order, admin), "preview");
  assert.equal(dispatchDeliveryAccess(order, artist), "original");
  assert.equal(dispatchDeliveryAccess({ ...order, designerUserId: "other", designerName: artist.username }, artist), null);
});

test("both hall roles default to all and can filter by ordinary order states", () => {
  for (const staff of [true, false]) {
    assert.equal(getHallStatus(staff, null), "all");
    assert.equal(getHallStatus(staff, "unknown"), "all");
    for (const status of hallStatuses) assert.equal(getHallStatus(staff, status), status);
  }
});

test("a suspended reviewer remains a buyer without hall or review permissions", () => {
  const reviewer = {isAdmin:false, isReviewer:true, isDesigner:false};
  assert.equal(canAccessDispatchView(reviewer, "hall"), false);
  assert.equal(canReviewDispatchOrders(reviewer), false);
  assert.equal(canReviewDispatchOrders({isAdmin:true}), true);
  assert.equal(canAccessDispatchView(reviewer, "mine"), true);
  assert.equal(canAccessDispatchView(reviewer, "accepted"), false);
  assert.equal(canDeliverDispatchOrders(reviewer), false);
});

test("only administrators have a separate review workbench", () => {
  for (const role of [{}, {isDesigner:true}, {isReviewer:true}, {isDesigner:true,isReviewer:true}]) {
    const hall = role.isDesigner;
    assert.equal(dispatchLandingView(role), hall ? "hall" : "mine");
    assert.equal(dispatchLandingView(role, new URLSearchParams('view=hall&status=artwork')), hall ? 'hall' : 'mine');
    assert.deepEqual(dispatchWorkLinks(role), [{ href: hall ? "/dispatch?view=hall" : "/dispatch?view=mine", label: "临摹画图" }]);
  }
  assert.deepEqual(dispatchWorkLinks(admin), [{href:'/dispatch?view=mine', label:'临摹画图'}, {href:'/dispatch?view=hall', label:'审核工作台'}]);
});

test('admin personal orders and publishing stay separate from staff links', () => {
  for (const role of [admin, {...admin,isDesigner:true}]) {
    for (const query of ['', 'view=mine&order=id&chat=1', 'view=hall&batch=1', 'view=hall&compose=1', 'view=mine&group=review']) {
      assert.equal(dispatchLandingView(role, new URLSearchParams(query)), 'mine');
    }
    for (const query of ['view=hall', 'view=accepted&order=id','view=hall&status=reply','panel=reviews&job=id']) {
      assert.equal(dispatchLandingView(role, new URLSearchParams(query)), 'hall');
    }
  }
});
