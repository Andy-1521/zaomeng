import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import mysql from "mysql2/promise";
import { NextRequest } from "next/server";
import sharp from "sharp";
import OSS from "ali-oss";
import { writePsdBuffer } from "ag-psd";

test("worker, reviewer and buyer see the same approved version across the public routes", { skip: !process.env.DISPATCH_TEST_MYSQL_SOCKET }, async t => {
  const socketPath = process.env.DISPATCH_TEST_MYSQL_SOCKET!;
  const database = "dispatch_review_api_" + randomUUID().replaceAll("-", "");
  const root = await mysql.createConnection({ socketPath, user: "root" });
  const buyer = randomUUID(), reviewer = randomUUID(), artist = randomUUID(), order = randomUUID();
  const token = randomUUID() + randomUUID();
  Object.assign(process.env, {
    MYSQL_URL: `mysql://root@localhost/${database}?socketPath=${encodeURIComponent(socketPath)}`,
    DISPATCH_WORKER_TOKEN: token, DISPATCH_AUTOMATION_DESIGNER_ID: artist,
    AUTH_COOKIE_SECRET: randomUUID(), ALIYUN_OSS_ACCESS_KEY_ID: "fixture", ALIYUN_OSS_ACCESS_KEY_SECRET: "fixture",
    ALIYUN_OSS_REGION: "oss-cn-hangzhou", ALIYUN_OSS_BUCKET: "dispatch-fixture",
  });
  const stored = new Map<string, Buffer>();
  const proto = OSS.prototype as unknown as { put: (key: string, buf: Buffer, options: { headers: Record<string,string> }) => Promise<unknown>; head: (key:string) => Promise<unknown> };
  t.mock.method(proto, "put", async (key: string, bytes: Buffer, options: {headers: Record<string,string>}) => {
    assert.equal(options.headers["x-oss-object-acl"], "private");
    stored.set(key, bytes);
    return {};
  });
  t.mock.method(proto, "head", async (key: string) => { assert.ok(stored.has(key)); return {}; });
  await root.query("CREATE DATABASE " + database);
  const {getMysqlPool} = await import("@/storage/database/client");
  try {
    await (await import("@/storage/database/init-db")).initializeDatabase();
    const pool = await getMysqlPool();
    await pool.execute("INSERT INTO users (id, username, password, is_admin, is_designer) VALUES (?, 'buyer','test',0,0),(?,'reviewer','test',1,0),(?,'artist','test',0,1)", [buyer, reviewer, artist]);
    await pool.execute("INSERT INTO dispatch_orders (id,order_number,user_id,title,source_image_url,material,delivery_hours) VALUES (?,?,?,'fixture','https://dispatch-fixture.oss-cn-hangzhou.aliyuncs.com/test.png','透明 PC 硬壳',24)", [order, "DP" + order, buyer]);
    const { createAuthCookieValue } = await import("@/lib/serverAuth");
    const worker = (await import("@/app/api/dispatch/automation/worker/route")).POST;
    const admin = await import("./route");
    const effect = (await import("@/app/api/dispatch/orders/[id]/approved-effect/route")).GET;
    const source = (await import("@/app/api/dispatch/orders/[id]/source/route")).GET;
    const confirm = (await import("@/app/api/dispatch/orders/[id]/confirm/route")).POST;
    const download = (await import("@/app/api/image/download-url/route")).GET;
    const context = {params: Promise.resolve({id: order})};
    function req(identity: string, body?: object, query = "") {
      const headers = new Headers();
      if (identity === "worker") headers.set("authorization", "Bearer " + token);
      if (body && !(body instanceof FormData)) headers.set("content-type", "application/json");
      const r = new NextRequest("http://localhost/test" + query, { headers, method: body ? "POST" : "GET",
        body: body instanceof FormData ? body : body ? JSON.stringify(body) : undefined });
      if (identity && identity !== "worker") r.cookies.set("user", createAuthCookieValue({id: identity}));
      return r;
    }
    const draft = async () => (await (await admin.GET(req(reviewer))).json()).items[0];
    assert.equal((await worker(req(buyer, {action:"claim"}))).status, 401);
    assert.equal((await admin.GET(req(buyer))).status, 403);
    let {job} = await (await worker(req("worker", {action:"claim"}))).json();
    assert.equal(job.order.id, order);
    const png = await sharp({create:{width:32,height:32,channels:3,background:"red"}}).png().toBuffer();
    const psd = writePsdBuffer({width:32,height:32,children:[{name:"图案"}]});
    async function upload(kind: string, bytes: Buffer) {
      const form = new FormData();
      for(const [k,v] of Object.entries({jobId:job.jobId,lease:job.lease,kind})) form.set(k,v as string);
      form.set("file",new File([new Uint8Array(bytes)],kind === "psd" ? "design.psd":"effect.png"));
      const response = await worker(req("worker",form));
      assert.equal(response.status,200); return (await response.json()).key;
    }
    const revise = (version: number, note: string, count: number) => {
      const form = new FormData();
      form.set("action","revise"); form.set("version",String(version)); form.set("jobId",job.jobId); form.set("note",note);
      for (let i=0; i<count; i++) form.append("files",new File([new Uint8Array(png)],`标注-${i}.png`));
      return form;
    };
    await worker(req("worker",{action:"fail",jobId:job.jobId,lease:job.lease,reason:"first image failed"}));
    const failed = await draft();
    assert.equal((await admin.POST(req(buyer,revise(failed.version,"",1)))).status,403);
    assert.equal((await admin.POST(req(reviewer,revise(failed.version,"",4)))).status,400);
    assert.equal((await admin.POST(req(reviewer,revise(failed.version,"",2)))).status,200);
    assert.equal((await admin.POST(req(reviewer,revise(failed.version,"重复",1)))).status,409);
    job = (await (await worker(req("worker", {action:"claim"}))).json()).job;
    assert.equal(job.previousEffectUrl,null);
    assert.equal(job.revisionAttachments.length,2);
    assert.match(job.revisionAttachments[0].url,/Signature=/);
    const reviewed = (await (await admin.GET(req(reviewer,undefined,"?job="+job.jobId))).json()).items[0];
    assert.equal(reviewed.reviewHistory[0].version,failed.version);
    assert.equal(reviewed.reviewHistory[0].reviewerName,"reviewer");
    assert.equal(reviewed.reviewHistory[0].attachments.length,2);
    assert.equal((await (await admin.GET(req(reviewer,undefined,"?job="+randomUUID()))).json()).items.length,0);
    const effectKey = await upload("effect",png), psdKey = await upload("psd",psd);
    assert.equal((await worker(req("worker",{action:"submit",jobId:job.jobId,lease:job.lease,effectKey,psdKey}))).status,200);
    assert.equal((await effect(req(buyer,undefined,"?version=0"),context)).status,404);
    assert.equal((await source(req(buyer),context)).status,403);
    const initial = await draft();
    assert.equal((await admin.POST(req(reviewer,revise(initial.version,"请改标出的字",1)))).status,200);
    job = (await (await worker(req("worker", {action:"claim"}))).json()).job;
    assert.match(job.revisionNote,/请改标出的字/);
    assert.equal(job.revisionAttachments.length,1);
    assert.equal(new URL(job.previousPsdUrl).pathname,'/'+psdKey);
    assert.equal((await worker(req("worker",{action:"submit",jobId:job.jobId,lease:job.lease,effectKey,psdKey}))).status,200);
    const first = await draft();
    assert.deepEqual(first.reviewHistory.map((row: {version:number})=>row.version),[failed.version,initial.version]);
    assert.equal((await effect(req(buyer,undefined,"?version=0"),context)).status,404);
    assert.equal(first.status, "review");
    const signedEffect = new URL(first.effectDownload.url);
    assert.equal(signedEffect.pathname, "/" + effectKey);
    assert.match(signedEffect.searchParams.get("response-content-disposition") || "", /^attachment;/);
    assert.match(first.effectDownload.name, /效果图\.png$/);
    assert.equal(first.sourceDownloads.length, 1);
    assert.equal(new URL(first.sourceDownloads[0].url).pathname, "/test.png");
    assert.match(new URL(first.sourceDownloads[0].url).searchParams.get("response-content-disposition") || "", /^attachment;/);
    assert.equal((await download(req(buyer, undefined, "?url=" + encodeURIComponent(first.effectUrl)))).status,400);
    const replace = new FormData();
    for (const [k,v] of Object.entries({action:"replace",version:String(first.version),jobId:job.jobId})) replace.set(k,v as string);
    replace.set("effect",new File([new Uint8Array(png)],"new.png"));
    assert.equal((await admin.POST(req(reviewer,replace))).status,200);
    const updated = await draft();
    const approve = (version: number) => ({action:"approve", jobId:job.jobId, version});
    assert.equal((await admin.POST(req(reviewer,approve(first.version)))).status,409);
    assert.equal((await admin.POST(req(buyer,approve(updated.version)))).status,403);
    assert.equal((await effect(req(buyer,undefined,"?version=0"),context)).status,404);
    for (let i=0;i<2;i++) assert.equal((await admin.POST(req(reviewer,approve(updated.version)))).status,200);
    const preview = await effect(req(buyer,undefined,"?version=0"),context);
    assert.equal(preview.status,307);
    assert.equal(new URL(preview.headers.get("location")!).pathname,new URL(updated.effectUrl).pathname);
    assert.equal((await effect(req(artist,undefined,"?version=0"),context)).status,404);
    assert.equal((await source(req(buyer),context)).status,403);
    assert.equal((await confirm(req(buyer,{}),context)).status,200);
    assert.equal((await source(req(buyer),context)).status,307);
    const [history] = await pool.query<mysql.RowDataPacket[]>("SELECT COUNT(*) AS n FROM dispatch_delivery_versions WHERE order_id=?", [order]);
    assert.equal(history[0].n,1);
  } finally {
    await (await getMysqlPool()).end();
    await root.query("DROP DATABASE " + database);
    await root.end();
  }
});
