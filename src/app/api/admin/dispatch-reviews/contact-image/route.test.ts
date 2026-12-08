import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { NextRequest } from "next/server";
import { createAuthCookieValue } from "@/lib/serverAuth";
import { MAX_DISPATCH_REVISION_ATTACHMENT_SIZE } from "@/lib/dispatchRevision";

test("contact image reads the displayed issue from the assigned reviewer's current version", async t => {
  Object.assign(process.env, {
    ALIYUN_OSS_ACCESS_KEY_ID: "fixture", ALIYUN_OSS_ACCESS_KEY_SECRET: "fixture",
    ALIYUN_OSS_REGION: "oss-cn-hangzhou", ALIYUN_OSS_BUCKET: "dispatch-fixture",
  });
  const { GET } = await import("./route");
  const { dispatchAutomation } = await import("@/storage/database/dispatchAutomation");
  const { userManager } = await import("@/storage/database/userManager");
  const job = randomUUID();
  const key = `dispatch-review/${job}/comparison-${randomUUID()}.png`;
  const otherKey = key.replace(job, randomUUID());
  const points = [null, { text: "请确认线条" }, { text: "局部纹理", key }, { text: "其它订单", key: otherKey }];
  const row = { reviewerId: "owner", version: 2, status: "review", checks: null,
    issue: { images: [{ name: "无效", key: otherKey }, { name: "截图", key }] } };
  t.mock.method(dispatchAutomation, "get", async (id: string) => id === job ? row : null);
  t.mock.method(dispatchAutomation, "draftHistory", async (ids: string[]) => {
    assert.deepEqual(ids, [job]);
    return [
      { draft: { jobId: job, version: 1, checks: { reviewPoints: [] } } },
      { draft: { jobId: job, version: 2, checks: { reviewPoints: points } } },
    ];
  });
  t.mock.method(userManager, "getUserById", async (id: string) => ({
    id, isActive: true, isReviewer: ["owner", "colleague"].includes(id), isAdmin: id === "admin",
  }));
  const bytes = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aKnsAAAAASUVORK5CYII=", "base64");
  let upstream = () => new Response(bytes, { headers: { "Content-Type": "image/png" } });
  const downloads = t.mock.method(globalThis, "fetch", async (url: string) => {
    assert.equal(new URL(url).pathname, "/" + key);
    return upstream();
  });

  function get(user: string, search = "version=2&source=draft&index=1") {
    const request = new NextRequest("https://example.test/api/admin/dispatch-reviews/contact-image?job=" + job + "&" + search);
    if (user) request.cookies.set("user", createAuthCookieValue({ id: user }));
    return GET(request);
  }

  assert.equal((await get("")).status, 401);
  assert.equal((await get("buyer")).status, 403);
  assert.equal((await get("colleague")).status, 403);
  assert.equal((await get("owner", "version=1&source=draft&index=1")).status, 409);
  assert.equal((await get("owner", "version=2&source=issue&index=0")).status, 409);
  assert.equal((await get("owner", "source=draft&index=1")).status, 400);
  assert.equal((await get("owner", "version=2&source=draft&index=0")).status, 404);
  assert.equal((await get("owner", "version=2&source=draft&index=2")).status, 404);
  assert.equal(downloads.mock.callCount(), 0);
  for (const id of ["owner", "admin"]) {
    const response = await get(id);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("Content-Type"), "image/png");
    assert.equal(response.headers.get("Cache-Control"), "private, no-store");
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes);
  }
  row.status = "failed";
  assert.equal((await get("owner")).status, 409);
  const issue = () => get("owner", "version=2&source=issue&index=0");
  assert.deepEqual(Buffer.from(await (await issue()).arrayBuffer()), bytes);
  assert.equal(downloads.mock.callCount(), 3);
  upstream = () => new Response(null, { headers: { "Content-Length": String(MAX_DISPATCH_REVISION_ATTACHMENT_SIZE + 1) } });
  assert.equal((await issue()).status, 413);
  upstream = () => new Response(new Uint8Array(MAX_DISPATCH_REVISION_ATTACHMENT_SIZE + 1));
  assert.equal((await issue()).status, 413);
  upstream = () => new Response(null, { status: 404 });
  assert.equal((await issue()).status, 404);
});
