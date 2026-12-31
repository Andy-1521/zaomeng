import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import test from 'node:test';
import mysql from 'mysql2/promise';
import { getMysqlPool } from './client';
import { initializeDatabase, initializeWorkerProgress } from './init-db';
import { dispatchAutomation as jobs } from './dispatchAutomation';
import { requestAfterSaleWork } from './dispatchAfterSaleWork';
import { databaseRevisionConversation } from './dispatchRevisionManager';
import { updateDispatchRequirements } from './dispatchRequirements';
import { assignmentStates, assignDispatchArtist } from './dispatchAssignment';
import { releaseArtistOrder } from './dispatchArtistRelease';

const socketPath=process.env.DISPATCH_TEST_MYSQL_SOCKET;
const digest=(note:string)=>createHash('sha256').update(note).digest('hex');
const files=(id:string)=>({
  effectKey:`dispatch-review/${id}/effect-${randomUUID()}.png`,
  comparisonKey:`dispatch-review/${id}/comparison-${randomUUID()}.jpg`,
  psdKey:`dispatch-review/${id}/psd-${randomUUID()}.psd`,
  checks:{visualPassed:true,photoshopReopened:true,flatSha256:digest(randomUUID()),hollow:false,templateApplied:true},
});

test('single review is pinned to each new automated PSD order, not to the server switch or worker', {skip:!socketPath}, async t=>{
  const database='dispatch_single_'+randomUUID().replaceAll('-','');
  const root=await mysql.createConnection({socketPath,user:'root'});
  const original={...process.env};
  try {
    await root.query('CREATE DATABASE '+database);
    process.env.MYSQL_URL='mysql://root@localhost/'+database+'?socketPath='+encodeURIComponent(socketPath!);
    process.env.DISPATCH_AUTOMATION_DESIGNER_IDS='artist';
    delete process.env.DISPATCH_SINGLE_REVIEW;
    await initializeDatabase();
    const pool=await getMysqlPool();
    await pool.query("INSERT INTO users(id,username,password,is_designer,is_admin) VALUES ('artist','画师','x',1,0),('buyer','买家','x',0,0),('admin','审稿','x',0,1)");
    await pool.query('UPDATE dispatch_automation_settings SET enabled=1');
    async function order(id:string, selection?:object) {
      await pool.query(`INSERT INTO dispatch_orders(id,order_number,user_id,title,source_image_url,material,material_template,delivery_hours,status,created_at)
        VALUES (?,?,'buyer',?,'src','通用',?,24,'pending_assignment',NOW()-INTERVAL 4 MINUTE)`,[id,'DP'+id,id,selection ? JSON.stringify(selection) : null]);
    }
    const claim=()=>jobs.claim(1,true,true);
    const scoped=(id:string)=>jobs.claimOrder('DP'+id,undefined,undefined,undefined,true);
    await t.test('existing review and approved plate survive migration, retries and enabling the new workflow',async()=>{
      await order('legacy');
      const first=(await claim())!;
      assert.equal(first.singleReview,undefined);
      const {jobId,lease,version}=first;
      const pair=files(jobId);
      const proof=await jobs.submitFlat(jobId,lease,version,pair.effectKey,pair.comparisonKey,{...pair.checks,singleReview:true});
      assert.equal((await jobs.get(jobId))?.checks?.singleReview,undefined);
      await pool.query('ALTER TABLE dispatch_automation_jobs DROP COLUMN single_review');
      await initializeWorkerProgress();
      await initializeWorkerProgress();
      process.env.DISPATCH_SINGLE_REVIEW='1';
      const before=await jobs.get(jobId);
      assert.equal(before?.singleReview,false);
      assert.equal(before?.status,'review');
      await assert.rejects(jobs.decide(jobId,proof.version,'replace',undefined,pair,'admin'),{status:409});
      await jobs.decide(jobId,proof.version,'plate',undefined,undefined,'admin');
      const plate=(await scoped('legacy'))!;
      assert.equal(plate.singleReview,undefined);
      assert.equal(plate.flatStage,'approved');
      assert.equal(plate.flatReferenceKey,pair.effectKey);
      assert.equal((await jobs.submit(jobId,plate.lease,pair,plate.version)).status,'review');
    });
    await t.test('automatic and targeted polling cannot fall back to an older worker; image-only remains one PNG',async()=>{
      await order('fresh');
      assert.equal(await jobs.claim(1,false),null);
      assert.equal(await jobs.claim(1,true),null);
      assert.equal(await jobs.claimOrder('DPfresh'),null);
      await order('image',{imageOnly:true});
      const first=(await jobs.claim(1,true))!;
      assert.equal(first.order.id,'image');
      assert.equal(first.singleReview,undefined);
      const pair=files(first.jobId);
      await assert.rejects(jobs.submit(first.jobId,first.lease,pair,first.version,digest('')),{status:409});
      assert.equal((await jobs.submitFlat(first.jobId,first.lease,first.version,pair.effectKey,pair.comparisonKey)).status,'review');
    });
    await t.test('expired leases, stale instructions, reviewer changes and after-sales keep a single matching pair',async()=>{
      const first=(await scoped('fresh'))!;
      const {jobId}=first;
      const current=async()=>(await jobs.get(jobId))!;
      const history=()=>jobs.draftHistory([jobId]);
      assert.equal(first.singleReview,true);
      assert.equal(first.flatStage,'preview');
      assert.equal((await jobs.workerBrief(jobId,first.lease)).singleReview,true);
      const pair=files(jobId);
      await assert.rejects(jobs.submitFlat(jobId,first.lease,first.version,pair.effectKey,pair.comparisonKey),{status:409});
      await assert.rejects(jobs.submit(jobId,first.lease,pair,first.version),{status:400});
      await assert.rejects(jobs.submit(jobId,first.lease,pair,undefined,digest('')),{status:400});
      for(const invalid of [{comparisonKey:null},{effectKey:pair.effectKey.replace('.png','.jpg')},
        ...[{photoshopReopened:false},{visualPassed:false},{requiresVisualAttention:true},{flatSha256:'invalid'},{flatPreview:true}].map(check=>({checks:{...pair.checks,...check}}))]) {
        await assert.rejects(jobs.submit(jobId,first.lease,{...pair,...invalid},first.version,digest('')),{status:400});
      }
      assert.equal((await history()).length,0);
      process.env.DISPATCH_SINGLE_REVIEW='0';
      await pool.query('UPDATE dispatch_automation_jobs SET lease_expires_at=UTC_TIMESTAMP()-INTERVAL 1 SECOND WHERE id=?',[jobId]);
      assert.equal(await jobs.claim(1,true),null);
      const recovered=(await claim())!;
      assert.equal(recovered.singleReview,true);
      await assert.rejects(jobs.submit(jobId,first.lease,pair,first.version,digest('')),{status:409});
      await pool.query('UPDATE dispatch_automation_jobs SET revision_note=? WHERE id=?',['买家已确认工艺：实底',jobId]);
      assert.equal((await jobs.submit(jobId,recovered.lease,pair,recovered.version,digest(''))).status,'queued');
      assert.equal(await jobs.claimOrder('DPfresh'),null);
      const stale=(await claim())!;
      assert.equal(stale.previousPsdKey,pair.psdKey);
      await jobs.decide(jobId,stale.version,'supplement','补全右下角文字',undefined,'admin');
      assert.equal((await jobs.submit(jobId,stale.lease,pair,stale.version,digest(stale.revisionNote))).status,'queued');
      assert.equal((await history()).length,0);
      const ready=(await claim())!;
      const submit=()=>jobs.submit(jobId,ready.lease,{...pair,checks:{...pair.checks,flatStage:'approved',flatReviewer:'forged',singleReview:false}},
        ready.version,digest(ready.revisionNote));
      assert.deepEqual(await Promise.all([submit(),submit()]),[{status:'review'},{status:'review'}]);
      await assert.rejects(jobs.submit(jobId,ready.lease,pair,ready.version,digest('stale')),{status:409});
      const reviewed=await current();
      assert.equal(reviewed.checks?.flatStage,undefined);
      assert.equal(reviewed.checks?.flatReviewer,undefined);
      assert.equal(reviewed.checks?.singleReview,true);
      assert.equal(reviewed.checks?.flatSha256,pair.checks.flatSha256);
      assert.equal((await history()).length,1);
      assert.equal((await history())[0].draft.checks?.singleReview,true);
      assert.equal(await jobs.approvedEffect('fresh',0),null);
      await assert.rejects(jobs.decide(jobId,reviewed.version,'plate',undefined,undefined,'admin'),{status:409});
      await assert.rejects(jobs.decide(jobId,reviewed.version,'approve',undefined,undefined,'buyer'),{status:403});
      await jobs.decide(jobId,reviewed.version,'revise','调整文字排版',undefined,'admin');
      assert.equal((await current()).checks?.photoshopReopened,undefined);
      const second=(await scoped('fresh'))!;
      assert.equal(second.singleReview,true);
      const final=files(jobId);
      await jobs.submit(jobId,second.lease,final,second.version,digest(second.revisionNote));
      const approve=()=>jobs.decide(jobId,second.version+1,'approve',undefined,undefined,'admin');
      assert.deepEqual((await Promise.all([approve(),approve()])).map(r=>r.deliveryVersion),[0,0]);
      assert.deepEqual(await jobs.archivedDeliveries([jobId]),[{jobId,deliveryVersion:0,psdKey:final.psdKey,effectKey:final.effectKey}]);
      await order('repeat');
      const repeat=(await scoped('repeat'))!;
      const lookup=()=>jobs.artworkReferences(repeat.jobId,repeat.lease,[jobId,repeat.jobId]);
      assert.deepEqual(await lookup(),await jobs.archivedDeliveries([jobId]));
      assert.deepEqual(await jobs.artworkReferences(repeat.jobId,randomUUID(),[jobId]),[]);
      await pool.query("UPDATE dispatch_orders SET user_id='admin' WHERE id='repeat'");
      assert.deepEqual(await lookup(),[]);
      await pool.query("UPDATE dispatch_orders SET user_id='buyer',hollow=1 WHERE id='repeat'");
      assert.deepEqual(await lookup(),[]);
      await pool.query("UPDATE dispatch_orders SET hollow=0,allow_market_listing=1 WHERE id='repeat'");
      assert.deepEqual(await lookup(),[]);
      await pool.query("UPDATE dispatch_orders SET allow_market_listing=0 WHERE id='repeat'");
      await pool.query("UPDATE dispatch_orders SET source_file_key='replacement' WHERE id='fresh'");
      assert.deepEqual(await lookup(),[]);
      await pool.query("UPDATE dispatch_orders SET source_file_key=? WHERE id='fresh'",[final.psdKey]);
      assert.equal((await lookup()).length,1);
      assert.equal((await jobs.reviewHistory([jobId])).get(jobId)?.some(message=>message.kind==='plate'),false);
      await databaseRevisionConversation('fresh',{id:'buyer',username:'买家',isAdmin:false,isDesigner:false},{description:'请调整右下角',attachments:[]});
      assert.deepEqual(await lookup(),[]);
      const repeatFiles=files(repeat.jobId);
      await jobs.submitFlat(repeat.jobId,repeat.lease,repeat.version,repeatFiles.effectKey,repeatFiles.comparisonKey);
      await requestAfterSaleWork('fresh',{id:'admin',username:'审稿',isAdmin:true,isReviewer:false,isDesigner:false},0,'售后修改',
        {clientId:randomUUID(),fingerprint:randomUUID()},async()=>[]);
      assert.equal(await jobs.claim(1,true),null);
      const repair=(await claim())!;
      assert.equal(repair.singleReview,true);
      // Usage is keyed by job and attempt, not by an artwork or after-sale round.
      assert.deepEqual([first,recovered,stale,ready,second,repair].map(j=>[j.jobId,j.attempt]),
        [1,2,3,4,5,6].map(attempt=>[jobId,attempt]));
      assert.equal(repair.previousEffectKey,final.effectKey);
      assert.equal(repair.previousPsdKey,final.psdKey);
      assert.equal((await jobs.submit(jobId,repair.lease,files(jobId),repair.version,digest(repair.revisionNote))).status,'review');
      assert.equal((await jobs.archivedDeliveries([jobId])).length,1);
    });
    await t.test('keep the immediate revision of the same pair across automatic recovery and unchanged manual retries',async ctx=>{
      process.env.DISPATCH_SINGLE_REVIEW='1';
      await order('rounds');
      let current=(await scoped('rounds'))!;
      const {jobId}=current;
      ctx.after(async()=>{await pool.query("UPDATE dispatch_automation_jobs SET status='closed' WHERE id=?",[jobId]);});
      const picture='调整文字排版',layers='画面保持不动，只调整 PSD 分组';
      async function submitAndReturn(note:string,supplement?:string) {
        const pair=files(jobId);
        Object.assign(pair.checks,{retryRevision:{queuedVersion:current.version+2,draftVersion:1}});
        await jobs.submit(jobId,current.lease,pair,current.version,digest(current.revisionNote));
        assert.equal((await jobs.get(jobId))?.checks?.retryRevision,undefined);
        const archived=(await jobs.draftHistory([jobId])).at(-1)!.draft;
        assert.equal(archived.version,current.version+1);
        assert.equal(archived.checks?.retryRevision,undefined);
        const result=await jobs.decide(jobId,current.version+1,'revise',note,undefined,'admin');
        if (supplement) await jobs.decide(jobId,result.version,'supplement',supplement,undefined,'admin');
        current=(await scoped('rounds'))!;
        assert.equal(current.previousPsdKey,pair.psdKey);
        assert.equal(current.previousEffectKey,pair.effectKey);
      }
      async function reconnect() {
        const before=current;
        await pool.query('UPDATE dispatch_automation_jobs SET lease_expires_at=UTC_TIMESTAMP()-INTERVAL 1 SECOND WHERE id=?',[jobId]);
        current=(await claim())!;
        assert.equal(current.jobId,jobId);
        assert.equal(current.previousEffectKey,before.previousEffectKey);
        assert.equal(current.previousPsdKey,before.previousPsdKey);
        await assert.rejects(jobs.renew(jobId,before.lease),{status:409});
      }
      await submitAndReturn(picture);
      await submitAndReturn(layers);
      assert.equal(current.revisionNote,picture+'\n'+layers);
      assert.equal(current.roundRevisionNote,layers);
      for (let n=0;n<2;n++) {
        await reconnect();
        assert.equal(current.roundRevisionNote,layers);
        assert.equal(current.revisionNote,picture+'\n'+layers);
      }
      async function retry(note?:string,supplement?:string){
        const previousAttempt=current.attempt;
        await jobs.fail(jobId,current.lease,'制作中断');
        const retry=await jobs.decide(jobId,current.version+1,'retry',note,undefined,'admin');
        if (supplement) await jobs.decide(jobId,retry.version,'supplement',supplement,undefined,'admin');
        current=(await scoped('rounds'))!;
        assert.deepEqual([current.jobId,current.attempt],[jobId,previousAttempt+1]);
      }
      const originalPair=[current.previousEffectKey,current.previousPsdKey];
      for (let n=0;n<2;n++) {
        await retry();
        assert.equal(current.roundRevisionNote,layers);
        assert.equal(current.revisionNote,picture+'\n'+layers);
        assert.deepEqual([current.previousEffectKey,current.previousPsdKey],originalPair);
        await reconnect();
        assert.equal(current.roundRevisionNote,layers);
      }
      await submitAndReturn(layers);
      await retry(picture+'\n'+layers);
      assert.equal(current.roundRevisionNote,undefined);
      await submitAndReturn(layers);
      await retry(undefined,picture+'\n'+layers);
      assert.equal(current.roundRevisionNote,undefined);
      await retry();
      assert.equal(current.roundRevisionNote,undefined);
      await submitAndReturn(layers);
      await jobs.decide(jobId,current.version,'supplement',picture+'\n'+layers,undefined,'admin');
      await reconnect();
      assert.ok(current.revisionNote.endsWith('\n'+layers));
      assert.equal(current.roundRevisionNote,undefined);
      await retry();
      assert.equal(current.roundRevisionNote,undefined);
      await submitAndReturn(picture+'\n'+layers);
      assert.equal(current.roundRevisionNote,picture+'\n'+layers);
      await submitAndReturn(picture,layers);
      assert.equal(current.roundRevisionNote,undefined);
      await submitAndReturn('整单改为镂空');
      assert.equal(current.order.hollow,true);
      assert.equal(current.roundRevisionNote,undefined);
    });
    await t.test('only a capable worker may resume a layer pass, and a changed brief or missing original stops the pass',async()=>{
      process.env.DISPATCH_SINGLE_REVIEW='1';
      const id='layers';
      await order(id);
      const first=(await scoped(id))!;
      const {jobId}=first;
      const pair=files(jobId);
      await jobs.submit(jobId,first.lease,pair,first.version,digest(''));
      const queued=await jobs.decide(jobId,first.version+1,'revise','主体和装饰分组',undefined,'admin',[],first.version+1,undefined,undefined,'layers');
      const layerClaim=()=>jobs.claim(1,true,true,undefined,true);
      assert.equal(await scoped(id),null);
      assert.equal(await claim(),null);
      assert.equal((await assignmentStates([id])).get(id)?.canAssign,false);
      assert.equal((await databaseRevisionConversation(id,{id:'admin',username:'审稿',isAdmin:true,isDesigner:false})).productionWait,undefined);
      await assert.rejects(assignDispatchArtist('admin',{orderId:id,designerId:'admin',expectedDesignerId:'artist',expectedStatus:'in_progress',expectedVersion:queued.version}),{status:409});
      await assert.rejects(releaseArtistOrder(id,{id:'artist',username:'画师',isAdmin:false,isDesigner:true},'返回待接单',randomUUID()),{status:409});
      for (const change of [{note:'更改颜色'},{hollow:true},{materialTemplate:{key:`dispatch-templates/users/buyer/${randomUUID()}.psd`,name:'替换.psd'}}]) {
        await assert.rejects(updateDispatchRequirements(id,'buyer',{revision:'0',requestId:randomUUID(),...change},async()=>{}),{status:409});
      }
      const task=(await layerClaim())!;
      assert.equal(task.revisionMode,'layers');
      await assert.rejects(jobs.decide(jobId,task.version,'supplement','加一句',undefined,'admin'),{status:409});
      await pool.execute('UPDATE dispatch_automation_jobs SET lease_expires_at=UTC_TIMESTAMP()-INTERVAL 1 SECOND WHERE id=?',[jobId]);
      assert.equal(await claim(),null);
      const replay=(await layerClaim())!;
      assert.equal(replay.revisionMode,'layers');
      assert.notEqual(replay.lease,task.lease);
      assert.equal(replay.previousEffectKey,pair.effectKey);
      assert.equal(replay.previousPsdKey,pair.psdKey);
      assert.equal(replay.roundRevisionNote,'主体和装饰分组');
      await jobs.fail(jobId,replay.lease,'Photoshop 忙碌');
      await assert.rejects(jobs.decide(jobId,replay.version+1,'retry','顺便改下文字',undefined,'admin'),{status:409});
      await assert.rejects(jobs.decide(jobId,replay.version+1,'revise','重画',undefined,'admin'),{status:409});
      await jobs.decide(jobId,replay.version+1,'retry',undefined,undefined,'admin');
      const retry=(await layerClaim())!;
      assert.equal(retry.revisionMode,'layers');
      assert.equal(retry.roundRevisionNote,'主体和装饰分组');
      assert.equal(retry.flatSha256,pair.checks.flatSha256);
      await jobs.fail(jobId,retry.lease,'连接中断');
      await jobs.decide(jobId,retry.version+1,'retry',undefined,undefined,'admin');
      await pool.execute('UPDATE dispatch_automation_jobs SET psd_key=NULL WHERE id=?',[jobId]);
      assert.equal(await layerClaim(),null);
      const failed=(await jobs.get(jobId))!;
      assert.equal(failed.status,'failed');
      assert.equal(failed.revisionMode,'layers');
      assert.match(failed.error!,/分层原稿/);
      assert.equal(await claim(),null);
      await assert.rejects(jobs.decide(jobId,failed.version,'retry',undefined,undefined,'admin'),{status:409});
    });
    await t.test('before first pickup, a buyer edit is not a legacy proof even when the assigned artist releases it',async()=>{
      process.env.DISPATCH_SINGLE_REVIEW='1';
      const template={key:`dispatch-templates/users/buyer/${randomUUID()}.psd`,name:'新模板.psd'};
      for(const [orderId,edit] of Object.entries({preset:{materialTemplate:template},finish:{hollow:true},released:{note:'请保留右下的文字'}})) {
        await order(orderId);
        await assignDispatchArtist('admin',{orderId,designerId:'artist',expectedDesignerId:null,expectedStatus:'pending_assignment',expectedVersion:null});
        await updateDispatchRequirements(orderId,'buyer',{revision:'0',requestId:randomUUID(),...edit},async()=>{});
        if (orderId==='released') await releaseArtistOrder(orderId,{id:'artist',username:'画师',isAdmin:false,isDesigner:true},'返回待接单',randomUUID());
        assert.equal(await jobs.claim(1,true),null);
        assert.equal(await jobs.claimOrder('DP'+orderId),null);
        const picked=(await scoped(orderId))!;
        assert.equal(picked.attempt,1);
        assert.equal(picked.singleReview,true);
        assert.equal(picked.flatStage,'preview');
        if (orderId==='preset') {
          assert.equal(picked.templateChanged,true);
          assert.deepEqual(picked.order.materialTemplate,template);
        } else if (orderId==='finish') assert.equal(picked.order.hollow,true);
        else assert.match(picked.revisionNote,/保留右下的文字/);
        await jobs.fail(picked.jobId,picked.lease,'结束测试租约');
      }
    });
    await t.test('a preassigned order keeps its protocol on template edits and manual replacement after interruption',async()=>{
      process.env.DISPATCH_SINGLE_REVIEW='1';
      await order('assigned');
      const id=randomUUID();
      await pool.query("UPDATE dispatch_orders SET status='in_progress',designer_user_id='artist' WHERE id='assigned'");
      await pool.query(`INSERT INTO dispatch_automation_jobs(id,order_id,status,version,attempt,lease_round,revision_note,updated_at)
        VALUES (?,'assigned','queued',1,0,0,'',UTC_TIMESTAMP())`,[id]);
      assert.equal(await jobs.claim(1,true),null);
      const first=(await claim())!;
      assert.equal(first.singleReview,true);
      await updateDispatchRequirements('assigned','buyer',{revision:'0',requestId:randomUUID(),materialTemplate:{
        key:`dispatch-templates/users/buyer/${randomUUID()}.psd`,name:'分层.psd'}},async()=>{});
      await assert.rejects(jobs.workerBrief(id,first.lease),{status:409});
      const revised=(await claim())!;
      assert.equal(revised.singleReview,true);
      assert.equal(revised.templateChanged,true);
      const pair=files(id);
      await assert.rejects(jobs.submit(id,revised.lease,{...pair,checks:{...pair.checks,templateApplied:false}},revised.version,digest(revised.revisionNote)),{status:400});
      await jobs.fail(id,revised.lease,'制作中断');
      const version=revised.version+1;
      for(const incomplete of [{effectKey:pair.effectKey},{psdKey:pair.psdKey}]) {
        await assert.rejects(jobs.decide(id,version,'replace',undefined,incomplete,'admin'),{status:400});
      }
      assert.equal((await jobs.decide(id,version,'replace',undefined,pair,'admin')).status,'review');
      const [replacement]=await jobs.draftHistory([id]);
      assert.equal(replacement.draft.source,'replacement');
      assert.equal(replacement.draft.checks?.photoshopReopened,undefined);
      assert.equal(replacement.draft.checks?.singleReview,undefined);
    });
    for (const stage of ['approved','plating','submitted','unconfirmed','revoked','buyer-edit','no-snapshot','wrong-file','wrong-reviewer']) {
      await t.test(`reclaiming a released legacy order: ${stage}`,async ctx=>{
        process.env.DISPATCH_SINGLE_REVIEW='0';
        await order(stage);
        const initial=(await jobs.claimOrder('DP'+stage))!;
        const {jobId}=initial;
        ctx.after(async()=>{await pool.query("UPDATE dispatch_automation_jobs SET status='closed' WHERE id=?",[jobId]);});
        const pair=files(jobId);
        const proof=await jobs.submitFlat(jobId,initial.lease,initial.version,pair.effectKey,pair.comparisonKey,{...pair.checks,width:900});
        if (stage!=='unconfirmed') await jobs.decide(jobId,proof.version,'plate',undefined,undefined,'admin');
        const plate=['plating','submitted','revoked'].includes(stage) ? (await jobs.claimOrder('DP'+stage,true,jobId))! : null;
        if (plate && stage!=='plating') {
          await jobs.submit(jobId,plate.lease,{...pair,checks:{width:1200,layers:5}},plate.version);
          if (stage==='revoked') await jobs.decide(jobId,plate.version+1,'revise','请重画右侧文字',undefined,'admin');
        }
        const archived=(await jobs.draftHistory([jobId])).map(row=>row.draft);
        await releaseArtistOrder(stage,{id:'artist',username:'画师',isAdmin:false,isDesigner:true},'设备维护',randomUUID());
        if (plate) await assert.rejects(jobs.renew(jobId,plate.lease),{status:409});
        if (stage==='buyer-edit') await updateDispatchRequirements(stage,'buyer',{revision:'0',requestId:randomUUID(),hollow:true},async()=>{});
        if (stage==='no-snapshot') await pool.query('DELETE FROM dispatch_automation_drafts WHERE job_id=?',[jobId]);
        if (stage==='wrong-file') await pool.query('UPDATE dispatch_automation_jobs SET effect_key=? WHERE id=?',[files(jobId).effectKey,jobId]);
        if (stage==='wrong-reviewer') await pool.query(`UPDATE dispatch_automation_jobs SET checks_json=JSON_SET(checks_json,'$.flatReviewer','buyer') WHERE id=?`,[jobId]);
        process.env.DISPATCH_SINGLE_REVIEW='1';
        assert.equal(await jobs.claim(1,false),null);
        const resumed=(await jobs.claim(1,true,stage!=='approved'))!;
        assert.equal(resumed.jobId,jobId);
        assert.equal(resumed.singleReview,undefined);
        if (['approved','plating','submitted'].includes(stage)) {
          assert.equal(resumed.flatStage,'approved');
          assert.equal(resumed.flatReferenceKey,pair.effectKey);
          assert.equal(resumed.flatComparisonKey,pair.comparisonKey);
          assert.equal(resumed.flatSha256,pair.checks.flatSha256);
          assert.equal(resumed.flatVersion,proof.version);
          assert.equal(resumed.previousPsdKey,null);
          const checks=(await jobs.get(jobId))!.checks;
          assert.deepEqual([checks?.width,checks?.layers,checks?.psdChecks],[900,undefined,undefined]);
          assert.deepEqual((await jobs.draftHistory([jobId])).map(row=>row.draft),archived);
          await assert.rejects(jobs.submit(jobId,resumed.lease,files(jobId),resumed.version),{status:409});
          const newPlate={...pair,psdKey:files(jobId).psdKey};
          assert.equal((await jobs.submit(jobId,resumed.lease,newPlate,resumed.version)).status,'review');
        } else {
          assert.equal(resumed.flatStage,'preview');
          assert.equal(resumed.flatReferenceKey,null);
          if (stage==='buyer-edit') assert.equal(resumed.order.hollow,true);
          await assert.rejects(jobs.submit(jobId,resumed.lease,pair,resumed.version),{status:409});
        }
      });
    }
  } finally {
    await (await getMysqlPool()).end();
    process.env=original;
    await root.query('DROP DATABASE IF EXISTS '+database);
    await root.end();
  }
});
