import assert from "node:assert/strict";
import test from "node:test";
import { NextRequest } from "next/server";
import { writePsdBuffer } from "market-ag-psd";
import sharp from "sharp";
import { createAuthCookieValue } from "@/lib/serverAuth";

test("order participants can inspect the delivered PSD and only the unconfirmed buyer receives a protected preview", async t => {
  Object.assign(process.env, {
    ALIYUN_OSS_ACCESS_KEY_ID: "fixture", ALIYUN_OSS_ACCESS_KEY_SECRET: "fixture",
    ALIYUN_OSS_REGION: "oss-cn-hangzhou", ALIYUN_OSS_BUCKET: "dispatch-fixture",
  });
  const { GET } = await import("./route");
  const { dispatchOrderManager } = await import("@/storage/database/dispatchOrderManager");
  const { userManager } = await import("@/storage/database/userManager");
  const manualKey = "dispatch-source/designer/final.psd";
  const approvedKey = "dispatch-review/2b5dbcda-e148-491d-9803-c6b319666912/psd-fdfd4e90-fac5-4b5d-bf66-b99c1b354cdc.psd";
  const order = { userId: "buyer", designerUserId: "artist", status: "delivered", sourceFileKey: manualKey };
  t.mock.method(userManager, "getUserById", async (id: string) => ({ id, isActive: true, isAdmin: id === "staff", isReviewer: id === "reviewer", isDesigner: id === "artist" || id === "designer" }));
  t.mock.method(dispatchOrderManager, "getById", async (id: string) => id === "order" ? order : null);
  t.mock.method(dispatchOrderManager, "deliverySources", async () => []);
  const pixel = { width: 600, height: 300, data: new Uint8ClampedArray(600 * 300 * 4).fill(255) };
  const reads: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: string) => {
    const key = new URL(url).pathname.slice(1);
    reads.push(key);
    const bytes = writePsdBuffer({ width: pixel.width, height: pixel.height, imageData: pixel, children: [
      { name: key === manualKey ? "人工交付" : "审核通过", imageData: pixel },
    ] });
    return new Response(new Uint8Array(bytes));
  });
  function preview(id: string, query = "", orderId = "order") {
    const req = new NextRequest("https://example.test/test" + query);
    if (id) req.cookies.set("user", createAuthCookieValue({ id }));
    return GET(req, { params: Promise.resolve({ id: orderId }) });
  }
  assert.equal((await preview("")).status, 401);
  assert.equal((await preview("buyer", "", "missing")).status, 404);
  for (const id of ["other", "designer"]) {
    assert.equal((await preview(id, "?layer=0")).status, 404);
  }
  for (const status of ["pending_assignment", "in_progress", "cancelled"]) {
    order.status = status;
    assert.equal((await preview("buyer")).status, 404);
  }
  order.status = "delivered";
  order.sourceFileKey = "";
  assert.equal((await preview("buyer")).status, 404);
  assert.deepEqual(reads, []);
  for (const [status, key, name] of [["delivered", manualKey, "人工交付"], ["completed", approvedKey, "审核通过"]]) {
    Object.assign(order, { status, sourceFileKey: key });
    const info = await preview("buyer", "?version=0&key=private-old.psd");
    assert.equal(info.status, 200);
    const body = await info.json();
    assert.equal(body.layers[0].name, name);
    assert.doesNotMatch(JSON.stringify(body), /dispatch-source|dispatch-review|Signature=/);
    for (const layer of [0, body.layers[0].id]) {
      const image = await preview("buyer", "?layer=" + layer);
      assert.equal(image.headers.get("cache-control"), "private, no-store");
      assert.equal(image.headers.get("content-type"), "image/webp");
      const bitmap = sharp(Buffer.from(await image.arrayBuffer()));
      const metadata = await bitmap.metadata();
      assert.equal(metadata.format, "webp");
      assert.equal(metadata.width, status === "delivered" ? 360 : pixel.width);
      const channel = (await bitmap.stats()).channels[0];
      assert.equal(channel.max - channel.min > 20, status === "delivered");
    }
    for (const id of ["staff", "reviewer", "artist"]) {
      const image = await preview(id, "?layer=0");
      assert.equal(image.status, 200);
      assert.equal((await sharp(Buffer.from(await image.arrayBuffer())).metadata()).width, pixel.width);
    }
    assert.equal((await preview("buyer", "?layer=-1")).status, 400);
    assert.equal((await preview("buyer", "?layer=999")).status, 404);
  }
  t.mock.method(dispatchOrderManager, "deliverySources", async () => [
    {version:0,sourceFileKey:manualKey},{version:1,sourceFileKey:approvedKey},{version:2,sourceFileKey:null},
  ]);
  assert.equal((await (await preview("buyer","?version=0")).json()).layers[0].name,"人工交付");
  assert.equal((await (await preview("buyer","?version=1")).json()).layers[0].name,"审核通过");
  for (const version of [2,3]) assert.equal((await preview("buyer","?version="+version)).status,404);
  assert.equal((await preview("buyer","?version=bad")).status,400);
  assert.deepEqual(reads, [manualKey, approvedKey, manualKey, approvedKey]);

  const { GET: marketPreview } = await import("@/app/api/market/psd-preview/route");
  const { marketManager } = await import("@/storage/database/marketManager");
  let status = "approved";
  let source = "dispatch-market-file:" + approvedKey;
  t.mock.method(marketManager, "getItemById", async (_id: string, viewer: string) => ({
    status, sellerId: "artist", purchased: viewer === "buyer", psdUrl: source
  }));
  async function listing(viewer: string, query = "") {
    const req = new NextRequest("https://example.test/api/market/psd-preview?id=art" + query);
    if (viewer) req.cookies.set("user", createAuthCookieValue({ id: viewer }));
    return marketPreview(req);
  }
  assert.equal((await listing("")).status, 401);
  assert.deepEqual(await (await listing("other")).json(), await (await preview("buyer", "?version=1")).json());
  const original = Buffer.from(await (await preview("buyer","?version=1&layer=1")).arrayBuffer());
  assert.deepEqual(Buffer.from(await (await listing("buyer", "&layer=1")).arrayBuffer()), original);
  const protectedLayer = sharp(Buffer.from(await (await listing("other", "&layer=1")).arrayBuffer()));
  assert.equal((await protectedLayer.metadata()).width,360);
  const protectedStats = (await protectedLayer.stats()).channels[0];
  assert.ok(protectedStats.max > protectedStats.min);
  status = "pending";
  assert.equal((await listing("other","&layer=1")).status, 404);
  assert.equal((await listing("staff")).status, 200);
  source = "https://dispatch-fixture.oss-cn-hangzhou.aliyuncs.com/market/psd/upload.psd";
  assert.equal((await listing("artist")).status, 200);
  assert.equal(reads.at(-1), "market/psd/upload.psd");
});
