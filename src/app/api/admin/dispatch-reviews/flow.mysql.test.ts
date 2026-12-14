import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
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
    await pool.execute("UPDATE users SET ordinary_cents=490 WHERE id=?",[buyer]);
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
    const template = {key:`dispatch-templates/users/${buyer}/${randomUUID()}.psd`, name:"本单替换模板.psd"};
    stored.set(template.key,writePsdBuffer({width:32,height:32,children:[{name:"定位线"}]}));
    const publish = (await import("@/app/api/dispatch/orders/route")).POST;
    const published = await publish(req(buyer,{requestId:randomUUID(),title:"模板测试",material:"透明 PC 硬壳",
      materialTemplate:template,sourceImageUrl:"https://dispatch-fixture.oss-cn-hangzhou.aliyuncs.com/test.png",
      deliveryHours:24,allowMarketListing:true,expectedCents:490}));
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
    for (const role of ["admin","designer","reviewer","user"]) {
      const response = await set(supervisor,reviewer,role);
      assert.equal(response.status,200);
      assert.deepEqual((await response.json()).data,{id:reviewer,isAdmin:role==="admin",isDesigner:role==="designer",isReviewer:role==="reviewer"});
    }
    assert.equal((await roleEndpoint(req(reviewer, grant))).status,403);
    assert.equal((await roleEndpoint(req(supervisor, grant))).status,200);
    assert.equal((await settings(req(reviewer))).status,403);
    const orderTemplate = (await import("@/app/api/dispatch/templates/route")).GET;
    const templateQuery = "?order=" + encodeURIComponent(order);
    assert.equal((await orderTemplate(req(reviewer, undefined, templateQuery))).status,307);
    assert.equal((await orderTemplate(req(artist, undefined, templateQuery))).status,404);
    const designerEndpoint = (await import("@/app/api/admin/set-designer/route")).POST;
    const assignDesigner = () => designerEndpoint(req(supervisor, {targetUserId:reviewer,isDesigner:true}));
    const assignReviewer = () => roleEndpoint(req(supervisor, grant));
    const changed = await (await assignDesigner()).json();
    assert.deepEqual(changed.data, {id:reviewer,isDesigner:true,isReviewer:false});
    assert.equal((await admin.GET(req(reviewer))).status,403);
    const switchedBack = await (await assignReviewer()).json();
    assert.deepEqual(switchedBack.data,{id:reviewer,isReviewer:true,isDesigner:false});
    for (const response of await Promise.all([assignDesigner(), assignReviewer()])) assert.equal(response.status,200);
    const [[roles]] = await pool.query<import("mysql2/promise").RowDataPacket[]>("SELECT is_designer+is_reviewer AS count FROM users WHERE id=?", [reviewer]);
    assert.equal(Number(roles.count),1);
    await assert.rejects(pool.execute("UPDATE users SET is_designer=1,is_reviewer=1 WHERE id=?", [reviewer]), {code:"ER_CHECK_CONSTRAINT_VIOLATED"});
    await assignReviewer();
    assert.equal((await roleEndpoint(req(supervisor, {...grant,isReviewer:false}))).status,200);
    assert.equal((await orderTemplate(req(reviewer, undefined, templateQuery))).status,404);
    assert.equal((await roleEndpoint(req(supervisor, grant))).status,200);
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
    assert.equal(job.order.templateRequired,true);
    assert.equal(job.order.customTemplate,true);
    assert.equal(new URL(job.templateUrl).pathname,"/"+template.key);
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
    assert.equal((await admin.POST(req(reviewer,revise(failed.version,"",1)))).status,403, "审核员须先接手订单");
    assert.equal((await worker(req(reviewer,{action:"claim"}))).status,401);
    const unrelatedUpload = new FormData();
    unrelatedUpload.set("kind","effect");
    unrelatedUpload.set("jobId",job.jobId);
    assert.equal((await worker(req(reviewer,unrelatedUpload))).status,401);
    const ownership = await import("@/app/api/dispatch/orders/[id]/reviewer/route");
    const changeOwner = (actor:string, body:object, ctx=context) => ownership.POST(req(actor, body),ctx);
    const second = randomUUID();
    await pool.execute("INSERT INTO users(id,username,password,is_reviewer) VALUES (?,'另一位审核员','test',1)",[second]);
    const claims = await Promise.all([reviewer,second].map(id=>changeOwner(id,{action:"claim"})));
    assert.deepEqual(claims.map(response=>response.status).sort(),[200,403]);
    const winner = claims[0].ok ? reviewer : second;
    const loser = winner===reviewer ? second : reviewer;
    assert.equal((await changeOwner(loser,{action:"release"})).status,403);
    const storedBefore = stored.size;
    assert.equal((await admin.POST(req(loser,revise(failed.version,"",1)))).status,403);
    assert.equal(stored.size,storedBefore, "只读审核员的附件不得写入存储");
    assert.equal((await changeOwner(supervisor,{action:"assign",expectedReviewerId:winner,reviewerId:loser})).status,200);
    assert.equal((await admin.POST(req(winner,revise(failed.version,"",1)))).status,403);
    assert.equal((await changeOwner(loser,{action:"release"})).status,403);
    assert.equal((await changeOwner(supervisor,{action:"assign",expectedReviewerId:loser,reviewerId:null})).status,200);
    assert.equal((await changeOwner(reviewer,{action:"claim"})).status,200);
    const [events] = await pool.query<mysql.RowDataPacket[]>("SELECT previous_reviewer_id,reviewer_id,actor_id,created_at FROM dispatch_reviewer_history WHERE order_id=? ORDER BY id",[order]);
    assert.deepEqual(events.map(e=>[e.previous_reviewer_id,e.reviewer_id,e.actor_id]),[[null,winner,winner],[winner,loser,supervisor],[loser,null,supervisor],[null,reviewer,reviewer]]);
    assert.ok(events.every(e=>e.created_at));
    const audit = await (await ownership.GET(req(supervisor),context)).json();
    assert.deepEqual(audit.history.map((e:{action:string})=>e.action),["claim","assign","assign","claim"]);
    assert.equal(audit.history[2].actor.name,"管理员");
    assert.equal((await ownership.GET(req(buyer),context)).status,403);
    assert.equal((await changeOwner(artist,{action:"claim"})).status,403);
    assert.equal((await changeOwner(second,{action:"assign",expectedReviewerId:reviewer,reviewerId:second})).status,403);
    assert.equal((await changeOwner(supervisor,{action:"assign",expectedReviewerId:reviewer,reviewerId:artist})).status,400);
    assert.equal((await changeOwner(supervisor,{action:"assign",expectedReviewerId:null,reviewerId:second})).status,409);

    assert.equal((await admin.POST(req(reviewer,revise(failed.version,"",4)))).status,400);
    assert.equal((await admin.POST(req(reviewer,revise(failed.version,"",2)))).status,200);
    assert.equal((await admin.POST(req(reviewer,revise(failed.version,"重复",1)))).status,409);
    job = (await (await worker(req("worker", {action:"claim"}))).json()).job;
    assert.equal(job.previousEffectUrl,null);
    assert.equal(job.revisionAttachments.length,2);
    assert.match(job.revisionAttachments[0].url,/Signature=/);
    const reviewed = (await (await admin.GET(req(reviewer,undefined,"?job="+job.jobId))).json()).items[0];
    assert.equal(reviewed.reviewHistory[0].version,failed.version);
    assert.equal(reviewed.reviewHistory[0].reviewerName,"审核员");
    assert.ok(!("reviewerId" in reviewed.reviewHistory[0]));
    assert.ok(!reviewed.reviewHistory[0].reviewerAccount);
    const adminView = (await (await admin.GET(req(supervisor,undefined,"?job="+job.jobId))).json()).items[0];
    assert.equal(adminView.reviewHistory[0].reviewerAccount.name,"reviewer");
    assert.equal(adminView.reviewOwnership.reviewer.id,reviewer);
    assert.deepEqual((await (await ownership.GET(req(second),context)).json()).history,[]);
    assert.equal(reviewed.reviewHistory[0].attachments.length,2);
    assert.equal((await (await admin.GET(req(reviewer,undefined,"?job="+randomUUID()))).json()).items.length,0);
    const effectKey = await upload("effect",png), psdKey = await upload("psd",psd), comparisonKey=await upload("comparison",png);
    assert.deepEqual(stored.get(effectKey),png,"审核原图必须保持无损字节");
    assert.equal((await worker(req("worker",{action:"submit",jobId:job.jobId,lease:job.lease,effectKey,psdKey}))).status,409);
    const detail = async () => (await (await admin.GET(req(reviewer,undefined,"?job="+job.jobId))).json()).items[0];
    const flatSha256=createHash("sha256").update(png).digest("hex");
    async function submitFlatAndResume(version=job.version) {
      const input={action:"flat",jobId:job.jobId,lease:job.lease,version,effectKey,comparisonKey,
        checks:{flatSha256,width:32,reviewPoints:[{text:"逐字核对文字",key:comparisonKey}]}};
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
      for (let i=0;i<2;i++) assert.equal((await admin.POST(req(reviewer,{action:"plate",jobId:job.jobId,version:flat.version}))).status,200);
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
        checks:{width:64,layers:3,reviewPoints:[]}};
      for (let i=0;i<2;i++) assert.equal((await worker(req("worker",body))).status,200);
      const psdReview=await detail();
      assert.equal(psdReview.checks.width,64,"PSD 技术检查不得被旧平面尺寸覆盖");
      assert.equal(psdReview.checks.layers,3);
      assert.equal(psdReview.reviewPoints[0].text,"逐字核对文字");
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
    assert.equal((await changeOwner(supervisor,{action:'assign',expectedReviewerId:reviewer,reviewerId:second})).status,200);
    assert.equal((await pollReview(full.revision)).items[0].reviewOwnership.canWrite,false);
    assert.equal((await changeOwner(supervisor,{action:'assign',expectedReviewerId:second,reviewerId:reviewer})).status,200);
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
    replace.set("psd",new File([new Uint8Array(psd)],"new.psd"));
    assert.equal((await admin.POST(req(reviewer,replace))).status,409,"已确认的平面图不允许被替换绕过确认");
    replace.delete("effect");
    assert.equal((await admin.POST(req(reviewer,replace))).status,200);
    const updated = await draft();
    const archived = await detail();
    assert.equal(archived.currentDraftVersion,updated.version);
    assert.deepEqual(archived.drafts.map((d: {round:number,fileVersion:number,status:string,source:string})=>[d.round,d.fileVersion,d.status,d.source]),
      [[0,1,"approved","worker"],[0,2,"returned","worker"],[1,1,"approved","worker"],[1,2,"superseded","worker"],[1,3,"review","replacement"]]);
    assert.match(archived.drafts[4].label,/第 1 次修改/);
    assert.equal(archived.drafts[1].returnNote,"请改标出的字");
    assert.ok(archived.drafts[1].decidedAt);
    assert.ok(archived.reviewHistory[0].draftVersion === null);
    assert.equal(archived.reviewHistory.find((row:{kind:string;note:string})=>row.kind==="revise" && row.note==="请改标出的字").draftVersion,archived.drafts[1].version);
    assert.equal(new URL(archived.drafts[1].effectUrl).pathname,"/"+effectKey);
    assert.equal(new URL(archived.drafts[4].effectUrl).pathname,"/"+effectKey);
    const layers = (await import("@/app/api/dispatch/reviews/psd-preview/route")).GET;
    const historicalQuery = `?jobId=${job.jobId}&version=${archived.drafts[1].version}`;
    assert.equal((await layers(req(buyer, undefined, historicalQuery))).status,403);
    t.mock.method(globalThis, "fetch", async (input: string) => {
      const bytes = stored.get(new URL(input).pathname.slice(1));
      assert.ok(bytes);
      return new Response(new Uint8Array(bytes));
    });
    const historicalView = await layers(req(reviewer, undefined, historicalQuery));
    assert.equal(historicalView.status,200);
    assert.equal((await historicalView.json()).layers[0].name,"图案");
    const approve = (version: number) => ({action:"approve", jobId:job.jobId, version});
    assert.equal((await admin.POST(req(reviewer,approve(first.version)))).status,409);
    assert.equal((await admin.POST(req(buyer,approve(updated.version)))).status,403);
    assert.equal((await effect(req(buyer,undefined,"?version=0"),context)).status,404);
    assert.equal((await admin.POST(req(reviewer,{...approve(updated.version),selectedVersion:archived.drafts[0].version}))).status,409,"平面预审稿不能交付给买家");
    for (let i=0;i<2;i++) assert.equal((await admin.POST(req(reviewer,{...approve(updated.version),selectedVersion:archived.drafts[1].version}))).status,200);
    assert.equal((await detail()).drafts[1].status,"approved");
    assert.equal((await detail()).currentDraftVersion,archived.drafts[1].version);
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
    assert.deepEqual(received.drafts.map((row: {version:number})=>row.version), archived.drafts.map((row: {version:number})=>row.version));
    assert.equal((await layers(req(reviewer,undefined,historicalQuery))).status,200);
    assert.equal((await layers(req(buyer,undefined,historicalQuery))).status,403);
    const deliveredPsd=await source(req(buyer),context);
    assert.equal(deliveredPsd.status,307);
    assert.equal(new URL(deliveredPsd.headers.get("location")!).pathname,"/"+psdKey);
    const [history] = await pool.query<mysql.RowDataPacket[]>("SELECT COUNT(*) AS n FROM dispatch_delivery_versions WHERE order_id=?", [order]);
    assert.equal(history[0].n,1);
    const otherArtist = randomUUID();
    await pool.execute("INSERT INTO users(id,username,password,is_designer) VALUES (?,'另一画师','test',1)",[otherArtist]);
    const afterSales=await import("@/app/api/dispatch/orders/[id]/after-sale-work/route");
    // The production artist who receives the revision can differ from the artist on the public order.
    await pool.execute("UPDATE dispatch_orders SET designer_user_id=? WHERE id=?",[otherArtist,order]);
    await pool.execute("UPDATE dispatch_automation_jobs SET production_artist_id=? WHERE id=?",[artist,job.jobId]);
    await pool.execute("INSERT INTO dispatch_revision_messages(id,order_id,sender_id,sender_role,message_text,attachments,ticket_no,ticket_state,created_at) VALUES (?,?,?,'buyer','买家私有留言','[]',1,'open',UTC_TIMESTAMP())",[randomUUID(),order,buyer]);
    const briefData=(await (await afterSales.GET(req(reviewer),context)).json()).data;
    assert.deepEqual(briefData.checkArtist,{id:artist,name:"artist"});
    const afterForm=new FormData();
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
    await submitFlatAndResume();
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
    await pool.execute("INSERT INTO dispatch_revision_messages(id,order_id,sender_id,sender_role,message_text,attachments,created_at) VALUES (?,?,?,'buyer','原始对话','[]',UTC_TIMESTAMP())",[randomUUID(),manualOrder,buyer]);
    const manual=await import("@/app/api/dispatch/orders/[id]/after-sale-work/manual-draft/route");
    assert.equal((await afterSales.GET(req(buyer),manualContext)).status,403);
    const form=new FormData();
    form.set("clientId",randomUUID());form.set("note","接待确认后下发的简报"); form.set("deliveryVersion","0");
    form.set("files",new File([new Uint8Array(png)],"重点.png"));
    assert.equal((await afterSales.POST(req(artist,form),manualContext)).status,403);
    assert.equal((await afterSales.POST(req(reviewer,form),manualContext)).status,403);
    assert.equal((await changeOwner(reviewer,{action:"claim"},manualContext)).status,200);
    assert.equal((await afterSales.POST(req(second,form),manualContext)).status,403);
    const conversation = await import("@/app/api/dispatch/orders/[id]/revision/route");
    const readOnly = (await (await conversation.GET(req(second),manualContext)).json()).data;
    assert.equal(readOnly.canSend,false);
    assert.equal(readOnly.canHandle,false);
    assert.equal((await conversation.POST(req(second,{description:"尝试接待"}),manualContext)).status,403);
    const attachmentKey = "uploads/dispatch-revision-psd/" + reviewer + "/" + randomUUID() + ".psd";
    stored.set(attachmentKey,psd);
    const attachment = {name:"标注.psd",size:psd.length,url:"https://dispatch-fixture.oss-cn-hangzhou.aliyuncs.com/"+attachmentKey};
    assert.equal((await conversation.POST(req(reviewer,{description:"接待已开始",attachments:[attachment]}),manualContext)).status,200);
    for (const viewer of [buyer,second,reviewer,supervisor]) {
      const thread = (await (await conversation.GET(req(viewer),manualContext)).json()).data;
      const reply = thread.messages.find((m:{text:string}) => m.text === "接待已开始");
      if (viewer === supervisor) {
        assert.equal(reply.sender.name,"reviewer");
        assert.ok(reply.attachments[0].url.includes(reviewer));
      } else {
        assert.deepEqual(reply.sender,{name:"客服",avatar:null,isVip:false});
        assert.ok(!JSON.stringify(reply).includes(reviewer));
        const file = await conversation.GET(req(viewer,undefined,new URL(reply.attachments[0].url,"http://localhost").search),manualContext);
        assert.equal(file.status,200);
        assert.equal(file.headers.has("location"),false);
        if (viewer === buyer) assert.equal(file.headers.get("content-type"),"image/webp");
        else assert.deepEqual(Buffer.from(await file.arrayBuffer()),psd);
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
    manualFiles.set("effect",new File([new Uint8Array(png)],"效果图.png"));manualFiles.set("psd",new File([new Uint8Array(psd)],"画师.psd"));
    for (const identity of [buyer,reviewer,second]) assert.equal((await manual.POST(req(identity,manualFiles),manualContext)).status,403);
    assert.equal((await manual.POST(req(artist,manualFiles),manualContext)).status,200);
    assert.equal((await manual.POST(req(artist,manualFiles),manualContext)).status,200);
    const manualItem=(await (await admin.GET(req(reviewer,undefined,"?job="+manualJob))).json()).items[0];
    assert.equal(manualItem.workHistory.length,1);assert.equal(manualItem.workHistory[0].artistCheck,undefined);assert.equal(manualItem.drafts[0].source,"artist");
    assert.equal((await effect(req(buyer,undefined,"?version=1"),manualContext)).status,404);
    assert.equal((await admin.POST(req(reviewer,{action:"approve",jobId:manualJob,version:manualItem.version}))).status,200);
    assert.equal((await effect(req(buyer,undefined,"?version=1"),manualContext)).status,200);
    const staffDraft=await import("@/app/api/dispatch/orders/[id]/after-sale-work/staff-draft/route");
    await pool.execute("INSERT INTO dispatch_revision_messages(id,order_id,sender_id,sender_role,message_text,attachments,ticket_no,ticket_state,created_at) VALUES (?,?,?,'buyer','请修边','[]',1,'open',UTC_TIMESTAMP())",[randomUUID(),manualOrder,buyer]);
    manualFiles.set("clientId",randomUUID()); manualFiles.set("ticketNo","1"); manualFiles.set("deliveryVersion","1");
    for (const identity of [buyer,artist,second]) assert.equal((await staffDraft.POST(req(identity,manualFiles),manualContext)).status,403);
    manualFiles.set("ticketNo","2");
    assert.equal((await staffDraft.POST(req(reviewer,manualFiles),manualContext)).status,409);
    manualFiles.set("ticketNo","1");
    for (let i=0;i<2;i++) {
      const result=await staffDraft.POST(req(reviewer,manualFiles),manualContext);
      assert.equal(result.status,200); assert.equal((await result.json()).status,"review");
    }
    const revised=(await (await admin.GET(req(reviewer,undefined,"?job="+manualJob))).json()).items[0];
    assert.equal(revised.drafts.filter((d:{source:string})=>d.source==="replacement").length,1);
    assert.equal((await effect(req(buyer,undefined,"?version=2"),manualContext)).status,404);
    assert.equal((await effect(req(buyer,undefined,"?version=1"),manualContext)).status,200);
    assert.equal((await admin.POST(req(reviewer,{action:"approve",jobId:manualJob,version:revised.version}))).status,200);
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
      deliveryHours:24, allowMarketListing:true, expectedCents:490}));
    assert.equal(removed.status,200);
    const removedId = (await removed.json()).data.id;
    await pool.execute("UPDATE dispatch_orders SET created_at=NOW() - INTERVAL 4 MINUTE WHERE id=?", [removedId]);
    const removedJob = (await (await worker(req("worker",{action:"claim",slots:3}))).json()).job;
    assert.equal(removedJob.order.id,removedId);
    assert.equal(removedJob.order.templateRequired,false);
    assert.equal(removedJob.templateUrl,null);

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
  } finally {
    await (await getMysqlPool()).end();
    await root.query("DROP DATABASE " + database);
    await root.end();
  }
});
