import assert from "node:assert/strict";
import test from "node:test";
import { NextRequest } from "next/server";
import sharp from "sharp";
import { createAuthCookieValue } from "@/lib/serverAuth";

test("delivery history, reviewer original access, receipt and general downloads use order permissions", async t => {
  Object.assign(process.env, {
    ALIYUN_OSS_ACCESS_KEY_ID: "fixture", ALIYUN_OSS_ACCESS_KEY_SECRET: "fixture",
    ALIYUN_OSS_REGION: "oss-cn-hangzhou", ALIYUN_OSS_BUCKET: "dispatch-fixture",
  });
  const { GET: manual } = await import("./route");
  const { GET: approved } = await import("../approved-effect/route");
  const { GET: source } = await import("../source/route");
  const { GET: sign } = await import("@/app/api/image/download-url/route");
  const { GET: download } = await import("@/app/api/image/download/route");
  const { deliveryPreviewFields } = await import("@/lib/dispatchDeliveryPreview");
  const { dispatchAutomation } = await import("@/storage/database/dispatchAutomation");
  const { dispatchOrderManager } = await import("@/storage/database/dispatchOrderManager");
  const { userManager } = await import("@/storage/database/userManager");
  const host = "https://dispatch-fixture.oss-cn-hangzhou.aliyuncs.com/";
  const old = host + "dispatch-comparisons/artist/old.png?Signature=fixture";
  const latest = host + "dispatch-comparisons/artist/latest.png?Signature=fixture";
  const order = { id: "order", userId: "buyer", status: "delivered", comparisonImageUrl: latest, designerUserId: "artist" as string | null, designerName: "画师", sourceFileKey: "dispatch-source/artist/a.psd", title: "样稿" };
  const versions = [old, latest, latest].map((comparisonImageUrl, version) => ({ comparisonImageUrl, version, deliveredAt: null }));
  const fields = deliveryPreviewFields(order, { revisionCount: 2, deliveryVersions: versions });
  assert.doesNotMatch(JSON.stringify(fields), /Signature|aliyuncs|dispatch-comparisons/);
  assert.equal(fields.comparisonImageUrl, "/api/dispatch/orders/order/delivery-image?version=1");
  assert.equal(fields.deliveryVersions![2].comparisonImageUrl, fields.comparisonImageUrl);
  t.mock.method(userManager, "getUserById", async (id: string) => ({ id, isActive: true, username: "画师", isAdmin: id === "staff" || id === "buyer", isReviewer: id === "reviewer", isDesigner: id === "artist" || id === "other-artist" }));
  t.mock.method(dispatchOrderManager, "getById", async () => order);
  t.mock.method(dispatchOrderManager, "deliveryImages", async () => versions);
  t.mock.method(dispatchAutomation, "approvedEffect", async () => ({ ...order, effectKey: "dispatch-review/job/effect.png" }));
  const pixels = await sharp({ create: { width: 1500, height: 1000, channels: 3, background: "#777777" } }).png().toBuffer();
  const reads: string[] = [];
  t.mock.method(globalThis, "fetch", async (input: string) => {
    reads.push(new URL(input).pathname);
    return new Response(new Uint8Array(pixels));
  });
  function request(id: string, search: string) {
    const req = new NextRequest("https://fixture.test/" + search);
    if (id) req.cookies.set("user", createAuthCookieValue({ id }));
    return req;
  }
  const ctx = { params: Promise.resolve({ id: "order" }) };
  t.mock.method(dispatchOrderManager,"deliverySources",async()=>[{version:0,sourceFileKey:"dispatch-source/artist/first.psd"}]);
  const firstSource = await source(request("reviewer","?version=0"),ctx);
  assert.equal(new URL(firstSource.headers.get("location")!).pathname,"/dispatch-source/artist/first.psd");
  assert.equal((await source(request("buyer","?version=0"),ctx)).status,403);
  assert.equal((await source(request("reviewer","?version=1"),ctx)).status,404);
  for (const route of [manual, approved]) {
    assert.equal((await route(request("", "?version=0"), ctx)).status, 401);
    assert.equal((await route(request("other", "?version=0"), ctx)).status, 404);
    assert.equal((await route(request("buyer", "?version=0&download=1"), ctx)).status, 403);
    const res = await route(request("buyer", "?version=0&preview=1"), ctx);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("location"), null);
    assert.equal(res.headers.get("cache-control"), "private, no-store");
    const bytes = Buffer.from(await res.arrayBuffer());
    const meta = await sharp(bytes).metadata();
    assert.deepEqual([meta.format, meta.width, meta.height], ["webp", 960, 640]);
    const stats = await sharp(bytes).stats();
    assert.ok(stats.channels[0].max - stats.channels[0].min > 50);
    for (const id of ["staff", "reviewer", "artist"]) {
      const preview = await route(request(id, "?version=0&preview=1"), ctx);
      assert.equal(preview.status, 307);
      assert.match(new URL(preview.headers.get("location")!).searchParams.get("x-oss-process") ?? "", /w_960,h_960/);
      assert.equal((await route(request(id, "?version=0&download=1"), ctx)).status, 307);
    }
    assert.equal((await route(request("other-artist", "?version=0&download=1"), ctx)).status, 404);
  }
  assert.deepEqual(reads, ["/dispatch-comparisons/artist/old.png", "/dispatch-review/job/effect.png"]);
  assert.equal((await manual(request("buyer", "?version=99"), ctx)).status, 404);
  assert.equal((await source(request("buyer", ""), ctx)).status, 403);
  for (const key of ["dispatch-comparisons/artist/old.png", "dispatch-review/job/effect.png", "dispatch-source/artist/a.psd"]) {
    const req = request("buyer", "?url=" + encodeURIComponent(host + key));
    assert.equal((await sign(req)).status, 400);
    assert.equal((await download(req)).status, 403);
  }
  for (const id of ["staff", "reviewer", "artist"]) {
    const response = await source(request(id, ""), ctx);
    assert.equal(response.status, 307);
    assert.match(response.headers.get("location")!, /dispatch-source\/artist\/a.psd/);
  }
  assert.equal((await source(request("other-artist", ""), ctx)).status, 404);
  order.designerUserId = null;
  assert.equal((await source(request("artist", ""), ctx)).status, 307);
  assert.equal((await source(request("other", ""), ctx)).status, 404);
  order.status = "completed";
  for (const route of [manual, approved]) {
    const res = await route(request("buyer", "?version=1&download=1"), ctx);
    assert.equal(res.status, 307);
    assert.match(res.headers.get("location")!, /response-content-disposition/);
  }
  assert.equal((await source(request("buyer", ""), ctx)).status, 307);
});
