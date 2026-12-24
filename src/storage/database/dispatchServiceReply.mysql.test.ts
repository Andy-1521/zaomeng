import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import mysql from 'mysql2/promise';
import { NextRequest } from 'next/server';
import { GET, POST } from '@/app/api/dispatch/orders/[id]/revision/route';
import { normalizeDispatchRevisionSubmission } from '@/lib/dispatchRevision';
import { suggestServiceReply } from '@/lib/dispatchServiceReply';
import { orderFormats, standardMaterialTemplate } from '@/lib/dispatchTemplates';
import { createAuthCookieValue } from '@/lib/serverAuth';
import { getMysqlPool } from './client';
import { initializeDatabase } from './init-db';

const socketPath = process.env.DISPATCH_TEST_MYSQL_SOCKET;
const text = (description:string) => ({description,clientId:randomUUID()});

test('draft replies require a current message, facts, text and idempotency key, without other actions', () => {
  const payload = {...text('回复内容'),replyToMessageId:randomUUID(),replyFactsRevision:'a'.repeat(64)};
  const parse = (overrides:object) => normalizeDispatchRevisionSubmission({...payload,...overrides},'reviewer',()=>false);
  assert.deepEqual(parse({quotedTicket:1}),{...payload,quotedTicket:1,attachments:[]});
  for (const invalid of [{replyToMessageId:undefined},{replyToMessageId:42},{replyToMessageId:' '},{replyFactsRevision:undefined},
    {replyFactsRevision:'abc'},{clientId:undefined},{description:' '},{resumeIntervention:'hold',buyerMessageId:'m'},
    {newTicket:true},{quotedTicket:1,resolvesTicket:1,buyerMessageId:'m'},{waitMinutes:5,jobVersion:1}]) {
    assert.throws(()=>parse(invalid));
  }
});

test('draft replies re-check the last buyer turn, authority and order facts under the write lock', {skip:!socketPath}, async t=>{
  assert.ok(socketPath?.startsWith('/'));
  const dbName = 'reply_test_'+randomUUID().replaceAll('-','');
  const root = await mysql.createConnection({socketPath,user:'root'});
  const original = {...process.env};
  try {
    await root.query('CREATE DATABASE '+dbName+' CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci');
    process.env.MYSQL_URL = 'mysql://root@localhost/'+dbName+'?socketPath='+encodeURIComponent(socketPath!);
    process.env.AUTH_COOKIE_SECRET = randomUUID();
    const pool = await getMysqlPool();
    await initializeDatabase();
    await pool.query(`INSERT INTO users(id,username,password,is_reviewer,is_admin) VALUES
      ('buyer','买家','test',0,0),('reviewer','接待人','test',1,0),('other','其他审核员','test',1,0),('admin','管理员','test',0,1)`);
    async function setup(id:string) {
      await pool.query(`INSERT INTO dispatch_orders(id,order_number,user_id,title,source_image_url,material,material_template,
        hollow,delivery_hours,status,reviewer_id) VALUES (?,?,'buyer','测试订单','/photo','通用',?,1,24,'in_progress','reviewer')`,
      [id,'DP'+id,JSON.stringify({imageOnly:true})]);
      await pool.query(`INSERT INTO dispatch_automation_jobs(id,order_id,status,version,attempt,revision_note,updated_at)
        VALUES (?,?,'queued',3,1,'内部画师记录',UTC_TIMESTAMP(3))`,[id,id]);
      const call = async (user:string,body?:object)=>{
        const request = new NextRequest(`http://localhost/api/dispatch/orders/${id}/revision`,body ? {method:'POST',body:JSON.stringify(body)} : {});
        request.cookies.set('user',createAuthCookieValue({id:user}));
        return (body ? POST : GET)(request,{params:Promise.resolve({id})});
      };
      const read = async (user='reviewer')=>(await (await call(user)).json()).data;
      const buyer = await call('buyer',text('请问进度怎么样了？'));
      assert.equal(buyer.status,200);
      assert.equal((await buyer.json()).data.replyFacts,undefined);
      const thread = await read();
      const suggestion = suggestServiceReply(thread,'in_progress');
      assert.ok(suggestion);
      const {replyToMessageId,replyFactsRevision} = suggestion;
      return {call,read,thread,payload:{...text(suggestion.text),replyToMessageId,replyFactsRevision}};
    }

    await t.test('only the assigned reviewer or administrator can send; concurrent retries insert once',async ()=>{
      const {call,read,thread,payload} = await setup('ownership');
      assert.equal((await read('buyer')).replyFacts,undefined);
      assert.equal((await read('other')).replyFacts,undefined);
      assert.equal((await read('admin')).replyFacts.revision,thread.replyFacts.revision);
      assert.deepEqual(thread.replyFacts,{status:'in_progress',delivery:'image',hollow:true,stage:'assigned',revision:payload.replyFactsRevision});
      assert.doesNotMatch(JSON.stringify(thread),/内部画师记录/);
      assert.equal((await call('buyer',payload)).status,403);
      assert.equal((await call('other',payload)).status,403);
      const results = await Promise.all([call('reviewer',payload),call('reviewer',payload)]);
      assert.deepEqual(results.map(result=>result.status),[200,200]);
      assert.deepEqual((await results[0].json()).data.replyFacts,thread.replyFacts);
      assert.equal((await call('admin',{...payload,clientId:randomUUID()})).status,409);
      assert.equal((await call('buyer',text('还有多久？'))).status,200);
      assert.equal((await call('reviewer',payload)).status,200);
      assert.equal((await call('reviewer',{...payload,description:'另一次回复'})).status,409);
      assert.equal((await call('reviewer',{...payload,replyToMessageId:(await read()).messages.at(-1).id})).status,409);
      assert.equal((await read()).messages.length,3);
    });
    await t.test('buyer follow-ups, reviewer transfers and newer replies invalidate unsent drafts',async()=>{
      const {call,read,payload} = await setup('conversation');
      await pool.query("UPDATE dispatch_orders SET reviewer_id='other' WHERE id='conversation'");
      assert.equal((await call('reviewer',payload)).status,403);
      assert.equal((await call('buyer',text('模板要换。'))).status,200);
      assert.equal((await call('other',payload)).status,409);
      assert.equal((await call('admin',text('我来核对模板。'))).status,200);
      const last = (await read('admin')).messages.at(-1);
      assert.equal((await call('other',{...payload,replyToMessageId:last.id})).status,409);
    });
    await t.test('a combined reply follows the latest buyer question and retrying it sends just one message',async()=>{
      const {call,read,payload} = await setup('combined');
      const draft = async (expected:string) => {
        const thread = await read();
        const suggestion = suggestServiceReply(thread,'in_progress');
        assert.ok(suggestion);
        const {replyToMessageId,replyFactsRevision} = suggestion;
        assert.equal(replyToMessageId,thread.messages.at(-1).id);
        assert.equal(suggestion.text,expected);
        return {...text(suggestion.text),replyToMessageId,replyFactsRevision};
      };
      assert.equal((await call('buyer',text('这单包含 PSD 吗？'))).status,200);
      const two = await draft(payload.description+'这单选的是仅高清成稿，不含分层 PSD。');
      assert.equal((await call('buyer',text('是镂空还是实底？'))).status,200);
      assert.equal((await call('reviewer',two)).status,409);
      const three = await draft(two.description+'工艺选的是镂空。');
      assert.notEqual(three.replyToMessageId,two.replyToMessageId);
      assert.equal((await call('reviewer',three)).status,200);
      assert.equal((await call('reviewer',three)).status,200);
      const buyer = await read('buyer');
      assert.equal(buyer.messages.length,4);
      assert.equal(buyer.messages.at(-1).text,three.description);
      assert.equal(suggestServiceReply(await read(),'in_progress'),null);
    });
    await t.test('a design instruction between two buyer questions prevents a partial reply',async()=>{
      const {call,read,payload} = await setup('mixed');
      assert.equal((await call('buyer',text('请把右下角的字改成蓝色。'))).status,200);
      assert.equal((await call('buyer',text('这单包含 PSD 吗？'))).status,200);
      assert.equal((await call('reviewer',payload)).status,409);
      const thread = await read();
      assert.equal(thread.messages.length,3);
      assert.equal(suggestServiceReply(thread,'in_progress'),null);
      assert.ok(suggestServiceReply({...thread,messages:thread.messages.slice(-1)},'in_progress'));
    });
    await t.test('only the template category is shared; replacing a custom PSD invalidates the old draft',async()=>{
      const {call,read} = await setup('template');
      assert.equal((await call('buyer',text('这单用的哪个 PSD 模板？'))).status,200);
      const select = async (material:string,selection:object) => {
        await pool.query("UPDATE dispatch_orders SET material=?,material_template=? WHERE id='template'",[material,JSON.stringify(selection)]);
        const thread = await read();
        assert.doesNotMatch(JSON.stringify(thread),/dispatch-templates|private\.psd|format-/);
        return thread;
      };
      for (const material of orderFormats) {
        const preset = await select(material,{id:standardMaterialTemplate(material)!.id});
        assert.equal(preset.replyFacts.template,material);
        assert.ok(suggestServiceReply(preset,'in_progress'));
      }
      const custom = (user='buyer') => ({key:`dispatch-templates/users/${user}/${randomUUID()}.psd`,name:'private.psd'});
      for (const selection of [{id:'unknown'},{none:true},{imageOnly:true},custom('other')]) {
        const unknown = await select('通用',selection);
        assert.equal(unknown.replyFacts.template,undefined);
        assert.equal(suggestServiceReply(unknown,'in_progress'),null);
      }
      const original = await select('自定义',custom());
      assert.equal(original.replyFacts.template,'custom');
      const draft = suggestServiceReply(original,'in_progress');
      assert.ok(draft);
      const replacement = await select('自定义',custom());
      assert.equal(replacement.replyFacts.template,'custom');
      assert.notEqual(replacement.replyFacts.revision,draft.replyFactsRevision);
      assert.equal((await call('reviewer',{...text(draft.text),replyToMessageId:draft.replyToMessageId,
        replyFactsRevision:draft.replyFactsRevision})).status,409);
      assert.equal((await read('buyer')).messages.length,2);
    });
    await t.test('a changed job, printing setting or delivery format invalidates an otherwise current message',async()=>{
      const {call,read,payload} = await setup('facts');
      await pool.query(`UPDATE dispatch_automation_jobs SET status='processing',lease='active',lease_expires_at=UTC_TIMESTAMP()+INTERVAL 1 HOUR,
        checks_json=JSON_OBJECT('revisionHollow',false) WHERE id='facts'`);
      const working = (await read()).replyFacts;
      assert.equal(working.stage,'working');
      assert.equal(working.hollow,false);
      assert.equal((await call('reviewer',payload)).status,409);
      await pool.query("UPDATE dispatch_automation_jobs SET lease_expires_at=UTC_TIMESTAMP()-INTERVAL 1 MINUTE WHERE id='facts'");
      assert.equal((await read()).replyFacts.stage,null);
      await pool.query("UPDATE dispatch_automation_jobs SET status='review' WHERE id='facts'");
      const review = (await read()).replyFacts;
      assert.equal(review.stage,'review');
      assert.equal((await call('reviewer',{...payload,replyFactsRevision:working.revision})).status,409);
      await pool.query("UPDATE dispatch_orders SET material_template=JSON_OBJECT('key','private-template','name','private.psd') WHERE id='facts'");
      const updated = await read();
      assert.equal(updated.replyFacts.delivery,'psd');
      assert.doesNotMatch(JSON.stringify(updated),/private-template|private.psd/);
      assert.equal((await call('reviewer',{...payload,replyFactsRevision:review.revision})).status,409);
      await pool.query("UPDATE dispatch_orders SET status='delivered',delivered_at=UTC_TIMESTAMP() WHERE id='facts'");
      assert.equal((await call('reviewer',{...payload,replyFactsRevision:updated.replyFacts.revision})).status,409);
      assert.equal((await read()).messages.length,1);
    });
    await t.test('a stop request during clarification holds the job instead of becoming a production answer',async()=>{
      const {call,read}=await setup('stop-work');
      const ask={...text('背景是否保留？'),waitMinutes:5,jobVersion:3};
      assert.equal((await call('reviewer',ask)).status,200);
      const waiting=await read();
      assert.ok(waiting.productionWait.until);
      assert.equal((await call('buyer',text('请问停工了吗？'))).status,200);
      const inquiry=await read();
      assert.deepEqual(inquiry.productionWait,waiting.productionWait);
      assert.ok(!inquiry.intervention);
      const stop=text('请先停工');
      for (let n=0;n<2;n++) assert.equal((await call('buyer',stop)).status,200);
      const paused=await read();
      assert.equal(paused.intervention?.messageId,paused.messages.at(-1).id);
      assert.equal(paused.intervention.willQueue,true);
      assert.equal(paused.replyFacts,undefined);
      assert.equal(paused.messages.length,4);
      const [[job]]=await pool.query<mysql.RowDataPacket[]>(`SELECT j.revision_note,j.question_id,j.reply_until,
        d.requirements_revision,d.intervention_message_id FROM dispatch_automation_jobs j
        JOIN dispatch_orders d ON d.id=j.order_id WHERE j.id='stop-work'`);
      assert.deepEqual({...job},{revision_note:'内部画师记录',question_id:null,reply_until:null,
        requirements_revision:'0',intervention_message_id:paused.intervention.messageId});
    });
    await t.test('a pending cancellation, intervention or cancelled order blocks the draft with no side effects',async()=>{
      const {call,read,payload} = await setup('paused');
      for (const change of ["cancellation_history=JSON_ARRAY(JSON_OBJECT('action','request'))",
        "cancellation_history=NULL,intervention_message_id='pending'", "intervention_message_id=NULL,status='cancelled'"]) {
        await pool.query(`UPDATE dispatch_orders SET ${change} WHERE id='paused'`);
        assert.equal((await read()).replyFacts,undefined);
        assert.equal((await call('reviewer',payload)).status,409);
        assert.equal((await read()).messages.length,1);
      }
    });
    await t.test('a staff reply, its retry and a reload preserve another ticket on the same order',async()=>{
      const {call,read}=await setup('two-tickets');
      await pool.query("UPDATE dispatch_orders SET status='delivered',delivered_at=UTC_TIMESTAMP() WHERE id='two-tickets'");
      for (const note of ['补齐镜头区域。','左下角改实底。']) {
        const result=await call('buyer',{...text(note),newTicket:true});
        assert.equal(result.status,200);
        assert.equal((await result.json()).data.pendingReplyTickets,undefined);
      }
      assert.deepEqual((await read()).pendingReplyTickets.sort(),[1,2]);
      const first={...text('镜头区域已收到。'),quotedTicket:1};
      for (const payload of [first,first]) {
        const result=await call('reviewer',payload);
        assert.equal(result.status,200);
        assert.deepEqual((await result.json()).data.pendingReplyTickets,[2]);
      }
      const reloaded=await read();
      assert.deepEqual(reloaded.pendingReplyTickets,[2]);
      assert.equal(reloaded.messages.filter((m:{text:string})=>m.text===first.description).length,1);
      assert.equal((await read('buyer')).pendingReplyTickets,undefined);
      assert.equal((await call('reviewer',{...text('左下角按实底处理。'),quotedTicket:2})).status,200);
      assert.deepEqual((await read()).pendingReplyTickets,[]);
    });
    await t.test('a repair update stays on its own ticket and expires when the artist submits a new draft',async()=>{
      const {call,read} = await setup('repair');
      await pool.query("UPDATE dispatch_orders SET status='delivered',delivered_at=UTC_TIMESTAMP() WHERE id='repair'");
      for (const note of ['补齐画面','调整边缘']) {
        assert.equal((await call('buyer',{...text(note),newTicket:true})).status,200);
      }
      await pool.query("UPDATE dispatch_revision_messages SET ticket_state=IF(ticket_no=1,'resolved','working') WHERE order_id='repair' AND ticket_no IS NOT NULL");
      await pool.query(`INSERT INTO dispatch_after_sale_work(order_id,job_id,client_id,actor_id,ticket_no,delivery_version,job_version,buyer_messages,note,attachments,fingerprint,created_at)
        VALUES ('repair','repair','request','reviewer',2,0,3,2,'修稿','[]','test',UTC_TIMESTAMP(3))`);
      await pool.query("UPDATE dispatch_automation_jobs SET production_mode='manual',status='processing',worker_progress_at=UTC_TIMESTAMP(3) WHERE id='repair'");
      assert.equal((await call('buyer',{...text('修稿进度怎么样了？'),quotedTicket:2})).status,200);
      const draft = async ()=>{
        const thread = await read();
        const suggestion = suggestServiceReply(thread,'delivered');
        assert.ok(suggestion);
        const {replyToMessageId,replyFactsRevision} = suggestion;
        return {...text(suggestion.text),replyToMessageId,replyFactsRevision,quotedTicket:2};
      };
      const working = await draft();
      assert.match(working.description,/正在制作/);
      assert.equal((await call('reviewer',{...working,quotedTicket:1})).status,409);
      await pool.query("UPDATE dispatch_automation_jobs SET status='review',version=4 WHERE id='repair'");
      assert.equal((await call('reviewer',working)).status,409);
      const review = await draft();
      assert.match(review.description,/待审核/);
      assert.equal((await call('reviewer',review)).status,200);
      assert.equal((await read()).messages.at(-1).quotedTicket,2);
      await pool.query(`INSERT INTO dispatch_automation_drafts(job_id,review_version,source,effect_key,checks_json) VALUES
        ('repair',2,'artist','older-ticket',NULL),('repair',3,'artist','first',NULL),('repair',4,'replacement','second',NULL)`);
      assert.equal((await call('buyer',{...text('这张工单提审了几次？'),quotedTicket:2})).status,200);
      const two=await draft();
      assert.equal(two.description,'这张工单已提审 2 次。');
      await pool.query(`UPDATE dispatch_automation_drafts SET checks_json=JSON_OBJECT('supersededBeforeReview',TRUE)
        WHERE job_id='repair' AND review_version=3`);
      assert.equal((await call('reviewer',two)).status,409);
      const one=await draft();
      assert.equal(one.description,'这张工单已提审 1 次。');
      assert.equal((await call('reviewer',one)).status,200);
    });
  } finally {
    if (process.env.MYSQL_URL !== original.MYSQL_URL) await (await getMysqlPool()).end();
    process.env = original;
    await root.query('DROP DATABASE IF EXISTS '+dbName);
    await root.end();
  }
});
