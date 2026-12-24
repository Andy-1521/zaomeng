import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { NextRequest } from "next/server";
import { createAuthCookieValue } from "./serverAuth";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { normalizeDispatchRevisionSubmission } from "./dispatchRevision";
import { revisionConversation } from "./dispatchRevisionConversation";
import * as route from "@/app/api/dispatch/orders/[id]/revision/route";

test("order revision API persists private conversations, atomically retries sends and imports legacy messages", async () => {
  const cwd = process.cwd();
  const root = await mkdtemp(join(cwd, ".revision-conversation-test-"));
  const cache = join(root, ".cache");
  const order = { id: "order", orderNumber: "DP001", userId: "buyer", designerUserId: "designer", designerName: "画师", status: "delivered" };
  const users = [
    { id: "buyer", username: "小雨", avatar: "/buyer.png", email: "buyer@example.test" },
    { id: "designer", username: "小林", avatar: "/artist.png", isDesigner: true },
    { id: "admin", username: "管理员", avatar: "/admin.png", isAdmin: true }, { id: "reviewer", username: "小林", avatar: "/staff.png", isReviewer: true }, { id: "stranger", username: "其他", isDesigner: true },
  ];
  const mysql = process.env.MYSQL_URL;
  const database = process.env.DATABASE_URL;
  const save = (file: string, value: unknown) => writeFile(join(cache, file), JSON.stringify(value));
  const context = { params: Promise.resolve({ id: order.id }) };
  async function call(userId: string | null, body?: Record<string, unknown>) {
    const request = new NextRequest("http://localhost/api/dispatch/orders/order/revision", {
      method: body ? "POST" : "GET", body: body ? JSON.stringify(body) : undefined,
    });
    if (userId) request.cookies.set("user", createAuthCookieValue({ id: userId }));
    const response = await (body ? route.POST : route.GET)(request, context);
    return { status: response.status, ...(await response.json()) };
  }
  try {
    delete process.env.MYSQL_URL;
    delete process.env.DATABASE_URL;
    process.chdir(root);
    await mkdir(cache);
    await save("dev-users-preview.json", { users });
    const entries = [{ userId: "admin", vip_delta: 500, ordinary_delta: 100 }];
    await save("dispatch-orders-preview.json", { orders: [order], entries });
    assert.equal((await call(null)).status, 401);
    assert.equal((await call("stranger")).status, 403);
    const initial = (await call("buyer")).data;
    assert.deepEqual(initial.messages, []);
    assert.equal(initial.canSend, true);
    assert.deepEqual(initial.timeline, [{ kind: "delivery", version: 0, image: null, at: null, designer: "画师" }]);
    assert.equal((await call("designer")).status, 403);
    assert.equal((await call("reviewer")).data.canSend, false);
    assert.equal((await call("designer", { description: "你好" })).status, 403);
    const payload = { description: "调色", clientId: "first" };
    const retries = await Promise.all(Array.from({ length: 4 }, () => call("buyer", payload)));
    assert.ok(retries.every(r => r.status === 200 && r.data.messages.length === 1));
    assert.equal((await call("buyer", { ...payload, description: "其他" })).status, 409);
    const unclaimed = await call("reviewer");
    assert.equal(unclaimed.status,200);
    assert.equal(unclaimed.data.canHandle,false);
    assert.equal(unclaimed.data.canSend,false);
    assert.equal((await call("reviewer",{description:"接待回复",clientId:"forbidden"})).status,403);
    const replies = await Promise.all([call("admin", { description: "收到", clientId: "reply" }), call("buyer", { description: "谢谢" })]);
    assert.ok(replies.every(reply=>reply.status===200));
    const result = await call("admin");
    assert.equal(result.data.canHandle, true);
    assert.equal((await call("buyer")).data.canHandle, false);
    assert.equal(result.data.messages.length, 3);
    assert.equal(result.data.messages[0].text, "调色");
    assert.ok(result.data.messages.some((m: { role: string }) => m.role === "admin"));
    const file = JSON.parse(await readFile(join(cache, "dispatch-revision-messages-preview.json"), "utf8"));
    assert.equal(file.messages.length, 3);
    const freshProcess = await promisify(execFile)(process.execPath, [
      "--import", "tsx", "-e",
      "const {listPreviewRevisionMessages} = require('./src/lib/localPreviewRevisionMessages.ts'); process.chdir(process.argv[1]); listPreviewRevisionMessages().then(messages => process.stdout.write(String(messages.length)))",
      root,
    ], { cwd });
    assert.equal(freshProcess.stdout, "3");
    assert.deepEqual(Object.keys(result.data.messages[0]).sort(), ["attachments", "createdAt", "id", "isOwn", "role", "sender", "text"]);
    assert.equal(result.data.messages[0].isOwn, false);
    assert.equal(result.data.messages.find((message: { role: string }) => message.role === "admin").isOwn, true);
    assert.deepEqual(result.data.messages[0].sender, { name: "小雨", avatar: "/buyer.png", isVip: false });
    assert.deepEqual(result.data.messages.find((message: { role: string }) => message.role === "admin").sender,
      { name: "管理员", avatar: "/admin.png", isVip: true, isAdmin: true });
    for (const viewer of ["buyer","reviewer"]) {
      const reply = (await call(viewer)).data.messages.find((message: {role:string}) => message.role === "admin");
      assert.deepEqual(reply.sender,{name:"客服",avatar:null,isVip:false});
    }
    assert.ok(file.messages.every((message: object) => !("sender" in message)));
    await assert.rejects(readFile(join(cache, "support-tickets-preview.json")), { code: "ENOENT" });
    assert.equal((await call("admin")).data.canSend, true);
    const picture = { name: "旧图", url: "https://old.example.com/image.png", size: 20 };
    const legacy = { id: "old", userId: "buyer", title: "旧标题", description: "原申请", attachments: [picture], pageUrl: "/dispatch", relatedOrderNumber: "DP001", createdAt: "2020-01-01 00:00:00", handledAt: "2020-01-02 00:00:00", adminNote: "已回复" };
    await save("support-tickets-preview.json", { tickets: [
      legacy, { ...legacy, id: "old2", createdAt: "2020-02-01 00:00:00", description: "第二次申请", adminNote: null },
      { ...legacy, id: "other", userId: "stranger" }, { ...legacy, id: "wrong", pageUrl: "/home" },
    ] });
    await save("dispatch-orders-preview.json", { orders: [{ ...order, status: "completed" }] });
    const history = (await call("buyer")).data;
    assert.equal(history.canSend, true);
    assert.equal(history.canApply, true);
    assert.equal(history.messages.length, 6);
    assert.deepEqual(history.messages.slice(0, 3).map((m: { text: string }) => m.text), ["原申请", "已回复", "第二次申请"]);
    assert.deepEqual(history.messages[0].attachments, [picture]);
    assert.equal(history.messages[1].role, "admin");
    assert.equal(history.messages[0].isOwn, true);
    assert.equal(history.messages[1].isOwn, false);
    assert.deepEqual(history.messages[0].sender, { name: "小雨", avatar: "/buyer.png", isVip: false });
    assert.deepEqual(history.messages[1].sender, { name: "客服", avatar: null, isVip: false });
    assert.equal(history.messages.find((message: { role: string; text: string }) => message.text === "收到").sender.isVip, false);
    assert.deepEqual(history.timeline.at(-1), { kind: "receipt", at: null, buyer: "小雨" });
    assert.equal((await call("reviewer", { description: "新消息" })).status, 403);
    assert.equal((await call("admin", { description: "新消息" })).status, 200);
    assert.equal((await call("buyer", payload)).status, 200);

    const opened = await call('buyer', {description:'请改成实底',newTicket:true,clientId:'ticket-1'});
    const buyerMessageId = opened.data.messages.at(-1).id;
    const close = {description:'已核对',resolvesTicket:1,quotedTicket:1,clientId:'resolve-1'};
    assert.equal((await call('admin', close)).status, 409);
    assert.equal((await call('admin', {...close,buyerMessageId:42})).status, 400);
    const update = await call('buyer', {description:'字别动',quotedTicket:1});
    assert.equal((await call('admin', {...close,buyerMessageId})).status, 409);
    const current = {...close,buyerMessageId:update.data.messages.at(-1).id};
    await call('buyer', {description:'另一个问题',newTicket:true,clientId:'ticket-2'});
    assert.equal((await call('admin', current)).status, 200);
    await call('buyer', {description:'谢谢',quotedTicket:1});
    const replay = await call('admin', current);
    assert.equal(replay.status, 200);
    assert.equal(replay.data.messages.filter((m:{resolvesTicket?:number})=>m.resolvesTicket===1).length, 1);
  } finally {
    process.chdir(cwd);
    if (mysql !== undefined) process.env.MYSQL_URL = mysql;
    if (database !== undefined) process.env.DATABASE_URL = database;
    await rm(root, { recursive: true, force: true });
  }
});

test("the first request and subsequent replies can contain just a screenshot", () => {
  const actor = { id: "buyer", username: "买家", isAdmin: false, isDesigner: false };
  const order = { id: "order", orderNumber: "DP002", userId: actor.id, designerUserId: "artist", designerName: "画师", status: "delivered" };
  const image = { name: "图片", size: 100, url: "https://example.test/uploads/support-feedback/buyer/123_4.png" };
  const picture = normalizeDispatchRevisionSubmission({ description: "", attachments: [image] }, actor.id, () => true);
  assert.deepEqual(revisionConversation(order, actor, "buyer", [], [], picture).data.messages[0].attachments, [image]);
  const first = revisionConversation(order, actor, "buyer", [], [], { description: "改", attachments: [] }).added!;
  const { data } = revisionConversation(order, actor, "buyer", [first], [], picture);
  assert.equal(data.messages[1].text, "");
  assert.deepEqual(data.messages[1].attachments, [image]);
});
