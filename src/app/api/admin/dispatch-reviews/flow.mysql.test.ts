import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import test from "node:test";
import mysql from "mysql2/promise";
import { NextRequest } from "next/server";
import sharp from "sharp";
import OSS from "ali-oss";
import { writePsdBuffer } from "ag-psd";

test("worker, administrator and buyer see the same approved version across the public routes", { skip: !process.env.DISPATCH_TEST_MYSQL_SOCKET }, async t => {
  const socketPath = process.env.DISPATCH_TEST_MYSQL_SOCKET!;
  const database = "dispatch_review_api_" + randomUUID().replaceAll("-", "");
  const root = await mysql.createConnection({ socketPath, user: "root" });
  const buyer = randomUUID(), reviewer = randomUUID(), artist = randomUUID();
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
    await pool.execute("UPDATE users SET ordinary_cents=390 WHERE id=?",[buyer]);
    const { createAuthCookieValue } = await import("@/lib/serverAuth");
    const worker = (await import("@/app/api/dispatch/automation/worker/route")).POST;
    const admin = await import("./route");
    const effect = (await import("@/app/api/dispatch/orders/[id]/approved-effect/route")).GET;
    const source = (await import("@/app/api/dispatch/orders/[id]/source/route")).GET;
    const confirm = (await import("@/app/api/dispatch/orders/[id]/confirm/route")).POST;
    const download = (await import("@/app/api/image/download-url/route")).GET;
    function req(identity: string, body?: object, query = "") {
      const headers = new Headers();
      if (identity === "worker") headers.set("authorization", "Bearer " + token);
      if (body && !(body instanceof FormData)) headers.set("content-type", "application/json");
      const r = new NextRequest("http://localhost/test" + query, { headers, method: body ? "POST" : "GET",
        body: body instanceof FormData ? body : body ? JSON.stringify("action" in body && body.action === "claim" ? {twoStage:true,...body} : body) : undefined });
      if (identity && identity !== "worker") r.cookies.set("user", createAuthCookieValue({id: identity}));
      return r;
    }
    const uploadTemplate = (await import("@/app/api/dispatch/templates/route")).POST;
    const templateBytes = writePsdBuffer({width:32,height:32,children:[{name:"定位线"}]});
    const templateBody = new FormData();
    templateBody.set('file',new File([new Uint8Array(templateBytes)],'本单替换模板.psd'));
    const uploaded = await uploadTemplate(req(buyer,templateBody));
    assert.equal(uploaded.status,200);
    const template = await uploaded.json();
    assert.equal(template.name,'本单替换模板.psd');
    assert.deepEqual(stored.get(template.key),templateBytes);
    const {POST:publish, GET:listOrders} = await import("@/app/api/dispatch/orders/route");
    const published = await publish(req(buyer,{requestId:randomUUID(),title:"模板测试",material:"透明 PC 硬壳",
      materialTemplate:template,sourceImageUrl:"https://dispatch-fixture.oss-cn-hangzhou.aliyuncs.com/test.png",
      deliveryHours:24,allowMarketListing:true,expectedCents:390}));
    assert.equal(published.status,200);
    const order = (await published.json()).data.id;
    const context = {params: Promise.resolve({id: order})};
    const roleEndpoint = (await import("@/app/api/admin/set-reviewer/route")).POST;
    const settings = (await import("./settings/route")).GET;
    const supervisor = randomUUID();
    await pool.execute("INSERT INTO users(id,username,password,is_admin) VALUES (?,'管理员','test',1)", [supervisor]);
    await pool.execute("UPDATE users SET is_admin=0 WHERE id=?", [reviewer]);
    const grant = {targetUserId: reviewer, isReviewer: true};
    const setIdentity = (await import("@/app/api/admin/account-role/route")).POST;
    const set = (actor:string, targetUserId:string, role:string) => setIdentity(req(actor,{targetUserId,role}));
    assert.equal((await set(supervisor,supervisor,"user")).status,403);
    assert.equal((await set(buyer,reviewer,"admin")).status,403);
    assert.equal((await set(supervisor,reviewer,"invalid")).status,400);
    assert.equal((await set(supervisor,reviewer,"reviewer")).status,403);
    for (const role of ["admin","designer","user"]) {
      const response = await set(supervisor,reviewer,role);
      assert.equal(response.status,200);
      assert.deepEqual((await response.json()).data,{id:reviewer,isAdmin:role==="admin",isDesigner:role==="designer",isReviewer:role==="reviewer"});
    }
    assert.equal((await roleEndpoint(req(reviewer, grant))).status,403);
    assert.equal((await roleEndpoint(req(supervisor, grant))).status,403);
    await pool.execute("UPDATE users SET is_reviewer=1 WHERE id=?", [reviewer]);
    assert.equal((await settings(req(reviewer))).status,403);
    const orderTemplate = (await import("@/app/api/dispatch/templates/route")).GET;
    const templateQuery = "?order=" + encodeURIComponent(order);
    assert.equal((await orderTemplate(req(reviewer, undefined, templateQuery))).status,404);
    assert.equal((await orderTemplate(req(artist, undefined, templateQuery))).status,404);
    const designerEndpoint = (await import("@/app/api/admin/set-designer/route")).POST;
    const assignDesigner = () => designerEndpoint(req(supervisor, {targetUserId:reviewer,isDesigner:true}));
    const assignReviewer = () => roleEndpoint(req(supervisor, grant));
    const changed = await (await assignDesigner()).json();
    assert.deepEqual(changed.data, {id:reviewer,isDesigner:true,isReviewer:false});
    assert.equal((await admin.GET(req(reviewer))).status,403);
    assert.deepEqual((await Promise.all([assignDesigner(), assignReviewer()])).map(response=>response.status),[200,403]);
    const [[roles]] = await pool.query<import("mysql2/promise").RowDataPacket[]>("SELECT is_designer+is_reviewer AS count FROM users WHERE id=?", [reviewer]);
    assert.equal(Number(roles.count),1);
    await assert.rejects(pool.execute("UPDATE users SET is_designer=1,is_reviewer=1 WHERE id=?", [reviewer]), {code:"ER_CHECK_CONSTRAINT_VIOLATED"});
    assert.equal((await roleEndpoint(req(supervisor, {...grant,isReviewer:false}))).status,403);
    assert.equal((await orderTemplate(req(reviewer, undefined, templateQuery))).status,404);
    assert.equal((await set(supervisor,reviewer,"admin")).status,200);
    assert.equal((await orderTemplate(req(reviewer, undefined, templateQuery))).status,307);
    const draft = async () => (await (await admin.GET(req(reviewer))).json()).items[0];
    assert.equal((await worker(req(buyer, {action:"claim"}))).status, 401);
    assert.equal((await admin.GET(req(buyer))).status, 403);
    let {job} = await (await worker(req("worker", {action:"claim"}))).json();
    assert.equal(job,null);
    await pool.execute("UPDATE dispatch_orders SET created_at=NOW() - INTERVAL 3 MINUTE WHERE id=?",[order]);
    ({job} = await (await worker(req("worker",{action:"claim"}))).json());
    assert.equal(job.order.id, order);
    assert.equal(job.flatStage,"preview");
    assert.equal(job.order.templateName,template.name);
    assert.equal(job.order.material,'透明 PC 硬壳');
    assert.equal(job.order.templateRequired,true);
    assert.equal(job.order.customTemplate,true);
    assert.equal(new URL(job.templateUrl).pathname,"/"+template.key);
    const png = await sharp({create:{width:32,height:32,channels:3,background:"red"}}).png().toBuffer();
    const psd = writePsdBuffer({width:32,height:32,children:[{name:"图案"}]});
    const brokenPng = png.subarray(0, Math.floor(png.length / 2));
    const brokenPsd = psd.subarray(0, psd.length - 1);
    await t.test('incomplete PSDs are rejected before storing buyer templates, admin source files and worker drafts', async () => {
      const adminFile = (await import('@/app/api/admin/dispatch-orders/source-file/route')).POST;
      const before = stored.size;
      const form = new FormData();
      form.set('file', new File([new Uint8Array(brokenPsd)],'四区参考.psd'));
      const rejected = await uploadTemplate(req(buyer,form));
      assert.equal(rejected.status,400);
      assert.match((await rejected.json()).message, /不完整/);
      assert.equal((await adminFile(req(supervisor,form))).status,400);
      form.set('jobId',job.jobId);
      form.set('lease',job.lease);
      form.set('kind','psd');
      assert.equal((await worker(req('worker',form))).status,400);
      assert.equal(stored.size,before);
    });
    assert.equal((await sharp(brokenPng).metadata()).width,32);
    await assert.rejects(sharp(brokenPng).raw().toBuffer());
    function uploadResponse(kind: string, bytes: Buffer) {
      const form = new FormData();
      for(const [k,v] of Object.entries({jobId:job.jobId,lease:job.lease,kind})) form.set(k,v as string);
      form.set("file",new File([new Uint8Array(bytes)],kind === "psd" ? "design.psd":"effect.png"));
      return worker(req("worker",form));
    }
    for (const kind of ["effect", "comparison"]) {
      await t.test(`worker rejects truncated ${kind} before storing a private object`, async () => {
        const before = stored.size;
        const response = await uploadResponse(kind, brokenPng);
        assert.equal(response.status, 400);
        assert.match((await response.json()).message, /图片文件无法读取/);
        assert.equal(stored.size, before);
      });
    }
    async function upload(kind: string, bytes: Buffer) {
      const response = await uploadResponse(kind, bytes);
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
    assert.equal((await worker(req(reviewer,{action:"claim"}))).status,401);
    const unrelatedUpload = new FormData();
    unrelatedUpload.set("kind","effect");
    unrelatedUpload.set("jobId",job.jobId);
    assert.equal((await worker(req(reviewer,unrelatedUpload))).status,401);
    const ownership = await import("@/app/api/dispatch/orders/[id]/reviewer/route");
    const changeOwner = (actor:string, body:object, ctx=context) => ownership.POST(req(actor, body),ctx);
    const second = randomUUID();
    await pool.execute("INSERT INTO users(id,username,password,is_reviewer) VALUES (?,'另一位审核员','test',1)",[second]);
    await pool.execute("UPDATE dispatch_orders SET reviewer_id=? WHERE id=?",[second,order]);
    await pool.execute("INSERT INTO dispatch_reviewer_history(order_id,action,reviewer_id,actor_id,created_at) VALUES (?,'claim',?,?,UTC_TIMESTAMP(3))",[order,second,second]);
    for (const actor of [reviewer,second,supervisor]) {
      assert.equal((await changeOwner(actor,{action:"claim"})).status,403);
      assert.equal((await changeOwner(actor,{action:"release"})).status,403);
      assert.equal((await changeOwner(actor,{action:"assign",expectedReviewerId:second,reviewerId:null})).status,403);
    }
    const storedBefore = stored.size;
    assert.equal((await admin.GET(req(second))).status,403);
    assert.equal((await admin.POST(req(second,revise(failed.version,"",1)))).status,403);
    assert.equal(stored.size,storedBefore, "历史审核员的附件不得写入存储");
    const [events] = await pool.query<mysql.RowDataPacket[]>("SELECT previous_reviewer_id,reviewer_id,actor_id,created_at FROM dispatch_reviewer_history WHERE order_id=? ORDER BY id",[order]);
    assert.deepEqual(events.map(e=>[e.previous_reviewer_id,e.reviewer_id,e.actor_id]),[[null,second,second]]);
    assert.ok(events.every(e=>e.created_at));
    const audit = await (await ownership.GET(req(supervisor),context)).json();
    assert.deepEqual(audit.history.map((e:{action:string})=>e.action),["claim"]);
    assert.equal(audit.history[0].actor.name,"另一位审核员");
    assert.equal((await ownership.GET(req(buyer),context)).status,403);
    assert.equal((await changeOwner(artist,{action:"claim"})).status,403);
    assert.equal((await changeOwner(second,{action:"assign",expectedReviewerId:reviewer,reviewerId:second})).status,403);
    assert.equal((await changeOwner(supervisor,{action:"assign",expectedReviewerId:reviewer,reviewerId:artist})).status,403);
    assert.equal((await changeOwner(supervisor,{action:"assign",expectedReviewerId:null,reviewerId:second})).status,403);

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
    assert.equal(reviewed.reviewHistory[0].reviewerId,reviewer);
    assert.equal(reviewed.reviewHistory[0].reviewerAccount.name,"reviewer");
    const adminView = (await (await admin.GET(req(supervisor,undefined,"?job="+job.jobId))).json()).items[0];
    assert.equal(adminView.reviewHistory[0].reviewerAccount.name,"reviewer");
    assert.equal(adminView.reviewOwnership.reviewer.id,second);
    assert.equal((await ownership.GET(req(second),context)).status,403);
    assert.equal(reviewed.reviewHistory[0].attachments.length,2);
    assert.equal((await (await admin.GET(req(reviewer,undefined,"?job="+randomUUID()))).json()).items.length,0);
    const effectKey = await upload("effect",png), psdKey = await upload("psd",psd), comparisonKey=await upload("comparison",png);
    assert.deepEqual(stored.get(effectKey),png,"审核原图必须保持无损字节");
    assert.equal((await worker(req("worker",{action:"submit",jobId:job.jobId,lease:job.lease,effectKey,psdKey}))).status,409);
    const detail = async () => (await (await admin.GET(req(reviewer,undefined,"?job="+job.jobId))).json()).items[0];
    const flatSha256=createHash("sha256").update(png).digest("hex");
    const firstFiles = {effectKey,psdKey,comparisonKey,flatSha256};
    async function submitFlatAndResume(version=job.version, files=firstFiles) {
      const {effectKey,psdKey,comparisonKey,flatSha256} = files;
      const input={action:"flat",jobId:job.jobId,lease:job.lease,version,effectKey,comparisonKey,
        checks:{flatSha256,width:32,height:32,visualReview:"平面稿文字已对照",visualPassed:true,buyerReview:"保留文字",
          templateApplied:false,notes:"平面待制版",reviewPoints:[{text:"逐字核对文字",key:comparisonKey}]}};
      for (let i=0;i<2;i++) assert.equal((await worker(req("worker",input))).status,200);
      const flat=await detail();
      assert.equal(flat.checks.flatStage,"preview");
      assert.equal(flat.psdUrl,null);
      assert.equal(flat.currentDraftVersion,flat.version);
      assert.equal(flat.drafts.at(-1).psdUrl,null);
      assert.equal(flat.reviewPoints[0].text,"逐字核对文字");
      assert.equal(new URL(flat.reviewPoints[0].url).pathname,"/"+comparisonKey);
      assert.equal((await admin.POST(req(reviewer,{action:"approve",jobId:job.jobId,version:flat.version}))).status,409);
      assert.equal((await admin.POST(req(buyer,{action:"plate",jobId:job.jobId,version:flat.version}))).status,403);
      const plate = (buyerMessageId?:string) => admin.POST(req(reviewer,{action:'plate',jobId:job.jobId,version:flat.version,buyerMessageId}));
      let latest = flat.latestBuyerMessageId ?? undefined;
      if (flat.activeTicketNo) {
        assert.ok(latest);
        const chat = await import('@/app/api/dispatch/orders/[id]/revision/route');
        const supplement = await chat.POST(req(buyer,{description:'请保留左侧花纹',quotedTicket:flat.activeTicketNo,clientId:randomUUID()}),context);
        assert.equal(supplement.status,200);
        assert.equal((await plate(latest)).status,409);
        const fresh = await detail();
        assert.equal(fresh.status,'review');
        const review = (await (await chat.GET(req(reviewer,undefined,'?review=1'),context)).json()).data;
        latest = review.messages.at(-1).id;
        assert.equal(latest,(await supplement.json()).data.messages.at(-1).id);
        assert.equal(latest,fresh.latestBuyerMessageId);
      }
      for (let i=0;i<2;i++) assert.equal((await plate(latest)).status,200);
      assert.equal((await detail()).drafts.at(-1).status,"approved");
      const oldWorker=await worker(req("worker",{action:"claim",twoStage:undefined}));
      assert.equal(oldWorker.status,200);
      assert.equal((await oldWorker.json()).job,null,"旧制作端不能领取已经进入平面审核的任务");
      job=(await (await worker(req("worker",{action:"claim"}))).json()).job;
      assert.equal(job.flatStage,"approved");
      assert.equal(job.flatReferenceKey,effectKey);
      assert.equal(job.flatComparisonKey,comparisonKey);
      assert.equal(job.flatSha256,flatSha256);
      assert.equal(new URL(job.flatReferenceUrl).pathname,"/"+effectKey);
      assert.equal(new URL(job.flatReferenceUrl).searchParams.has("x-oss-process"),false);
      const body={action:"submit",jobId:job.jobId,lease:job.lease,effectKey,psdKey,comparisonKey,briefVersion:job.version,
        checks:{width:64,height:64,layers:3,layerCount:3,ppi:300,whiteInkVerified:true,photoshopReopened:true,
          templateApplied:true,templateName:"旧制版模板",visualReview:"旧 PSD 通过",visualPassed:false,reviewPoints:[]}};
      for (let i=0;i<2;i++) assert.equal((await worker(req("worker",body))).status,200);
      const psdReview=await detail();
      assert.equal(psdReview.checks.width,64,"PSD 技术检查不得被旧平面尺寸覆盖");
      assert.equal(psdReview.checks.layers,3);
      assert.equal(psdReview.reviewPoints[0].text,"逐字核对文字");
      return psdReview;
    }
    await submitFlatAndResume();
    assert.equal((await effect(req(buyer,undefined,"?version=0"),context)).status,404);
    assert.equal((await source(req(buyer),context)).status,403);
    const initial = await draft();
    const tagged = revise(initial.version,"请改标出的字",1);
    tagged.set("artistCheck","客户私有备注");
    assert.equal((await admin.POST(req(reviewer,tagged))).status,400);
    tagged.set("artistCheck","lettering");
    assert.equal((await admin.POST(req(reviewer,tagged))).status,200);
    job = (await (await worker(req("worker", {action:"claim"}))).json()).job;
    assert.match(job.revisionNote,/请改标出的字/);
    assert.equal(job.revisionAttachments.length,1);
    assert.equal(new URL(job.previousPsdUrl).pathname,'/'+psdKey);
    const reusable = "逐字对照原照，核对文字内容、方向和相对位置。";
    assert.deepEqual(job.artistChecks,[reusable]);
    async function pollReview(revision?: string, actor = reviewer) {
      const request = req(actor,undefined,'?job='+job.jobId);
      if (revision) request.headers.set('x-review-revision',revision);
      const response = await admin.GET(request);
      assert.equal(response.status,200);
      return response.json();
    }
    const full = await pollReview();
    assert.ok(full.revision);
    await pool.execute("UPDATE dispatch_automation_jobs SET worker_stage='model',worker_progress_at=UTC_TIMESTAMP(3) WHERE id=?", [job.jobId]);
    const short = await pollReview(full.revision);
    assert.equal(short.progress.worker.stage,'model');
    assert.equal(short.items,undefined);
    console.log('review bytes (full, progress)',Buffer.byteLength(JSON.stringify(full)),Buffer.byteLength(JSON.stringify(short)));
    assert.ok((await pollReview(full.revision,supervisor)).items);
    assert.equal((await changeOwner(supervisor,{action:'assign',expectedReviewerId:second,reviewerId:reviewer})).status,403);
    assert.equal((await pollReview()).items[0].reviewOwnership.canWrite,true);
    const restored = await pollReview();
    const extra=revise(job.version,"请补齐分层后的画布",1);
    extra.set("action","supplement");
    extra.set("artistCheck","lettering");
    assert.equal((await admin.POST(req(buyer,extra))).status,403);
    assert.equal((await admin.POST(req(reviewer,extra))).status,200);
    const amended = await pollReview(restored.revision);
    assert.match(amended.items[0].revisionNote,/补齐分层后的画布/);
    const brief=(await (await worker(req("worker",{action:"brief",jobId:job.jobId,lease:job.lease,version:job.version}))).json());
    assert.match(brief.note,/补齐分层后的画布/);
    assert.equal(brief.attachments.length,2);
    assert.match(brief.attachments[1].url,/Signature=/);
    assert.equal(brief.flatStage,"preview");
    const supplementVersion=job.version;
    await submitFlatAndResume(brief.version);
    assert.equal((await pollReview(amended.revision)).items[0].status,'review');
    const first = await draft();
    assert.deepEqual(first.reviewHistory.filter((row:{kind:string})=>row.kind!=="plate").map((row: {version:number})=>row.version),[failed.version,initial.version,supplementVersion]);
    assert.equal((await effect(req(buyer,undefined,"?version=0"),context)).status,404);
    assert.equal(first.status, "review");
    const signedEffect = new URL(first.effectDownload.url);
    assert.equal(signedEffect.pathname, "/" + effectKey);
    assert.match(signedEffect.searchParams.get("response-content-disposition") || "", /^attachment;/);
    assert.match(first.effectDownload.name, /效果图\.png$/);
    for (const [thumbnail, full] of [[first.sourcePreviewUrls[0], first.sourceImageUrl], [first.effectPreviewUrl, first.effectUrl]]) {
      const preview = new URL(thumbnail);
      assert.equal(preview.pathname, new URL(full).pathname);
      assert.match(preview.searchParams.get("x-oss-process") || "", /w_960,h_960.*format,webp/);
      assert.equal(new URL(full).searchParams.has("x-oss-process"), false);
    }
    assert.equal(first.sourceDownloads.length, 1);
    assert.equal(new URL(first.sourceDownloads[0].url).pathname, "/test.png");
    assert.match(new URL(first.sourceDownloads[0].url).searchParams.get("response-content-disposition") || "", /^attachment;/);
    assert.equal((await download(req(buyer, undefined, "?url=" + encodeURIComponent(first.effectUrl)))).status,400);
    const replace = new FormData();
    for (const [k,v] of Object.entries({action:"replace",version:String(first.version),jobId:job.jobId})) replace.set(k,v as string);
    replace.set("effect",new File([new Uint8Array(png)],"new.png"));
    const newPsd = writePsdBuffer({width:32,height:32,children:[{name:"新版手改图层"}]});
    replace.set("psd",new File([new Uint8Array(newPsd)],"new.psd"));
    const beforeBlockedUpload = stored.size;
    assert.equal((await admin.POST(req(reviewer,replace))).status,409,"已确认的平面图不允许被替换绕过确认");
    assert.equal(stored.size,beforeBlockedUpload,"不可用的替换不应写入存储");
    replace.delete("effect");
    assert.equal((await admin.POST(req(reviewer,replace))).status,200);
    const updated = await draft();
    const archived = await detail();
    assert.equal(archived.currentDraftVersion,updated.version);
    const checks = archived.checks;
    assert.deepEqual(updated.checks,checks);
    assert.deepEqual(archived.drafts[4].checks,checks);
    assert.equal(checks.psdReplaced,true);
    assert.equal(checks.flatStage,"approved");
    assert.equal(checks.flatVersion,archived.drafts[2].version);
    assert.equal(checks.flatSha256,flatSha256);
    assert.equal(checks.visualReview,"平面稿文字已对照");
    assert.equal(checks.visualPassed,true);
    assert.equal(checks.buyerReview,"保留文字");
    assert.deepEqual([checks.width,checks.height],[32,32]);
    assert.equal(archived.reviewPoints[0].text,"逐字核对文字");
    assert.equal(new URL(archived.comparisonUrl).pathname,"/"+comparisonKey);
    for (const key of ["psdChecks","layers","layerCount","ppi","whiteInkVerified","photoshopReopened","templateApplied","templateName","notes"])
      assert.equal(key in checks,false,`新 PSD 不可继承 ${key}`);
    assert.equal(archived.drafts[3].checks.psdChecks.whiteInkVerified,true);
    assert.equal(archived.drafts[3].checks.psdReplaced,undefined);
    assert.deepEqual(archived.drafts.map((d: {round:number,fileVersion:number,status:string,source:string})=>[d.round,d.fileVersion,d.status,d.source]),
      [[0,1,"approved","worker"],[0,2,"returned","worker"],[1,1,"approved","worker"],[1,2,"superseded","worker"],[1,3,"review","replacement"]]);
    assert.match(archived.drafts[4].label,/第 1 次修改/);
    assert.equal(archived.drafts[1].returnNote,"请改标出的字");
    assert.ok(archived.drafts[1].decidedAt);
    assert.ok(archived.reviewHistory[0].draftVersion === null);
    assert.equal(archived.reviewHistory.find((row:{kind:string;note:string})=>row.kind==="revise" && row.note==="请改标出的字").draftVersion,archived.drafts[1].version);
    assert.equal(new URL(archived.drafts[1].effectUrl).pathname,"/"+effectKey);
    assert.equal(new URL(archived.drafts[4].effectUrl).pathname,"/"+effectKey);
    function downloadName(url:string) {
      const disposition = new URL(url).searchParams.get('response-content-disposition');
      return decodeURIComponent(disposition?.split("filename*=UTF-8''")[1] ?? '');
    }
    function assertDraftNames(files:{effectDownload:{name:string;url:string};psdUrl:string}, version:number) {
      const prefix = `${archived.orderNumber}-V${version}-${archived.title}`;
      assert.equal(files.effectDownload.name, prefix + '-效果图.png');
      assert.equal(downloadName(files.effectDownload.url), files.effectDownload.name);
      assert.equal(downloadName(files.psdUrl), prefix + '.psd');
    }
    assertDraftNames(archived.drafts[1], archived.drafts[1].version);
    assertDraftNames(archived.drafts[4], archived.drafts[4].version);
    assertDraftNames(archived, archived.currentDraftVersion);
    const layers = (await import("@/app/api/dispatch/reviews/psd-preview/route")).GET;
    const historicalQuery = `?jobId=${job.jobId}&version=${archived.drafts[1].version}`;
    const currentTemplateQuery = `?jobId=${job.jobId}&version=${archived.version}&template=custom`;
    assert.equal(archived.templateKind,'custom');
    assert.equal(JSON.stringify(archived).includes(template.key),false);
    assert.equal((await layers(req(buyer, undefined, historicalQuery))).status,403);
    for (const user of [buyer,artist]) assert.equal((await layers(req(user,undefined,currentTemplateQuery))).status,403);
    assert.equal((await layers(req(reviewer,undefined,historicalQuery+'&template=custom'))).status,409);
    assert.equal((await layers(req(reviewer,undefined,currentTemplateQuery.replace('custom','preset')))).status,409);
    const psdReads:string[] = [];
    t.mock.method(globalThis, "fetch", async (input: string) => {
      const bytes = stored.get(new URL(input).pathname.slice(1));
      psdReads.push(new URL(input).pathname.slice(1));
      assert.ok(bytes);
      return new Response(new Uint8Array(bytes));
    });
    const historicalView = await layers(req(reviewer, undefined, historicalQuery));
    assert.equal(historicalView.status,200);
    assert.equal((await historicalView.json()).layers[0].name,"图案");
    const templateView = await layers(req(reviewer,undefined,currentTemplateQuery));
    assert.equal(templateView.status,200);
    assert.equal((await templateView.json()).layers[0].name,'定位线');
    assert.equal((await layers(req(reviewer,undefined,historicalQuery))).status,200);
    assert.equal((await layers(req(reviewer,undefined,currentTemplateQuery))).status,200);
    assert.deepEqual(psdReads,[psdKey,template.key]);
    const replacementView = await layers(req(reviewer,undefined,`?jobId=${job.jobId}&version=${archived.version}`));
    assert.equal(replacementView.status,200);
    assert.equal((await replacementView.json()).layers[0].name,"新版手改图层");
    assert.equal(psdReads.at(-1),new URL(archived.psdUrl).pathname.slice(1));
    const approve = (version: number) => ({action:"approve", jobId:job.jobId, version});
    assert.equal((await admin.POST(req(reviewer,approve(first.version)))).status,409);
    assert.equal((await admin.POST(req(buyer,approve(updated.version)))).status,403);
    assert.equal((await effect(req(buyer,undefined,"?version=0"),context)).status,404);
    assert.equal((await admin.POST(req(reviewer,{...approve(updated.version),selectedVersion:archived.drafts[0].version}))).status,409,"平面预审稿不能交付给买家");
    for (let i=0;i<2;i++) assert.equal((await admin.POST(req(reviewer,{...approve(updated.version),selectedVersion:archived.drafts[1].version}))).status,200);
    assert.equal((await detail()).drafts[1].status,"approved");
    assert.equal((await detail()).currentDraftVersion,archived.drafts[1].version);
    assert.deepEqual((await detail()).checks,archived.drafts[1].checks,"选回原稿应使用原 PSD 核验");
    assert.equal((await admin.POST(req(reviewer,approve(updated.version)))).status,409);
    const preview = await effect(req(buyer,undefined,"?version=0"),context);
    assert.equal(preview.status,200);
    assert.equal(preview.headers.get("location"), null);
    assert.equal(preview.headers.get("content-type"), "image/webp");
    const artistEffect = await effect(req(artist,undefined,"?version=0"),context);
    assert.equal(artistEffect.status,307);
    assert.equal(new URL(artistEffect.headers.get("location")!).pathname,"/"+effectKey);
    assert.equal((await source(req(buyer),context)).status,403);
    assert.equal((await confirm(req(buyer,{}),context)).status,200);
    const received = await detail();
    assert.equal(received.orderStatus,"completed");
    assert.notEqual(received.currentDraftVersion, received.version);
    assertDraftNames(received, archived.drafts[1].version);
    assertDraftNames(received.drafts[4], archived.drafts[4].version);
    assertDraftNames(await draft(), archived.drafts[1].version);
    assert.deepEqual(received.drafts.map((row: {version:number})=>row.version), archived.drafts.map((row: {version:number})=>row.version));
    assert.equal((await layers(req(reviewer,undefined,historicalQuery))).status,200);
    assert.equal((await layers(req(buyer,undefined,historicalQuery))).status,403);
    const deliveredPsd=await source(req(buyer),context);
    assert.equal(deliveredPsd.status,307);
    assert.equal(new URL(deliveredPsd.headers.get("location")!).pathname,"/"+psdKey);
    assert.equal(downloadName(deliveredPsd.headers.get('location')!), archived.title + '.psd');
    const [history] = await pool.query<mysql.RowDataPacket[]>("SELECT COUNT(*) AS n FROM dispatch_delivery_versions WHERE order_id=?", [order]);
    assert.equal(history[0].n,1);
    const otherArtist = randomUUID();
    await pool.execute("INSERT INTO users(id,username,password,is_designer) VALUES (?,'另一画师','test',1)",[otherArtist]);
    const afterSales=await import("@/app/api/dispatch/orders/[id]/after-sale-work/route");
    // The production artist who receives the revision can differ from the artist on the public order.
    await pool.execute("UPDATE dispatch_orders SET designer_user_id=? WHERE id=?",[otherArtist,order]);
    await pool.execute("UPDATE dispatch_automation_jobs SET production_artist_id=? WHERE id=?",[artist,job.jobId]);
    const conversation = await import("@/app/api/dispatch/orders/[id]/revision/route");
    const opened = await conversation.POST(req(buyer,{newTicket:true,description:'买家私有留言',clientId:randomUUID()}),context);
    assert.equal(opened.status,200);
    const ticket = (await opened.json()).data.messages.at(-1);
    assert.deepEqual([ticket.ticketNo,ticket.ticketState,ticket.afterReceipt],[1,'open',true]);
    const ticketId = ticket.id;
    const briefData=(await (await afterSales.GET(req(reviewer),context)).json()).data;
    assert.deepEqual(briefData.checkArtist,{id:artist,name:"artist"});
    const afterForm=new FormData();
    afterForm.set('buyerMessageId',ticketId);
    for (const [field,value] of Object.entries({note:"本单私有修改要求",ticketNo:"1",deliveryVersion:"0",clientId:randomUUID(),artistCheck:"edges",checkArtistId:otherArtist})) afterForm.set(field,value);
    assert.equal((await afterSales.POST(req(reviewer,afterForm),context)).status,409);
    afterForm.set("checkArtistId",artist);
    for (const viewer of [buyer,artist,second]) assert.equal((await afterSales.POST(req(viewer,afterForm),context)).status,403);
    afterForm.set("artistCheck","任意私有文字");
    assert.equal((await afterSales.POST(req(reviewer,afterForm),context)).status,400);
    afterForm.set("artistCheck","edges");
    for (const result of await Promise.all([1,2].map(()=>afterSales.POST(req(reviewer,afterForm),context)))) assert.equal(result.status,200);
    afterForm.set("artistCheck","whiteInk");
    assert.equal((await afterSales.POST(req(reviewer,afterForm),context)).status,409);
    const edgeReminder="按本单模板核对图案边缘、拼接处与孔位的衔接。";
    const workLog=(await detail()).workHistory;
    assert.equal(workLog.length,1);
    assert.equal(workLog[0].artistCheck,edgeReminder);
    const revisionJob=(await (await worker(req("worker",{action:"claim"}))).json()).job;
    assert.equal(revisionJob.jobId,job.jobId);
    assert.deepEqual(revisionJob.artistChecks,[reusable,edgeReminder]);
    assert.equal(revisionJob.revisionNote,"本单私有修改要求");
    assert.equal(revisionJob.flatStage,"preview");
    job=revisionJob;
    await t.test('after receipt, a reviewed revision replaces both default files and keeps the first delivery downloadable', async round => {
      const revisedPng = await sharp({create:{width:32,height:32,channels:3,background:'blue'}}).png().toBuffer();
      const revisedPsd = writePsdBuffer({width:32,height:32,children:[{name:'售后修正边缘'}]});
      const revisedFiles = {effectKey:await upload('effect',revisedPng),psdKey:await upload('psd',revisedPsd),
        comparisonKey:await upload('comparison',revisedPng),flatSha256:createHash('sha256').update(revisedPng).digest('hex')};
      const revision = await submitFlatAndResume(job.version,revisedFiles);
      const buyerPsd = (version?:number) => source(req(buyer,undefined,version === undefined ? '' : `?version=${version}`),context);
      const buyerPng = (version:number) => effect(req(buyer,undefined,`?version=${version}&download=1`),context);
      async function checkBuyerList(versions:number[]) {
        const res = await listOrders(req(buyer,undefined,'?view=mine'));
        assert.equal(res.status,200);
        const row = (await res.json()).data.find((entry:{id:string})=>entry.id===order);
        const urls = versions.map(v=>`/api/dispatch/orders/${order}/approved-effect?version=${v}`);
        assert.equal(row.comparisonImageUrl,urls.at(-1));
        assert.deepEqual(row.deliveryVersions.map((v:{comparisonImageUrl:string})=>v.comparisonImageUrl),urls);
      }
      function checkDownload(response:Response, key:string, bytes:Buffer) {
        assert.equal(response.status,307);
        const url = new URL(response.headers.get('location')!);
        assert.match(url.searchParams.get('response-content-disposition') ?? '',/^attachment;/);
        assert.equal(url.pathname,'/'+key);
        assert.deepEqual(stored.get(url.pathname.slice(1)),bytes);
      }
      assert.equal(revision.activeTicketNo,1);
      assert.deepEqual(revision.starts.map((s:{plate:boolean;by:{name:string}})=>[s.plate,s.by.name]),[[false,'artist'],[true,'artist']]);
      await checkBuyerList([0]);
      checkDownload(await buyerPsd(),psdKey,psd);
      checkDownload(await buyerPng(0),effectKey,png);
      assert.equal((await buyerPsd(1)).status,404);
      assert.equal((await buyerPng(1)).status,404);
      const release = (buyerMessageId:string) => admin.POST(req(reviewer,{...approve(revision.version),buyerMessageId}));
      assert.equal((await release(ticketId)).status,409,'确认画面时已收到买家补充，不能按最初留言交付');
      for (let i=0;i<2;i++) {
        const delivered = await release(revision.latestBuyerMessageId);
        assert.equal(delivered.status,200);
        assert.equal((await delivered.json()).deliveryVersion,1);
      }
      const thread = (await (await conversation.GET(req(buyer),context)).json()).data;
      const resolved = thread.messages.find((m:{id:string})=>m.id===ticketId);
      assert.deepEqual([resolved.ticketState,resolved.ticketDelivery],['resolved',1]);
      assert.deepEqual(thread.timeline.filter((e:{kind:string})=>e.kind==='delivery').map((e:{version:number})=>e.version),[0,1]);
      assert.equal(thread.timeline.filter((e:{kind:string})=>e.kind==='receipt').length,1);
      assert.equal((await detail()).orderStatus,'completed');
      await checkBuyerList([0,1]);
      checkDownload(await buyerPsd(),revisedFiles.psdKey,revisedPsd);
      checkDownload(await buyerPsd(1),revisedFiles.psdKey,revisedPsd);
      checkDownload(await buyerPng(1),revisedFiles.effectKey,revisedPng);
      checkDownload(await buyerPsd(0),psdKey,psd);
      checkDownload(await buyerPng(0),effectKey,png);

      await round.test('a second ticket delivers the chosen hand edit, not the last upload or a prior ticket',async () => {
        const staff = await import('@/app/api/dispatch/orders/[id]/after-sale-work/staff-draft/route');
        const opened = await conversation.POST(req(buyer,{description:'第二次：改右侧底色',newTicket:true,clientId:randomUUID()}),context);
        assert.equal(opened.status,200);
        const secondTicket = (await opened.json()).data.messages.at(-1);
        assert.equal(secondTicket.ticketNo,2);
        const green = await sharp({create:{width:32,height:32,channels:3,background:'green'}}).png().toBuffer();
        const greenPsd = writePsdBuffer({width:32,height:32,children:[{name:'第二次返稿右侧'}]});
        const hand = new FormData();
        hand.set('effect',new File([new Uint8Array(green)],'手改.png'));
        hand.set('psd',new File([new Uint8Array(greenPsd)],'手改.psd'));
        hand.set('clientId',randomUUID());
        hand.set('ticketNo','2');
        hand.set('buyerMessageId',secondTicket.id);
        hand.set('deliveryVersion','0');
        assert.equal((await staff.POST(req(reviewer,hand),context)).status,409);
        hand.set('deliveryVersion','1');
        for (let i=0;i<2;i++) assert.equal((await staff.POST(req(reviewer,hand),context)).status,200);
        const chosen = await detail();
        assert.equal(chosen.activeTicketNo,2);
        const another = new FormData();
        another.set('action','replace');
        another.set('version',String(chosen.version));
        another.set('jobId',job.jobId);
        another.set('effect',new File([new Uint8Array(png)],'备选.png'));
        another.set('psd',new File([new Uint8Array(newPsd)],'备选.psd'));
        assert.equal((await admin.POST(req(reviewer,another))).status,200);
        const latest = await detail();
        assert.equal(latest.version,chosen.version+1);
        const adopt = (selectedVersion:number,buyerMessageId=secondTicket.id) =>
          admin.POST(req(reviewer,{...approve(latest.version),selectedVersion,buyerMessageId}));
        assert.equal((await adopt(revision.version)).status,409,'上一工单的稿件不能用于本次交付');
        assert.equal((await adopt(chosen.version,revision.latestBuyerMessageId)).status,409);
        await checkBuyerList([0,1]);
        checkDownload(await buyerPsd(),revisedFiles.psdKey,revisedPsd);
        assert.equal((await buyerPng(2)).status,404);
        assert.equal((await buyerPsd(2)).status,404);
        for (const result of await Promise.all([adopt(chosen.version),adopt(chosen.version)])) {
          assert.equal(result.status,200);
          assert.equal((await result.json()).deliveryVersion,2);
        }
        assert.equal((await adopt(latest.version)).status,409);
        await checkBuyerList([0,1,2]);
        const chosenSource = new URL(chosen.psdUrl).pathname.slice(1);
        checkDownload(await buyerPsd(),chosenSource,greenPsd);
        checkDownload(await buyerPsd(2),chosenSource,greenPsd);
        checkDownload(await buyerPng(2),new URL(chosen.effectUrl).pathname.slice(1),green);
        checkDownload(await buyerPng(1),revisedFiles.effectKey,revisedPng);
        checkDownload(await buyerPsd(1),revisedFiles.psdKey,revisedPsd);
        checkDownload(await buyerPng(0),effectKey,png);
        checkDownload(await buyerPsd(0),psdKey,psd);
        const readProgress = async (id:string) => (await (await conversation.GET(req(id,undefined,'?progress=1'),context)).json()).data;
        const buyerThread = await readProgress(buyer);
        assert.ok(!('ticketReviews' in buyerThread) && !('workingTask' in buyerThread));
        assert.deepEqual(buyerThread.messages.filter((m:{ticketNo?:number})=>m.ticketNo)
          .map((m:{ticketNo:number;ticketState:string;ticketDelivery:number})=>[m.ticketNo,m.ticketState,m.ticketDelivery]),
          [[1,'resolved',1],[2,'resolved',2]]);
        const staffThread = await readProgress(reviewer);
        assert.deepEqual(staffThread.ticketReviews.filter((e:{ticketNo:number})=>e.ticketNo===2)
          .map((e:{kind:string;number:number;version:number;deliveryVersion?:number})=>[e.kind,e.number,e.version,e.deliveryVersion]),
          [['submitted',1,chosen.version,2],['submitted',2,latest.version,undefined]]);
        assert.equal((await detail()).currentDraftVersion,chosen.version);
      });
    });
    for (const [index, designer] of [artist,otherArtist].entries()) {
      process.env.DISPATCH_AUTOMATION_DESIGNER_IDS = designer;
      const id = randomUUID();
      await pool.execute(`INSERT INTO dispatch_orders(id,order_number,user_id,title,source_image_url,material,delivery_hours,status,created_at)
        VALUES (?,?,?,'另一测试订单','https://dispatch-fixture.oss-cn-hangzhou.aliyuncs.com/new.png','磁吸翻盖皮套',24,'pending_assignment',NOW()-INTERVAL 5 MINUTE)`,[id,"DP"+id,buyer]);
      const next = (await (await worker(req("worker",{action:"claim",slots:2}))).json()).job;
      assert.equal(next.order.id,id);
      assert.deepEqual(next.artistChecks,index===0 ? [reusable,edgeReminder] : []);
      assert.equal(next.revisionNote,"");
      assert.deepEqual(next.revisionAttachments,[]);
    }
    const manualOrder=randomUUID(), manualContext={params:Promise.resolve({id:manualOrder})};
    await pool.execute(`INSERT INTO dispatch_orders(id,order_number,user_id,title,source_image_url,material,delivery_hours,status,designer_user_id,designer_name,delivered_at)
      VALUES (?,?,?,'人工单','image','模板',24,'delivered',?,'artist',UTC_TIMESTAMP())`,[manualOrder,"DP"+manualOrder,buyer,artist]);
    await pool.execute("UPDATE dispatch_orders SET comparison_image_url=? WHERE id=?",['https://dispatch-fixture.oss-cn-hangzhou.aliyuncs.com/legacy-effect.png',manualOrder]);
    await pool.execute("INSERT INTO dispatch_revision_messages(id,order_id,sender_id,sender_role,message_text,attachments,created_at) VALUES (?,?,?,'buyer','原始对话','[]',UTC_TIMESTAMP())",[randomUUID(),manualOrder,buyer]);
    const manual=await import("@/app/api/dispatch/orders/[id]/after-sale-work/manual-draft/route");
    assert.equal((await afterSales.GET(req(buyer),manualContext)).status,403);
    const form=new FormData();
    form.set("clientId",randomUUID());form.set("note","接待确认后下发的简报"); form.set("deliveryVersion","0");
    form.set("files",new File([new Uint8Array(png)],"重点.png"));
    assert.equal((await afterSales.POST(req(artist,form),manualContext)).status,403);
    assert.equal((await changeOwner(reviewer,{action:"claim"},manualContext)).status,403);
    assert.equal((await afterSales.POST(req(second,form),manualContext)).status,403);
    assert.equal((await conversation.GET(req(second),manualContext)).status,403);
    assert.equal((await conversation.POST(req(second,{description:"尝试接待"}),manualContext)).status,403);
    const attachmentKey = "uploads/dispatch-revision-psd/" + reviewer + "/" + randomUUID() + ".psd";
    stored.set(attachmentKey,psd);
    const attachment = {name:"标注.psd",size:psd.length,url:"https://dispatch-fixture.oss-cn-hangzhou.aliyuncs.com/"+attachmentKey};
    assert.equal((await conversation.POST(req(reviewer,{description:"接待已开始",attachments:[attachment]}),manualContext)).status,200);
    for (const viewer of [buyer,reviewer,supervisor]) {
      const thread = (await (await conversation.GET(req(viewer),manualContext)).json()).data;
      const reply = thread.messages.find((m:{text:string}) => m.text === "接待已开始");
      if (viewer !== buyer) {
        assert.equal(reply.sender.name,"reviewer");
        assert.ok(reply.attachments[0].url.includes(reviewer));
      } else {
        assert.deepEqual(reply.sender,{name:"客服",avatar:null,isVip:false});
        assert.ok(!JSON.stringify(reply).includes(reviewer));
        const file = await conversation.GET(req(viewer,undefined,new URL(reply.attachments[0].url,"http://localhost").search),manualContext);
        assert.equal(file.status,200);
        assert.equal(file.headers.has("location"),false);
        assert.equal(file.headers.get("content-type"),"image/webp");
      }
    }
    assert.equal((await afterSales.PATCH(req(second,{deliveryVersion:0,jobVersion:1,ticketNo:null}),manualContext)).status,403);

    assert.equal((await (await afterSales.GET(req(reviewer),manualContext)).json()).data.checkArtist,null);
    form.set("artistCheck","edges");form.set("checkArtistId",artist);
    assert.equal((await afterSales.POST(req(reviewer,form),manualContext)).status,409);
    form.delete("artistCheck");form.delete("checkArtistId");
    assert.equal((await afterSales.POST(req(reviewer,form),manualContext)).status,200);
    const again=await afterSales.POST(req(reviewer,form),manualContext);
    assert.equal(again.status,200);
    const manualJob=(await again.json()).jobId;
    const {data:artistInbox}=await (await afterSales.GET(req(artist),manualContext)).json();
    assert.equal(artistInbox.manualTask.note,"接待确认后下发的简报");
    assert.ok(!JSON.stringify(artistInbox).includes("原始对话"));
    assert.ok(!JSON.stringify(artistInbox.manualTask.attachments).includes('"key"'));
    const manualFiles=new FormData();
    manualFiles.set("clientId",randomUUID());manualFiles.set("version",String(artistInbox.manualTask.version));
    manualFiles.set("effect",new File([new Uint8Array(png)],"效果图.png"));
    assert.equal((await manual.POST(req(artist,manualFiles),manualContext)).status,400);
    manualFiles.set("psd",new File([new Uint8Array(psd)],"画师.psd"));
    for (const identity of [buyer,reviewer,second]) assert.equal((await manual.POST(req(identity,manualFiles),manualContext)).status,403);
    const beforeManual = stored.size;
    for (const [image,sourceFile] of [[brokenPng,psd],[png,brokenPsd]]) {
      manualFiles.set('effect',new File([new Uint8Array(image)],'效果图.png'));
      manualFiles.set('psd',new File([new Uint8Array(sourceFile)],'画师.psd'));
      assert.equal((await manual.POST(req(artist,manualFiles),manualContext)).status,400);
      assert.equal(stored.size,beforeManual,'整组返稿通过校验后才能写入存储');
    }
    manualFiles.set('effect',new File([new Uint8Array(png)],'效果图.png'));
    manualFiles.set('psd',new File([new Uint8Array(psd)],'画师.psd'));
    assert.equal((await manual.POST(req(artist,manualFiles),manualContext)).status,200);
    assert.equal((await manual.POST(req(artist,manualFiles),manualContext)).status,200);
    const manualItem=(await (await admin.GET(req(reviewer,undefined,"?job="+manualJob))).json()).items[0];
    assert.deepEqual(manualItem.priorDeliveries.map((d:{version:number;url:string})=>[d.version,d.url]),
      [[0,`/api/dispatch/orders/${manualOrder}/delivery-image?version=0`]]);
    assert.equal(manualItem.decisions.length,0,'人工首稿不冒充审稿决策');
    const deliveryImage = await import('@/app/api/dispatch/orders/[id]/delivery-image/route');
    const originalManual = await deliveryImage.GET(req(reviewer,undefined,'?version=0'),manualContext);
    assert.equal(originalManual.status,307);
    assert.equal(new URL(originalManual.headers.get('location')!).pathname,'/legacy-effect.png');
    assert.equal(manualItem.workHistory.length,1);assert.equal(manualItem.workHistory[0].artistCheck,undefined);assert.equal(manualItem.drafts[0].source,"artist");
    assert.equal((await effect(req(buyer,undefined,"?version=1"),manualContext)).status,404);
    assert.equal((await admin.POST(req(reviewer,{action:"approve",jobId:manualJob,version:manualItem.version}))).status,200);
    assert.equal((await effect(req(buyer,undefined,"?version=1"),manualContext)).status,200);
    const staffDraft=await import("@/app/api/dispatch/orders/[id]/after-sale-work/staff-draft/route");
    const manualApplication = await conversation.POST(req(buyer,{description:'请修边',newTicket:true,clientId:randomUUID()}),manualContext);
    assert.equal(manualApplication.status,200);
    const manualTicket = (await manualApplication.json()).data.messages.at(-1);
    assert.equal(manualTicket.ticketNo,1);
    const manualTicketId = manualTicket.id;
    manualFiles.set("clientId",randomUUID()); manualFiles.set("ticketNo","1"); manualFiles.set("deliveryVersion","1");
    for (const identity of [buyer,artist,second]) assert.equal((await staffDraft.POST(req(identity,manualFiles),manualContext)).status,403);
    manualFiles.set("ticketNo","2");
    assert.equal((await staffDraft.POST(req(reviewer,manualFiles),manualContext)).status,409);
    manualFiles.set("ticketNo","1");
    const beforeStaleDraft = stored.size;
    manualFiles.set('buyerMessageId',ticketId);
    const staleDraft = await staffDraft.POST(req(reviewer,manualFiles),manualContext);
    assert.equal(staleDraft.status,409);
    assert.equal((await staleDraft.json()).code,'BUYER_MESSAGE_CHANGED');
    assert.equal(stored.size,beforeStaleDraft,'过期手改稿不能写入存储');
    manualFiles.set('buyerMessageId',manualTicketId);
    for (let i=0;i<2;i++) {
      const result=await staffDraft.POST(req(reviewer,manualFiles),manualContext);
      assert.equal(result.status,200); assert.equal((await result.json()).status,"review");
    }
    const revised=(await (await admin.GET(req(reviewer,undefined,"?job="+manualJob))).json()).items[0];
    assert.deepEqual(revised.priorDeliveries,manualItem.priorDeliveries,'归档后不丢人工首稿，不重复统计审核交付');
    assert.equal(revised.drafts.filter((d:{source:string})=>d.source==="replacement").length,1);
    assert.equal((await effect(req(buyer,undefined,"?version=2"),manualContext)).status,404);
    assert.equal((await effect(req(buyer,undefined,"?version=1"),manualContext)).status,200);
    assert.equal(revised.activeTicketNo,1);
    const staffThread = (await (await conversation.GET(req(reviewer),manualContext)).json()).data;
    assert.equal(staffThread.workingTask.staffDraft,true);
    assert.equal(staffThread.workingTask.jobVersion,revised.version);
    assert.equal((await (await conversation.GET(req(buyer),manualContext)).json()).data.workingTask,undefined);
    assert.ok(revised.latestBuyerMessageId);
    assert.equal(revised.drafts[0].obsolete,true);
    assert.equal(revised.drafts.at(-1).obsolete,false);
    const release = (buyerMessageId?:string) => admin.POST(req(reviewer,{action:'approve',jobId:manualJob,version:revised.version,buyerMessageId}));
    assert.equal((await release()).status,409);
    function checkBrief(identity:string, ticket:number, lastId:string) {
      const request = req(identity,undefined,'?review=1');
      request.headers.set('x-review-brief',`${ticket}:${lastId}`);
      return conversation.GET(request,manualContext);
    }
    assert.equal((await checkBrief(buyer,1,revised.latestBuyerMessageId)).status,403);
    assert.deepEqual(await (await checkBrief(reviewer,1,revised.latestBuyerMessageId)).json(),{success:true,unchanged:true});
    const supplement = await conversation.POST(req(buyer,{description:'只改右边', quotedTicket:1, clientId:randomUUID()}),manualContext);
    assert.equal(supplement.status,200);
    const changedBrief = await (await checkBrief(reviewer,1,revised.latestBuyerMessageId)).json();
    assert.equal(changedBrief.data.messages.at(-1).text,'只改右边');
    assert.equal(changedBrief.data.messages.at(-1).createdAt,(await supplement.clone().json()).data.messages.at(-1).createdAt);
    assert.equal(changedBrief.data.workingTask.ticketNo,1);
    assert.equal(changedBrief.data.messages.at(-1).attachments,undefined);
    assert.equal((await release(revised.latestBuyerMessageId)).status,409);
    assert.equal((await effect(req(buyer,undefined,'?version=2'),manualContext)).status,404);
    const fresh=(await (await admin.GET(req(reviewer,undefined,'?job='+manualJob))).json()).items[0];
    assert.equal(fresh.latestBuyerMessageId,(await supplement.json()).data.messages.at(-1).id);
    assert.equal((await release(fresh.latestBuyerMessageId)).status,200);
    assert.equal((await effect(req(buyer,undefined,"?version=2"),manualContext)).status,200);
    const [tickets]=await pool.query<mysql.RowDataPacket[]>("SELECT ticket_state,ticket_delivery FROM dispatch_revision_messages WHERE order_id=? AND ticket_no=1",[manualOrder]);
    assert.equal(tickets[0].ticket_state,"resolved"); assert.equal(tickets[0].ticket_delivery,2);
    assert.equal((await confirm(req(buyer,{deliveryVersion:2}),manualContext)).status,200);
    const receivedThread = (await (await conversation.GET(req(buyer),manualContext)).json()).data;
    const receivedFile = receivedThread.messages.find((m:{text:string})=>m.text==="接待已开始").attachments[0];
    assert.equal(receivedFile.kind,"psd");
    assert.ok(!receivedFile.url.includes(reviewer));
    const originalPsd = await conversation.GET(req(buyer,undefined,new URL(receivedFile.url,"http://localhost").search),manualContext);
    assert.deepEqual(Buffer.from(await originalPsd.arrayBuffer()),psd);
    assert.match(originalPsd.headers.get("content-disposition") ?? "",/^attachment;/);

    await pool.execute("UPDATE users SET ordinary_cents=2000 WHERE id=?", [buyer]);
    const removed = await publish(req(buyer, {requestId:randomUUID(), title:"移除默认模板", material:"透明壳",
      materialTemplate:{none:true}, sourceImageUrl:"https://dispatch-fixture.oss-cn-hangzhou.aliyuncs.com/snow.png",
      deliveryHours:24, allowMarketListing:true, expectedCents:390}));
    assert.equal(removed.status,200);
    const removedId = (await removed.json()).data.id;
    await pool.execute("UPDATE dispatch_orders SET created_at=NOW() - INTERVAL 4 MINUTE WHERE id=?", [removedId]);
    const removedJob = (await (await worker(req("worker",{action:"claim",slots:3}))).json()).job;
    assert.equal(removedJob.order.id,removedId);
    assert.equal(removedJob.order.templateRequired,false);
    assert.equal(removedJob.order.imageOnly,false);
    assert.equal(removedJob.templateUrl,null);

    const flatOrder = {requestId:randomUUID(),title:'仅成稿',material:'通用',materialTemplate:{imageOnly:true},
      sourceImageUrl:'https://dispatch-fixture.oss-cn-hangzhou.aliyuncs.com/flat.png',deliveryHours:24,
      allowMarketListing:true,expectedCents:390,note:'保留原图的实底'};
    const flatResponse = await publish(req(buyer,flatOrder));
    assert.equal(flatResponse.status,200);
    const flatId = (await flatResponse.json()).data.id;
    assert.equal((await publish(req(buyer,{...flatOrder,materialTemplate:undefined}))).status,400);
    const flatContext = {params:Promise.resolve({id:flatId})};
    assert.equal((await changeOwner(reviewer,{action:'claim'},flatContext)).status,403);
    await pool.execute('UPDATE dispatch_orders SET created_at=NOW() - INTERVAL 4 MINUTE WHERE id=?',[flatId]);
    const claimFlat = async (twoStage:boolean) => (await (await worker(req('worker',{action:'claim',slots:4,twoStage}))).json()).job;
    assert.equal(await claimFlat(false),null);
    job = await claimFlat(true);
    assert.equal(job.order.id,flatId);
    assert.equal(job.order.imageOnly,true);
    assert.equal(job.order.note,flatOrder.note);
    assert.equal(job.templateUrl,null);
    assert.equal(job.flatStage,'preview');
    const ready = {action:'flat',jobId:job.jobId,lease:job.lease,version:job.version,
      effectKey:await upload('effect',png),comparisonKey:await upload('comparison',png),checks:{flatSha256,flatStage:'approved'}};
    for (let i=0;i<2;i++) assert.equal((await worker(req('worker',ready))).status,200);
    const finalArt = await detail();
    assert.equal(finalArt.imageOnly,true);
    assert.equal(finalArt.checks.flatStage,undefined);
    assert.equal(finalArt.drafts.length,1);
    assert.equal(finalArt.psdUrl,null);
    const decisionFor = (action:string,version=finalArt.version) => admin.POST(req(reviewer,{jobId:job.jobId,version,action}));
    assert.equal((await decisionFor('plate')).status,409);
    const replacement = new FormData();
    replacement.set('action','replace'); replacement.set('jobId',job.jobId); replacement.set('version',String(finalArt.version));
    replacement.set('psd',new File([new Uint8Array(psd)],'unneeded.psd'));
    assert.equal((await admin.POST(req(reviewer,replacement))).status,400);
    replacement.delete('psd'); replacement.set('effect',new File([new Uint8Array(brokenPng)],'replacement.png'));
    const beforeReplacement = stored.size;
    assert.equal((await admin.POST(req(reviewer,replacement))).status,400);
    assert.equal(stored.size,beforeReplacement);
    replacement.set('effect',new File([new Uint8Array(png)],'replacement.png'));
    assert.equal((await admin.POST(req(reviewer,replacement))).status,200);
    const latest = await detail();
    assert.equal(latest.drafts.length,2);
    assert.equal(latest.psdUrl,null);
    assert.equal((await decisionFor('approve')).status,409);
    for (let i=0;i<2;i++) assert.equal((await decisionFor('approve',latest.version)).status,200);
    assert.equal((await effect(req(buyer,undefined,'?version=0'),flatContext)).status,200);
    assert.equal((await (await afterSales.GET(req(reviewer),flatContext)).json()).data.imageOnly,true);
    const flatTicketId = randomUUID();
    await pool.execute("INSERT INTO dispatch_revision_messages(id,order_id,sender_id,sender_role,message_text,attachments,ticket_no,ticket_state,created_at) VALUES (?,?,?,'buyer','请调整线宽','[]',1,'open',UTC_TIMESTAMP())",[flatTicketId,flatId,buyer]);
    const hand = new FormData();
    hand.set('buyerMessageId',flatTicketId);
    hand.set('clientId',randomUUID()); hand.set('ticketNo','1'); hand.set('deliveryVersion','0');
    hand.set('effect',new File([new Uint8Array(brokenPng)],'revision.png'));
    const beforeHand = stored.size;
    assert.equal((await staffDraft.POST(req(reviewer,hand),flatContext)).status,400);
    assert.equal(stored.size,beforeHand);
    hand.set('effect',new File([new Uint8Array(png)],'revision.png'));
    assert.equal((await staffDraft.POST(req(reviewer,hand),flatContext)).status,200);
    const returned = await detail();
    assert.equal((await admin.POST(req(reviewer,{jobId:job.jobId,action:'approve',version:returned.version,buyerMessageId:returned.latestBuyerMessageId}))).status,200);
    assert.equal((await confirm(req(buyer,{deliveryVersion:1}),flatContext)).status,200);
    assert.equal((await source(req(buyer),flatContext)).status,404);
    const [flatHistory] = await pool.query<mysql.RowDataPacket[]>('SELECT version, source_file_key FROM dispatch_delivery_versions WHERE order_id=? ORDER BY version',[flatId]);
    assert.deepEqual(flatHistory.map(row=>[row.version,row.source_file_key]),[[0,null],[1,null]]);
    const [listing] = await pool.query<mysql.RowDataPacket[]>('SELECT * FROM market_items WHERE dispatch_order_id=?',[flatId]);
    assert.equal(listing.length,1);
    const [flatArchive] = (await (await worker(req('worker',{action:'archivedDeliveries',jobIds:[job.jobId]}))).json()).deliveries;
    assert.equal(flatArchive.deliveryVersion,1);
    assert.equal(flatArchive.psdKey,null);
    assert.equal(listing[0].status,'pending');
    assert.equal(listing[0].seller_id,otherArtist);
    assert.equal(listing[0].source_image_url,'dispatch-market-file:' + flatArchive.effectKey);
    assert.equal(listing[0].preview_image_url,listing[0].source_image_url);
    assert.equal(listing[0].psd_url,null);
    assert.equal(listing[0].psd_file_name,null);
    const marketDownload=(await import('@/app/api/market/download/route')).GET;
    assert.equal((await marketDownload(req(artist,undefined,'?itemId='+listing[0].id+'&type=image'))).status,403);
    assert.equal((await marketDownload(req(otherArtist,undefined,'?itemId='+listing[0].id+'&type=psd'))).status,404);
    assert.equal((await marketDownload(req(otherArtist,undefined,'?itemId='+listing[0].id+'&type=image'))).status,200);
    assert.deepEqual((await detail()).priorDeliveries,[]);
    // Simulate an older image-only delivery where the review snapshot was never archived.
    await pool.execute('DELETE FROM dispatch_automation_drafts WHERE job_id=? AND review_version=?',[job.jobId,latest.version]);
    const missingSnapshot = await detail();
    assert.equal(missingSnapshot.decisions.length,2);
    assert.deepEqual(missingSnapshot.priorDeliveries.map((d:{url:string})=>d.url),
      [`/api/dispatch/orders/${flatId}/approved-effect?version=0`]);

    const deliver=(await import('@/app/api/dispatch/orders/[id]/deliver/route')).POST;
    const uploadFile=(await import('@/app/api/upload/file/route')).POST;
    function uploadComparison(actor: string, createMaterial=false, bytes: Buffer=png) {
      const body=new FormData();
      body.set('file',new Blob([new Uint8Array(bytes)],{type:'image/png'}),'effect.png');
      body.set('folder','dispatch-comparisons');
      body.set('createMaterial',String(createMaterial));
      return uploadFile(req(actor,body));
    }
    const countBeforeUpload=stored.size;
    assert.equal((await uploadComparison(buyer)).status,403);
    assert.equal((await uploadComparison(artist,true)).status,400);
    assert.equal((await uploadComparison(artist,false,Buffer.alloc(15*1024*1024+1))).status,400);
    assert.equal((await uploadComparison(artist,false,brokenPng)).status,400);
    assert.equal(stored.size,countBeforeUpload);
    const imageUpload=await uploadComparison(artist);
    assert.equal(imageUpload.status,200);
    const {key:imageKey,url:comparisonImageUrl,material}=(await imageUpload.json()).data;
    assert.ok(imageKey.startsWith(`dispatch-comparisons/${artist}/`));
    assert.equal(new URL(comparisonImageUrl).pathname,'/'+imageKey);
    assert.equal(material,null);
    assert.deepEqual(stored.get(imageKey),png);
    const uploadSource=(await import('@/app/api/dispatch/orders/[id]/source-file/route')).POST;
    const {standardMaterialTemplate}=await import('@/lib/dispatchTemplates');
    for (const selection of [{id:standardMaterialTemplate('通用')!.id},template]) {
      const id=randomUUID(), ctx={params:Promise.resolve({id})};
      await pool.execute(`INSERT INTO dispatch_orders(id,order_number,user_id,title,source_image_url,material,material_template,delivery_hours,status,designer_user_id,designer_name)
        VALUES (?,?,?,'手工首稿','image',?,?,24,'in_progress',?,'artist')`,[id,'DP'+id,buyer,'key' in selection?'自定义':'通用',JSON.stringify(selection),artist]);
      const sourceBody = new FormData();
      const beforeSource = stored.size;
      sourceBody.set('file',new File([new Uint8Array(brokenPsd)],'首稿.psd'));
      assert.equal((await uploadSource(req(artist,sourceBody),ctx)).status,400);
      assert.equal(stored.size,beforeSource);
      sourceBody.set('file',new File([new Uint8Array(psd)],'首稿.psd'));
      const sourceUpload=await uploadSource(req(artist,sourceBody),ctx);
      assert.equal(sourceUpload.status,200);
      const sourceFileKey=(await sourceUpload.json()).data.key;
      assert.deepEqual(stored.get(sourceFileKey),psd);
      for (const partial of [{comparisonImageUrl},{sourceFileKey}]) assert.equal((await deliver(req(artist,partial),ctx)).status,409);
      const [untouched]=await pool.query<mysql.RowDataPacket[]>('SELECT status FROM dispatch_orders WHERE id=?',[id]);
      assert.equal(untouched[0].status,'in_progress');
      const complete={comparisonImageUrl,sourceFileKey,clientId:randomUUID()};
      assert.equal((await deliver(req(artist,{...complete,comparisonImageUrl:comparisonImageUrl.replace('/dispatch-comparisons/','/uploads/')}),ctx)).status,400);
      for (let i=0;i<2;i++) assert.equal((await deliver(req(artist,complete),ctx)).status,200);
      const [delivered]=await pool.query<mysql.RowDataPacket[]>('SELECT version,source_file_key,comparison_image_url FROM dispatch_delivery_versions WHERE order_id=?',[id]);
      assert.deepEqual(delivered,[{version:0,source_file_key:sourceFileKey,comparison_image_url:comparisonImageUrl.split('?')[0]}]);
    }

    // A legacy worker can finish an unmarked job while the new protocol is rolling out.
    const legacyOrder=randomUUID();
    await pool.execute(`INSERT INTO dispatch_orders(id,order_number,user_id,title,source_image_url,material,delivery_hours,status,created_at)
      VALUES (?,?,?,'旧制作端兼容','https://dispatch-fixture.oss-cn-hangzhou.aliyuncs.com/old.png','磁吸翻盖皮套',24,'pending_assignment',NOW()-INTERVAL 5 MINUTE)`,[legacyOrder,"DP"+legacyOrder,buyer]);
    job=(await (await worker(req("worker",{action:"claim",twoStage:undefined,slots:4}))).json()).job;
    assert.equal(job.order.id,legacyOrder);
    assert.equal(job.flatStage,undefined);
    const legacyEffect=await upload("effect",png),legacyPsd=await upload("psd",psd);
    assert.equal((await worker(req("worker",{action:"submit",jobId:job.jobId,lease:job.lease,effectKey:legacyEffect,psdKey:legacyPsd}))).status,200);
    assert.equal((await detail()).checks.flatStage,undefined);

    await t.test('single review: a buyer order produces one reviewable image/PSD pair and one authorized delivery',async t=>{
      process.env.DISPATCH_SINGLE_REVIEW='1';
      t.after(()=>{delete process.env.DISPATCH_SINGLE_REVIEW;});
      const placed=await publish(req(buyer,{requestId:randomUUID(),title:'成稿合并送审',material:'透明 PC 硬壳',materialTemplate:template,
        sourceImageUrl:'https://dispatch-fixture.oss-cn-hangzhou.aliyuncs.com/cover.png',deliveryHours:24,
        allowMarketListing:true,expectedCents:390,note:'保留实底，不要镂空'}));
      assert.equal(placed.status,200);
      const id=(await placed.json()).data.id, ctx={params:Promise.resolve({id})};
      assert.equal((await changeOwner(reviewer,{action:'claim'},ctx)).status,403);
      await pool.execute('UPDATE dispatch_orders SET created_at=NOW() - INTERVAL 4 MINUTE WHERE id=?',[id]);
      job=(await (await worker(req('worker',{action:'claim',slots:4,singleReview:true}))).json()).job;
      assert.equal(job.order.id,id);
      assert.equal(job.order.note,'保留实底，不要镂空');
      assert.equal(job.order.templateName,template.name);
      assert.equal(job.singleReview,true);
      const before=await detail();
      assert.equal(before.singleReview,true);
      assert.equal(before.drafts.length,0);
      const identity={jobId:job.jobId,lease:job.lease};
      const effectKey=await upload('effect',png),comparisonKey=await upload('comparison',png);
      assert.equal((await worker(req('worker',{...identity,action:'flat',version:job.version,effectKey,comparisonKey}))).status,409);
      const pixel={width:32,height:32,data:new Uint8ClampedArray(await sharp(png).ensureAlpha().raw().toBuffer())};
      const layered=writePsdBuffer({width:32,height:32,imageData:pixel,children:[{name:'实底印花',imageData:pixel}]});
      const psdKey=await upload('psd',layered);
      const costs = (await import('@/app/api/admin/dispatch-orders/artist-usage/route')).GET;
      const readCosts = (actor:string) => costs(req(actor,undefined,'?orderId='+id));
      const usage = {turns:4,missingTurns:0,inputTokens:2100,cachedInputTokens:500,outputTokens:320,reasoningOutputTokens:25,
        googleImages:2,gptImages:1,reusedImages:2,unknownImages:0,imageInputTokens:32,imageOutputTokens:230,imageTokens:262,
        imageCostMicros:28000,unpricedImages:1,artistCostMicros:0,unpricedTurns:4};
      const submit={...identity,action:'submit',effectKey,comparisonKey,psdKey,briefVersion:job.version,usage,
        briefNoteHash:createHash('sha256').update(job.revisionNote).digest('hex'),
        checks:{flatSha256:createHash('sha256').update(png).digest('hex'),photoshopReopened:true,visualPassed:true,hollow:false,templateApplied:true}};
      assert.equal((await worker(req('worker',{...submit,briefNoteHash:undefined}))).status,400);
      assert.equal((await detail()).drafts.length,0);
      assert.deepEqual(await (await readCosts(reviewer)).json(), {usage:null});
      for (let i=0;i<2;i++) assert.equal((await worker(req('worker',submit))).status,200);
      assert.deepEqual(await (await readCosts(reviewer)).json(), {usage:{...usage,incompleteAttempts:0}});
      for (const role of [buyer,artist]) assert.equal((await readCosts(role)).status,403);
      const review=await detail();
      assert.equal(review.checks.usage,undefined);
      assert.equal(review.status,'review');
      assert.equal(review.checks.singleReview,true);
      assert.equal(review.checks.flatStage,undefined);
      assert.equal(review.drafts.length,1);
      assert.equal(new URL(review.effectUrl).pathname,'/'+effectKey);
      assert.equal(new URL(review.psdUrl).pathname,'/'+psdKey);
      assert.equal(new URL(review.comparisonUrl).pathname,'/'+comparisonKey);
      const preview=await layers(req(reviewer,undefined,`?jobId=${job.jobId}&version=${review.version}`));
      assert.equal(preview.status,200);
      assert.equal((await preview.json()).layers[0].name,'实底印花');
      assert.equal((await source(req(buyer),ctx)).status,403);
      assert.equal((await effect(req(buyer,undefined,'?version=0'),ctx)).status,404);
      assert.equal((await admin.POST(req(reviewer,{action:'plate',jobId:job.jobId,version:review.version}))).status,409);
      for (let i=0;i<2;i++) assert.equal((await admin.POST(req(reviewer,approve(review.version)))).status,200);
      assert.equal((await detail()).decisions.length,1);
      assert.equal((await source(req(buyer),ctx)).status,403);
      assert.equal((await confirm(req(buyer,{}),ctx)).status,200);
      const received=await source(req(buyer),ctx);
      assert.equal(received.status,307);
      assert.equal(new URL(received.headers.get('location')!).pathname,'/'+psdKey);
      assert.deepEqual(stored.get(psdKey),layered);
      assert.deepEqual(stored.get(effectKey),png);
    });

    await t.test('a layer-only review is pinned to the last complete worker pair and cannot become a paid redraw', async t => {
      process.env.DISPATCH_SINGLE_REVIEW='1';
      t.after(()=>{delete process.env.DISPATCH_SINGLE_REVIEW;});
      const id=randomUUID();
      await pool.execute(`INSERT INTO dispatch_orders(id,order_number,user_id,title,source_image_url,material,delivery_hours,status,created_at)
        VALUES (?,?,?,'仅修改分层','https://dispatch-fixture.oss-cn-hangzhou.aliyuncs.com/test.png','通用',24,'pending_assignment',NOW()-INTERVAL 5 MINUTE)`,[id,'DP'+id,buyer]);
      const claim = async (layerRevision?:boolean) => (await (await worker(req('worker',{action:'claim',slots:4,singleReview:true,layerRevision}))).json()).job;
      job=await claim();
      assert.equal(job.order.id,id);
      assert.equal('revisionMode' in job,false);
      const sha=(value:Buffer|string)=>createHash('sha256').update(value).digest('hex');
      const checks={flatSha256:sha(png),photoshopReopened:true,visualPassed:true,hollow:false};
      const makeSubmission=async()=>({action:'submit',jobId:job.jobId,lease:job.lease,briefVersion:job.version,
        briefNoteHash:sha(job.revisionNote),effectKey:await upload('effect',png),psdKey:await upload('psd',psd),comparisonKey:await upload('comparison',png)});
      const first=await makeSubmission();
      assert.equal((await worker(req('worker',{...first,checks:{...checks,revisionMode:'layers',layerRevision:{draftVersion:9}}}))).status,200);
      const review=await detail();
      assert.equal(review.canReviseLayers,true);
      assert.equal(review.checks.revisionMode,undefined);
      assert.equal(review.checks.layerRevision,undefined);
      const note='文字和主体分别放入独立组';
      const decision={action:'revise',jobId:job.jobId,version:review.version,note,revisionMode:'layers'};
      const decide = (fields:object) => admin.POST(req(reviewer,{...decision,...fields}));
      assert.equal((await decide({selectedVersion:review.version-1})).status,409);
      assert.equal((await decide({revisionMode:'unknown'})).status,400);
      assert.equal((await decide({attachments:['bad']})).status,400);
      assert.equal((await decide({note:'整单改为镂空'})).status,409);
      const savedPsd=stored.get(first.psdKey)!;
      stored.delete(first.psdKey);
      assert.equal((await decide({})).status,409);
      assert.equal((await detail()).status,'review');
      stored.set(first.psdKey,savedPsd);
      const form=revise(review.version,note,1);
      form.set('revisionMode','layers');
      form.set('selectedVersion',String(review.version));
      const before=stored.size;
      assert.equal((await admin.POST(req(reviewer,form))).status,400);
      assert.equal(stored.size,before);
      form.delete('files');
      assert.equal((await admin.POST(req(reviewer,form))).status,200);
      const queue=await detail();
      assert.equal(queue.revisionMode,'layers');
      assert.equal(queue.reviewHistory.at(-1).revisionMode,'layers');
      assert.equal(queue.drafts.at(-1).status,'returned');
      assert.equal((await decide({})).status,409);
      const supplement=revise(queue.version,'补充文字',0);
      supplement.set('action','supplement');
      assert.equal((await admin.POST(req(reviewer,supplement))).status,409);
      assert.equal(await claim(),null);
      job=await claim(true);
      assert.equal(job.revisionMode,'layers');
      assert.equal(job.roundRevisionNote,note);
      assert.equal(job.flatSha256,checks.flatSha256);
      assert.equal(new URL(job.previousEffectUrl).pathname,'/'+first.effectKey);
      assert.equal(new URL(job.previousPsdUrl).pathname,'/'+first.psdKey);
      const brief=await (await worker(req('worker',{action:'brief',jobId:job.jobId,lease:job.lease,version:job.version}))).json();
      assert.equal(brief.revisionMode,'layers');
      const newFiles=await makeSubmission();
      const locked={...checks,layersOnlyRevision:true,generation:[]};
      const submit=(extra:object)=>worker(req('worker',{...newFiles,checks:locked,...extra}));
      assert.equal((await submit({checks})).status,409);
      assert.equal((await submit({checks:{...locked,flatSha256:sha('changed')}})).status,409);
      assert.equal((await submit({checks:{...locked,generation:[1]}})).status,409);
      assert.equal((await submit({briefNoteHash:sha('changed')})).status,409);
      assert.equal((await submit({psdKey:first.psdKey})).status,409);
      for(let i=0;i<2;i++) assert.equal((await submit({})).status,200);
      const updated=await detail();
      assert.equal(updated.status,'review');
      assert.equal(updated.drafts.length,2);
      assert.equal(updated.revisionMode,undefined);
      assert.equal(updated.canReviseLayers,true);
      assert.equal(new URL(updated.effectUrl).pathname,'/'+first.effectKey);
      assert.equal(new URL(updated.psdUrl).pathname,'/'+newFiles.psdKey);
      assert.equal((await decide({version:updated.version,revisionMode:'artwork',note:'调整文字颜色'})).status,200);
      job=await claim();
      assert.equal(job.revisionMode,'artwork');
      assert.equal((await worker(req('worker',{...await makeSubmission(),checks}))).status,200);
    });

    await t.test('only the buyer can replace the active PSD; reviewer and worker get the verified replacement', async () => {
      const update = (await import('@/app/api/dispatch/orders/[id]/requirements/route')).POST;
      const id = randomUUID(), ctx = {params:Promise.resolve({id})};
      await pool.execute(`INSERT INTO dispatch_orders(id,order_number,user_id,title,source_image_url,material,material_template,delivery_hours,status,created_at)
        VALUES (?,?,?,'制作中替换模板','https://dispatch-fixture.oss-cn-hangzhou.aliyuncs.com/test.png','通用',?,24,'pending_assignment',NOW()-INTERVAL 5 MINUTE)`,
      [id,'DP'+id,buyer,JSON.stringify(template)]);
      const first = await claimFlat(true);
      assert.equal(first.order.id,id);
      assert.equal(new URL(first.templateUrl).pathname,'/'+template.key);
      assert.equal(first.order.material,'自定义');
      assert.equal(first.order.customMaterial,template.name);
      const preview = (version:number, suffix='') => layers(req(reviewer,undefined,
        `?jobId=${first.jobId}&version=${version}&template=custom${suffix}`));
      const layerName = async (version:number) => {
        const response = await preview(version);
        assert.equal(response.status,200);
        return (await response.json()).layers[0].name;
      };
      assert.equal(await layerName(first.version),'定位线');

      const edit = (owner=buyer) => ({requestId:randomUUID(),revision:'0',materialTemplate:{
        key:`dispatch-templates/users/${owner}/${randomUUID()}.psd`,name:'客户新版.psd'}});
      const valid = edit(), damaged = edit(), other = edit(artist);
      const pixel = {width:32,height:32,data:new Uint8ClampedArray(32*32*4).fill(255)};
      stored.set(valid.materialTemplate.key,writePsdBuffer({width:32,height:32,imageData:pixel,children:[{name:'新版白墨',imageData:pixel}]}));
      stored.set(damaged.materialTemplate.key,Buffer.from('8BPS'));
      const readsBefore = psdReads.length;
      assert.equal((await update(req('',valid),ctx)).status,401);
      assert.equal((await update(req(artist,other),ctx)).status,404);
      assert.equal((await update(req(buyer,other),ctx)).status,400);
      const crossSite = req(buyer,valid);
      crossSite.headers.set('sec-fetch-site','cross-site');
      assert.equal((await update(crossSite,ctx)).status,403);
      assert.equal(psdReads.length,readsBefore);
      assert.equal((await update(req(buyer,damaged),ctx)).status,422);
      assert.equal(psdReads.at(-1),damaged.materialTemplate.key);
      assert.equal(await layerName(first.version),'定位线');

      for (let i=0; i<2; i++) assert.equal((await update(req(buyer,valid),ctx)).status,200);
      assert.equal((await preview(first.version)).status,409);
      assert.equal(await layerName(first.version+1),'新版白墨');
      const image = await preview(first.version+1,'&layer=1');
      assert.equal(image.status,200);
      assert.equal((await sharp(Buffer.from(await image.arrayBuffer())).metadata()).width,32);
      const next = await claimFlat(true);
      assert.equal(next.jobId,first.jobId);
      assert.equal(next.templateChanged,true);
      assert.equal(next.order.material,'自定义');
      assert.equal(next.order.customMaterial,valid.materialTemplate.name);
      const review = (await (await admin.GET(req(reviewer,undefined,'?job='+next.jobId))).json()).items[0];
      assert.equal(review.material,'自定义');
      assert.equal(review.customMaterial,valid.materialTemplate.name);
      assert.equal(review.templateKind,'custom');
      assert.equal(new URL(next.templateUrl).pathname,'/'+valid.materialTemplate.key);
    });
  } finally {
    await (await getMysqlPool()).end();
    await root.query("DROP DATABASE " + database);
    await root.end();
  }
});
