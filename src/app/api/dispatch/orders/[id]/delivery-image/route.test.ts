import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { NextRequest } from "next/server";
import sharp from "sharp";
import { createAuthCookieValue } from "@/lib/serverAuth";

test("delivery history, admin original access, receipt and general downloads use order permissions", async t => {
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
  const pixels = await sharp({ create: { width: 1500, height: 900, channels: 4, background: "#777777" } })
    .extend({ top: 50, bottom: 50, background: "#00000000" }).png().toBuffer();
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
  assert.equal((await source(request("reviewer","?version=0"),ctx)).status,404);
  const firstSource = await source(request("staff","?version=0"),ctx);
  assert.equal(new URL(firstSource.headers.get("location")!).pathname,"/dispatch-source/artist/first.psd");
  assert.equal((await source(request("buyer","?version=0"),ctx)).status,403);
  assert.equal((await source(request("staff","?version=1"),ctx)).status,404);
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
    const { data, info } = await sharp(bytes).raw().toBuffer({ resolveWithObject: true });
    assert.equal(info.channels, 4, "the protected buyer preview must preserve the hollow backing");
    assert.ok(data.some((value, index) => index % 4 === 3 && value === 0));
    const ink = await sharp(bytes).extract({ left: 0, top: 100, width: 960, height: 440 }).png().toBuffer();
    const stats = await sharp(ink).stats();
    assert.ok(stats.channels[0].max - stats.channels[0].min > 50, "the artwork remains watermarked");
    assert.equal((await route(request("reviewer", "?version=0&download=1"), ctx)).status, 404);
    for (const id of ["staff", "artist"]) {
      const preview = await route(request(id, "?version=0&preview=1"), ctx);
      assert.equal(preview.status, 307);
      assert.match(new URL(preview.headers.get("location")!).searchParams.get("x-oss-process") ?? "", /w_960,h_960/);
      assert.equal((await route(request(id, "?version=0&download=1"), ctx)).status, 307);
    }
    assert.equal((await route(request("other-artist", "?version=0&download=1"), ctx)).status, 404);
  }
  assert.deepEqual(reads, ["/dispatch-comparisons/artist/old.png", "/dispatch-review/job/effect.png"]);
  await t.test("legacy comparison exposes only the three matching backing previews", async child => {
    const jobId = randomUUID();
    const key = () => `dispatch-review/${jobId}/comparison-${randomUUID()}.jpg`;
    const panels = ["#ed007d", "#00be88", "#2443df"];
    const sheet = {jobId, key:key(), width:900, height:1800};
    const lookup = child.mock.method(dispatchAutomation, "approvedBackings", async (id:string, version:number) =>
      id === "order" && version === 1 ? sheet : null);
    const get = (user:string, query = "") => approved(request(user, "?version=1&backings=1" + query), ctx);
    assert.equal((await get("other")).status, 404);
    assert.equal((await get("buyer", "&download=1")).status, 403);
    assert.equal(lookup.mock.callCount(), 0);
    assert.equal((await approved(request("buyer", "?version=0&backings=1"), ctx)).status, 204);
    const board = (colors:string[], gutter = "#ffffff", height = 1200) => sharp({create:{width:2848, height, channels:3, background:gutter}})
      .composite(["#121212", ...colors].map((background,i) => ({
        input:{create:{width:i === 0 ? 1000 : 600, height, channels:3 as const, background}},
        left:i === 0 ? 0 : 1016 + (i - 1) * 616, top:0,
      }))).jpeg({quality:93,chromaSubsampling:"4:4:4"}).toBuffer();
    let input = await board(panels);
    const fetchSheet = child.mock.method(globalThis, "fetch", async () => new Response(new Uint8Array(input)));
    for (const user of ["buyer", "staff", "buyer"]) {
      const response = await get(user);
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("cache-control"), "private, no-store");
      const form = await response.formData();
      assert.deepEqual([...form.keys()], ["pink", "green", "blue"]);
      for (const [i, file] of [...form.values()].entries()) {
        assert.ok(file instanceof Blob && file.type === "image/webp");
        const image = sharp(Buffer.from(await file.arrayBuffer()));
        const meta = await image.metadata();
        assert.deepEqual([meta.format, meta.width, meta.height], ["webp",480,960]);
        const {channels} = await image.stats();
        const expected = Buffer.from(panels[i].slice(1), "hex");
        assert.ok(expected.every((value, c) => Math.abs(channels[c].mean - value) < 12));
        assert.equal(channels.some(channel => channel.max - channel.min > 40), user === "buyer");
      }
    }
    assert.equal(fetchSheet.mock.callCount(), 2, "cache hits do not fetch again or mix watermarked and original previews");
    for (input of [await board(panels, "#999999"), await board([...panels].reverse()), await board(panels, "#fff", 1350)]) {
      sheet.key = key();
      assert.equal((await get("buyer")).status, 204);
    }
    sheet.key = `dispatch-review/${randomUUID()}/comparison-${randomUUID()}.jpg`;
    assert.equal((await get("buyer")).status, 204);
    assert.equal(fetchSheet.mock.callCount(), 5);

    // Pillow fits each image separately, then centers the three equal panels on the tallest row.
    const edge = Buffer.from(Array.from({length: 1000 * 8 * 3}, (_, i) => i * 173 % 256));
    const wideBoard = (first: number, height: number, top: number) => sharp({create:{width:first + 3048, height, channels:3, background:"#fff"}})
      .composite([... ["#121212", ...panels].map((background,i) => ({
        input:{create:{width:i === 0 ? first : 1000, height:i === 0 ? height : 562, channels:3 as const, background}},
        left:i === 0 ? 0 : first + 16 + (i - 1) * 1016, top:i === 0 ? 0 : top,
      })), {input:edge, raw:{width:1000,height:8,channels:3}, left:first+16, top}]).jpeg({quality:93,chromaSubsampling:"4:4:4"}).toBuffer();
    // 562.5 rounds to 562 in Pillow. Test both a portrait source and a shorter landscape board.
    Object.assign(sheet, {width:1600,height:900});
    for (const [first, height, top] of [[600,1200,319],[1000,751,94],[1000,562,0]]) {
      sheet.key = key();
      input = await wideBoard(first,height,top);
      const result = await get("staff");
      assert.equal(result.status,200);
      const form = await result.formData();
      for (const [i,name] of ["pink","green","blue"].entries()) {
        const file = form.get(name);
        assert.ok(file instanceof Blob);
        const image = sharp(Buffer.from(await file.arrayBuffer()));
        const meta = await image.metadata();
        assert.deepEqual([meta.width,meta.height],[960,540]);
        const {channels} = await image.stats();
        assert.ok(Buffer.from(panels[i].slice(1),"hex").every((v,c) => Math.abs(channels[c].mean-v) < 5));
      }
    }
    for (const [first, height, top] of [[600,800,119],[1000,1201,319],[600,1200,0],[1000,751,132],[1000,751,95]]) {
      sheet.key = key();
      input = await wideBoard(first,height,top);
      assert.equal((await get("buyer")).status,204);
    }
  });
  assert.equal((await manual(request("buyer", "?version=99"), ctx)).status, 404);
  assert.equal((await source(request("buyer", ""), ctx)).status, 403);
  for (const key of ["dispatch-comparisons/artist/old.png", "dispatch-review/job/effect.png", "dispatch-source/artist/a.psd"]) {
    const req = request("buyer", "?url=" + encodeURIComponent(host + key));
    assert.equal((await sign(req)).status, 400);
    assert.equal((await download(req)).status, 403);
  }
  for (const id of ["staff", "artist"]) {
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
