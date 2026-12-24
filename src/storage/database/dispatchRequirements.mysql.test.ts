import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { type TestContext } from 'node:test';
import mysql from 'mysql2/promise';
import { DispatchAutomationError } from '@/lib/dispatchAutomationError';
import { standardMaterialTemplate } from '@/lib/dispatchTemplates';
import { getMysqlPool } from './client';
import { dispatchAutomation as jobs } from './dispatchAutomation';
import { dispatchOrderManager as orders } from './dispatchOrderManager';
import { updateDispatchRequirements } from './dispatchRequirements';
import { databaseRevisionConversation } from './dispatchRevisionManager';
import { normalizeDispatchRevisionSubmission } from '@/lib/dispatchRevision';
import { changeDispatchReviewer } from './dispatchReviewer';
import { initializeDatabase } from './init-db';

const socketPath = process.env.DISPATCH_TEST_MYSQL_SOCKET;
const template = (user = 'buyer') => ({ key: `dispatch-templates/users/${user}/${randomUUID()}.psd`, name: '我的印刷模板.psd' });
const edit = (changes: object, revision = '0') => ({ requestId: randomUUID(), revision, ...changes });
const noTemplate = async () => assert.fail('Unexpected PSD lookup');
const update = (id: string, body: unknown, verify: (key: string) => Promise<void> = noTemplate) =>
  updateDispatchRequirements(id, 'buyer', body, verify);
const read = async (id: string) => (await orders.getById(id))!;
type Claim = NonNullable<Awaited<ReturnType<typeof jobs.claim>>>;

test('buyer requirements follow the active order, draft and delivery version', { skip: !socketPath }, async t => {
  assert.ok(socketPath && socketPath.startsWith('/'));
  const root = await mysql.createConnection({ socketPath, user: 'root' });
  const database = 'dispatch_requirements_' + randomUUID().replaceAll('-', '');
  const original = { ...process.env };
  try {
    await root.query('CREATE DATABASE ' + database + ' CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci');
    process.env.MYSQL_URL = 'mysql://root@localhost/' + database + '?socketPath=' + encodeURIComponent(socketPath);
    process.env.DISPATCH_AUTOMATION_DESIGNER_IDS = 'robot';
    const pool = await getMysqlPool();
    await initializeDatabase();
    await pool.query(`INSERT INTO users(id,username,password,is_designer,is_reviewer) VALUES
      ('buyer','买家','x',0,0),('robot','自动画师','x',1,0),('artist','手动画师','x',1,0),('staff','审核员','x',0,1),
      ('colleague','其他审核员','x',0,1)`);

    async function seed(id: string, imageOnly = false) {
      const selection = imageOnly ? { imageOnly: true } : { id: standardMaterialTemplate('通用')!.id };
      await pool.query(`INSERT INTO dispatch_orders(id,order_number,user_id,title,source_image_url,material,material_template,
        hollow,hollow_details,hollow_attachments,note,delivery_hours,status,created_at)
        VALUES (?,?,'buyer','改稿测试','src','通用',?,1,'右侧透底','[]','保留签名',24,'pending_assignment',NOW())`,
      [id, 'DP' + id, JSON.stringify(selection)]);
    }
    async function messages(id: string) {
      const [rows] = await pool.query<mysql.RowDataPacket[]>(`SELECT sender_id,sender_role,message_text,before_delivery,client_id,ticket_no
        FROM dispatch_revision_messages WHERE order_id=?`, [id]);
      return rows;
    }
    async function start(ctx: TestContext, id: string, imageOnly = false) {
      await seed(id, imageOnly);
      await pool.query('UPDATE dispatch_orders SET created_at=NOW()-INTERVAL 4 MINUTE WHERE id=?', [id]);
      ctx.after(async () => {
        await pool.query("UPDATE dispatch_automation_jobs SET status='closed' WHERE order_id=?", [id]);
      });
      await changeDispatchReviewer(id, 'staff', { action: 'claim' });
      const claim = async () => {
        const work = await jobs.claim(1, true);
        assert.ok(work);
        assert.equal(work.order.id, id);
        return work;
      };
      const first = await claim();
      const { jobId } = first;
      const current = async () => (await jobs.get(jobId))!;
      const key = (kind: string) => `dispatch-review/${jobId}/${kind}-${randomUUID()}.${kind === 'psd' ? 'psd' : 'png'}`;
      const art = () => ({ effectKey: key('effect'), comparisonKey: key('comparison'), psdKey: key('psd') });
      const flat = (work: Claim, files: ReturnType<typeof art>, hollow = work.order.hollow) =>
        jobs.submitFlat(jobId, work.lease, work.version, files.effectKey, files.comparisonKey, { hollow });
      const plate = async (work: Claim, files: ReturnType<typeof art>) => {
        const review = await flat(work, files);
        await jobs.decide(jobId, review.version, 'plate', undefined, undefined, 'staff');
        const approved = await claim();
        assert.equal(approved.flatStage, 'approved');
        assert.equal(approved.flatReferenceKey, files.effectKey);
        return approved;
      };
      const submit = (work: Claim, files: ReturnType<typeof art>) =>
        jobs.submit(jobId, work.lease, { ...files, checks: { hollow: work.order.hollow } }, work.version);
      const approve = (version: number, selected = version) =>
        jobs.decide(jobId, version, 'approve', undefined, undefined, 'staff', [], selected);
      return { first, jobId, current, claim, art, flat, plate, submit, approve };
    }

    const staff = {id:'staff',username:'审核员',isAdmin:false,isReviewer:true,isDesigner:false};
    const buyer = {id:'buyer',username:'买家',isAdmin:false,isDesigner:false};
    const chat = (description:string) => ({description,attachments:[],clientId:randomUUID()});
    const ask = (jobVersion:number) => normalizeDispatchRevisionSubmission({ ...chat('请确认背景是否镂空？'),waitMinutes:5,jobVersion },staff.id,()=>false);
    const resume = (messageId:string, buyerMessageId = messageId) => normalizeDispatchRevisionSubmission({
      ...chat('已核对，按刚才确认的要求继续。'),resumeIntervention:messageId,buyerMessageId,
    },staff.id,()=>false);
    const inTask = async (id:string, task:'artwork'|'intervention') =>
      (await orders.list({desk:staff,task})).some(order=>order.id===id);

    await t.test('a buyer can open a service conversation without changing the artwork or interrupting the artist',async ctx=>{
      const id='buyer-opens-chat';
      const {first,jobId,current}=await start(ctx,id);
      assert.equal((await databaseRevisionConversation(id,buyer)).canSend,true);
      const prompt=chat('请问还要多久？');
      await databaseRevisionConversation(id,buyer,prompt);
      await databaseRevisionConversation(id,buyer,prompt);
      const thread=await databaseRevisionConversation(id,staff);
      assert.deepEqual(thread.messages.map(m=>m.text),[prompt.description]);
      assert.ok(!thread.intervention);
      assert.equal((await current()).version,first.version);
      assert.equal((await read(id)).requirementsRevision,'0');
      assert.equal((await jobs.workerBrief(jobId,first.lease)).note,first.revisionNote);
      await jobs.renew(jobId,first.lease);
    });

    await t.test('asking about a refund does not stop work; requesting cancellation holds it for staff without cancelling',async ctx=>{
      const id='refund-or-cancel';
      const {first,jobId}=await start(ctx,id);
      await databaseRevisionConversation(id,buyer,chat('请问还要多久？这单能不能申请退款？'));
      assert.ok(!(await databaseRevisionConversation(id,staff)).intervention);
      await jobs.renew(jobId,first.lease);
      const sent=await databaseRevisionConversation(id,buyer,chat('帮我取消这单'));
      assert.equal((await databaseRevisionConversation(id,staff)).intervention?.messageId,sent.messages.at(-1)?.id);
      assert.equal((await read(id)).status,'in_progress');
      await assert.rejects(jobs.renew(jobId,first.lease),{status:409});
      assert.equal(await jobs.claim(1,true),null);
    });

    await t.test('an escalation outlives the clarification timeout; only the assigned reviewer can resume on the latest message',async ctx=>{
      const id='intervention-wait';
      const {first,jobId,claim}=await start(ctx,id);
      await databaseRevisionConversation(id,staff,ask(first.version));
      const stop=chat('申请退款，停止制作');
      const sent=await databaseRevisionConversation(id,buyer,stop);
      const messageId=sent.messages.at(-1)!.id;
      await databaseRevisionConversation(id,buyer,stop);
      const held=await databaseRevisionConversation(id,staff);
      assert.equal(held.intervention?.messageId,messageId);
      assert.equal(held.intervention?.buyerMessageId,messageId);
      assert.equal(held.intervention?.canResume,true);
      assert.equal(held.intervention?.willQueue,true);
      assert.ok(await inTask(id,'intervention'));
      await pool.query(`UPDATE dispatch_automation_jobs SET reply_until=UTC_TIMESTAMP(3)-INTERVAL 1 SECOND
        WHERE id=? AND reply_until IS NOT NULL`,[jobId]);
      assert.equal(await jobs.claim(1,true),null);
      const stale=resume(messageId);
      await assert.rejects(databaseRevisionConversation(id,buyer,stale),{status:403});
      await assert.rejects(databaseRevisionConversation(id,{...staff,id:'colleague'},stale),{status:403});
      await databaseRevisionConversation(id,staff,chat('正在帮您核实。'));
      assert.ok(await inTask(id,'intervention'));
      assert.equal(await jobs.claim(1,true),null);
      const followUp=await databaseRevisionConversation(id,buyer,chat('已经沟通好，按原要求继续吧'));
      const last=followUp.messages.at(-1)!.id;
      await assert.rejects(databaseRevisionConversation(id,staff,stale),{status:409});
      await assert.rejects(databaseRevisionConversation(id,staff,resume(randomUUID(),last)),{status:409});
      const pending=await databaseRevisionConversation(id,staff);
      assert.equal(pending.intervention?.buyerMessageId,last);
      assert.deepEqual(pending.messages.map(m=>m.role),['admin','buyer','admin','buyer']);
      assert.equal(await jobs.claim(1,true),null);
      const release=resume(messageId,last);
      await databaseRevisionConversation(id,staff,release);
      await databaseRevisionConversation(id,staff,release);
      const released=await databaseRevisionConversation(id,staff);
      assert.ok(!released.intervention);
      assert.equal(released.messages.filter(m=>m.text===release.description).length,1);
      assert.ok(!await inTask(id,'intervention'));
      const work=await claim();
      assert.doesNotMatch(work.revisionNote,/退款|停止制作/);
      assert.equal(work.attempt,first.attempt+1);
      assert.equal((await read(id)).status,'in_progress');
    });

    await t.test('a handoff during PSD work revokes the lease but keeps the confirmed flat on explicit resume',async ctx=>{
      const id='intervention-plate';
      const {first,jobId,claim,art,plate,submit,current}=await start(ctx,id);
      const files=art();
      const plating=await plate(first,files);
      const sent=await databaseRevisionConversation(id,buyer,chat('转人工'));
      const messageId=sent.messages.at(-1)!.id;
      assert.ok(await inTask(id,'intervention'));
      await assert.rejects(jobs.renew(jobId,plating.lease),{status:409});
      await assert.rejects(submit(plating,files),{status:409});
      assert.equal(await jobs.claim(1,true),null);
      await databaseRevisionConversation(id,staff,resume(messageId));
      const resumed=await claim();
      assert.notEqual(resumed.lease,plating.lease);
      assert.equal(resumed.flatStage,'approved');
      assert.equal(resumed.flatVersion,plating.flatVersion);
      assert.equal(resumed.flatReferenceKey,files.effectKey);
      assert.equal(resumed.flatComparisonKey,files.comparisonKey);
      assert.doesNotMatch(resumed.revisionNote,/转人工/);
      await submit(resumed,files);
      assert.equal((await current()).status,'review');
      assert.equal((await read(id)).deliveredAt,null);
    });

    await t.test('a held proof is not approvable or reissued and returns to review without a new draft',async ctx=>{
      const id='intervention-review';
      const {first,jobId,art,flat,current}=await start(ctx,id,true);
      const files=art();
      const proof=await flat(first,files);
      const sent=await databaseRevisionConversation(id,buyer,chat('转人工'));
      const messageId=sent.messages.at(-1)!.id;
      const held=await databaseRevisionConversation(id,staff);
      assert.equal(held.intervention?.willQueue,false);
      assert.ok(await inTask(id,'intervention'));
      assert.ok(!await inTask(id,'artwork'));
      await assert.rejects(jobs.decide(jobId,proof.version,'approve',undefined,undefined,'staff',[],proof.version,undefined,messageId),{status:409});
      await assert.rejects(jobs.decide(jobId,proof.version,'revise','改稿',undefined,'staff'),{status:409});
      await databaseRevisionConversation(id,staff,resume(messageId));
      assert.ok(await inTask(id,'artwork'));
      assert.equal(await jobs.claim(1,true),null);
      assert.equal((await current()).effectKey,files.effectKey);
      assert.equal((await jobs.draftHistory([jobId])).length,1);
      assert.equal((await read(id)).deliveredAt,null);
    });

    await t.test('closing a service escalation cannot turn an existing production failure into a retry',async ctx=>{
      const id='intervention-failed';
      const {first,jobId,current}=await start(ctx,id);
      await jobs.fail(jobId,first.lease,'Photoshop 暂存盘已满');
      const failed=await current();
      const sent=await databaseRevisionConversation(id,buyer,chat('转人工'));
      assert.equal((await databaseRevisionConversation(id,staff)).intervention?.willQueue,false);
      await assert.rejects(jobs.decide(jobId,failed.version,'retry',undefined,undefined,'staff'),{status:409});
      await databaseRevisionConversation(id,staff,resume(sent.messages.at(-1)!.id));
      const state=await current();
      assert.equal(state.status,'failed');
      assert.equal(state.error,failed.error);
      assert.equal(state.attempt,failed.attempt);
      assert.equal(await jobs.claim(1,true),null);
    });

    await t.test('buyer chat remains visible to the first reviewer and invalidates a stale plate or delivery even after staff replies', async ctx => {
      const id = 'first-chat';
      const {first,jobId,art,flat,claim,submit,current} = await start(ctx,id);
      const files = art();
      const proof = await flat(first,files);
      await databaseRevisionConversation(id,staff,chat('请核对图案'));
      const reply = await databaseRevisionConversation(id,buyer,chat('先不要交付，右上角的月亮请去掉'));
      const firstId = reply.messages.at(-1)!.id;
      await databaseRevisionConversation(id,staff,chat('收到'));
      const decide = (action:'plate'|'approve',version:number,messageId?:string)=>
        jobs.decide(jobId,version,action,undefined,undefined,'staff',[],version,undefined,messageId);
      await assert.rejects(decide('plate', proof.version), {status:409,message:/留言/});
      await decide('plate', proof.version, firstId);
      await submit(await claim(),files);
      const version = (await current()).version;
      const next = await databaseRevisionConversation(id,buyer,{...chat(''),attachments:[{name:'改动.png',size:40,url:'https://example.test/note.png'}]});
      await databaseRevisionConversation(id,buyer,chat('谢谢！'));
      const thread = await databaseRevisionConversation(id,staff);
      assert.deepEqual(thread.messages.filter(m=>m.reviewNote).map(m=>m.id),[firstId,next.messages.at(-1)!.id]);
      assert.ok(next.messages.every(m=>!m.reviewNote));
      const ownReview = {...buyer,isAdmin:true};
      assert.ok((await databaseRevisionConversation(id,ownReview)).messages.every(m=>!m.reviewNote));
      const panel = await databaseRevisionConversation(id,ownReview,undefined,true);
      assert.deepEqual(panel.messages.filter(m=>m.reviewNote).map(m=>m.id),[firstId,next.messages.at(-1)!.id]);
      await assert.rejects(decide('approve',version,firstId),{status:409,message:/留言/});
      assert.equal((await read(id)).deliveredAt,null);
      await decide('approve',version,next.messages.at(-1)!.id);
      assert.equal((await read(id)).status,'delivered');
    });
    await t.test('a finish change before assignment is enforced on the first claim', async ctx => {
      const id = 'pending-finish';
      await seed(id);
      await update(id, edit({ hollow:false }));
      await pool.query('UPDATE dispatch_orders SET created_at=NOW()-INTERVAL 4 MINUTE WHERE id=?', [id]);
      ctx.after(async () => {
        await pool.query("UPDATE dispatch_automation_jobs SET status='closed' WHERE order_id=?", [id]);
      });
      assert.equal(await jobs.claim(1,false),null);
      const work = await jobs.claim(1,true);
      assert.equal(work?.order.id,id);
      assert.equal(work?.order.revisionHollow,false);
      assert.equal(work?.order.hollow,false);
      assert.equal(work?.order.hollowDetails,null);
      assert.deepEqual(work?.order.hollowAttachments,[]);
    });

    await t.test('an explicit print correction in ordinary chat supersedes an active task', async ctx => {
      const id = 'chat-finish';
      const {first,claim,jobId} = await start(ctx,id);
      await databaseRevisionConversation(id,staff,chat('您好'));
      await databaseRevisionConversation(id,buyer,chat('文字不要镂空'));
      await jobs.renew(jobId,first.lease);
      await databaseRevisionConversation(id,buyer,chat('整单不要镂空，谢谢'));
      await assert.rejects(jobs.renew(jobId,first.lease), {status:409});
      const work = await claim();
      assert.equal(work.order.revisionHollow,false);
      assert.equal((await read(id)).hollow,false);
      assert.match(work.revisionNote,/整单不要镂空/);
      assert.doesNotMatch(work.revisionNote,/文字不要镂空/);
    });

    await t.test('a stale artist question cannot requeue a failed worker through a buyer wait', async ctx => {
      const id='wait-interruption';
      const {first,jobId,current}=await start(ctx,id);
      await jobs.fail(jobId,first.lease,'画师制作进程未完成，Windows 报告系统提交额度不足',
        {nextStep:'请确认背景是否镂空',images:[]});
      const failed=await current();
      assert.equal((await databaseRevisionConversation(id,staff)).productionWait,undefined);
      await assert.rejects(databaseRevisionConversation(id,staff,ask(failed.version)),{status:409});
      assert.deepEqual(await current(),failed);
      assert.deepEqual(await messages(id),[]);
      const [history]=await pool.query('SELECT action FROM dispatch_artwork_failures WHERE job_id=?',[jobId]);
      assert.deepEqual(history,[]);
      assert.equal(await jobs.claim(1,true),null);
    });

    await t.test('a real artist question can still wait for a buyer and resume with their answer', async ctx => {
      const id='wait-artist-question';
      const {first,jobId,current,claim}=await start(ctx,id);
      await jobs.fail(jobId,first.lease,'背景有些地方看不清',{nextStep:'请确认背景是否镂空',images:[]});
      const {version}=await current();
      assert.equal((await databaseRevisionConversation(id,staff)).productionWait?.version,version);
      assert.ok((await databaseRevisionConversation(id,staff,ask(version))).productionWait?.until);
      assert.equal(await jobs.claim(1,true),null);
      await databaseRevisionConversation(id,buyer,chat('不要镂空'));
      assert.equal((await claim()).order.hollow,false);
    });

    await t.test('only explicit clarification waits block a claim; multiple replies reach the new brief once', async ctx => {
      const id='clarify';
      const {first,claim,jobId,current} = await start(ctx,id);
      const plain = await databaseRevisionConversation(id,staff,chat('您好'));
      assert.equal(plain.productionWait?.version,first.version);
      await databaseRevisionConversation(id,buyer,chat('请问还要多久？'));
      await jobs.renew(jobId,first.lease);
      await assert.rejects(databaseRevisionConversation(id,buyer,ask(first.version)),{status:403});
      await assert.rejects(databaseRevisionConversation(id,staff,ask(first.version+1)),{status:409});
      const question=ask(first.version);
      const result = await databaseRevisionConversation(id,staff,question);
      assert.ok(result.productionWait?.until);
      await databaseRevisionConversation(id,staff,question);
      assert.equal((await current()).version,first.version+1);
      await assert.rejects(jobs.renew(jobId,first.lease));
      await databaseRevisionConversation(id,buyer,chat('请问还要多久？'));
      for (const query of ['请问，这单包含 PSD 吗？','这张图是镂空的吗？','这个订单到哪一步了？',
        '这单有PSD么？','还有多久能做好？','请问，退款，需要等多久？','画完了吗？这单包含 PSD 吗？',
        '多久能好？','这单用的是哪个模板？','请问能不能退款？','画师接手了吗？','已交付了吗？','改好了吗？']) {
        await databaseRevisionConversation(id,buyer,chat(query));
        assert.equal((await current()).version,first.version+1,query);
        assert.equal((await databaseRevisionConversation(id,staff)).productionWait?.until,result.productionWait?.until,query);
      }
      assert.equal(await jobs.claim(1,true),null);
      const answer=chat('不要镂空');
      const reply=await databaseRevisionConversation(id,buyer,answer);
      assert.equal(reply.productionWait,undefined);
      await databaseRevisionConversation(id,buyer,answer);
      await databaseRevisionConversation(id,buyer,{...chat('保留红色文字'),attachments:[{name:'文字.png',size:40,url:'https://example.test/note.png'}]});
      const work=await claim();
      assert.equal(work.order.hollow,false);
      assert.match(work.revisionNote,/请确认背景是否镂空/);
      assert.equal(work.revisionNote.match(/请确认背景是否镂空/g)?.length,1);
      assert.equal(work.revisionNote.match(/不要镂空/g)?.length,1);
      assert.match(work.revisionNote,/保留红色文字/);
      assert.doesNotMatch(work.revisionNote,/还要多久|包含 PSD|是镂空的吗|到哪一步|有PSD么|多久能做好|退款/);
      assert.equal(work.revisionAttachments[0].name,'文字.png');
      const revision = (await read(id)).requirementsRevision;
      await databaseRevisionConversation(id,buyer,chat('谢谢！'));
      await databaseRevisionConversation(id,buyer,chat('好的'));
      await databaseRevisionConversation(id,buyer,chat('什么时候能交付？'));
      assert.equal((await read(id)).requirementsRevision,revision);
      await jobs.renew(jobId,work.lease);
      await databaseRevisionConversation(id,staff,chat('收到'));
      await databaseRevisionConversation(id,buyer,chat('谢谢'));
      await jobs.renew(jobId,work.lease);
    });

    await t.test('timeout resumes unattended, a late answer invalidates artwork and never approves it',async ctx=>{
      const id='delayed';
      const {first,jobId,claim,art,flat,current} = await start(ctx,id);
      await databaseRevisionConversation(id,staff,ask(first.version));
      await pool.query('UPDATE dispatch_automation_jobs SET reply_until=UTC_TIMESTAMP(3)-INTERVAL 1 SECOND WHERE id=?',[jobId]);
      const resumed=await claim();
      assert.match(resumed.revisionNote,/尚未回复/);
      const submitted=await flat(resumed,art());
      await databaseRevisionConversation(id,buyer,chat('不要镂空'));
      await assert.rejects(jobs.decide(jobId,submitted.version,'plate',undefined,undefined,'staff'),{status:409});
      assert.equal((await current()).status,'queued');
      const latest=await claim();
      assert.doesNotMatch(latest.revisionNote,/买家尚未回复/);
      assert.equal(latest.order.hollow,false);
      assert.equal(latest.flatReferenceKey,null);
      assert.equal(latest.flatStage,'preview');
      assert.equal((await read(id)).deliveredAt,null);
    });

    const expireQuestion = (jobId:string) => pool.query(
      'UPDATE dispatch_automation_jobs SET reply_until=UTC_TIMESTAMP(3)-INTERVAL 1 SECOND WHERE id=?',[jobId]);

    await t.test('late text clarifications refresh the running preview in place and require the latest reply at review',async ctx=>{
      const id='late-text';
      const {first,jobId,claim,current,art}=await start(ctx,id);
      const question={...ask(first.version),description:'右下角的字要用什么颜色？'};
      await databaseRevisionConversation(id,staff,question);
      await expireQuestion(jobId);
      const resumed=await claim();
      await jobs.renew(jobId,resumed.lease,'codex');
      await databaseRevisionConversation(id,buyer,chat('麻烦催一下，谢谢！'));
      await databaseRevisionConversation(id,staff,chat('已经在画了。'));
      assert.equal((await current()).version,resumed.version);
      assert.equal((await read(id)).requirementsRevision,'0');
      const answer=chat('右下角用红字');
      await databaseRevisionConversation(id,buyer,answer);
      await databaseRevisionConversation(id,buyer,answer);
      const brief=await jobs.workerBrief(jobId,resumed.lease);
      assert.equal(brief.version,resumed.version+1);
      await assert.rejects(jobs.fail(jobId,resumed.lease,'待确认文字颜色',{nextStep:'右下角用什么颜色？',images:[]},resumed.version),{status:409});
      assert.equal(brief.flatStage,'preview');
      assert.equal(brief.note.match(/右下角用红字/g)?.length,1);
      assert.match(brief.note,/右下角的字要用什么颜色/);
      assert.doesNotMatch(brief.note,/催一下|已经在画|尚未回复|待确认：/);
      const follow=await databaseRevisionConversation(id,buyer,chat('保留原来的手写笔画'));
      await databaseRevisionConversation(id,buyer,chat('能快点吗？'));
      const fresh=await jobs.workerBrief(jobId,resumed.lease);
      assert.equal(fresh.version,brief.version+1);
      assert.match(fresh.note,/右下角用红字[\s\S]*保留原来的手写笔画/);
      assert.equal(fresh.note.match(/右下角的字要用什么颜色/g)?.length,1);
      assert.equal(fresh.note.match(/请对照最新回复/g)?.length,1);
      const active=await current();
      assert.equal(active.status,'processing');
      assert.equal(active.workerStage,'codex');
      assert.equal(active.attempt,resumed.attempt);
      assert.notEqual((await read(id)).requirementsRevision,'0');
      assert.equal((await jobs.reviewHistory([jobId])).get(jobId)?.filter(event=>event.kind==='buyer').length,2);
      await jobs.renew(jobId,resumed.lease);
      const files=art();
      const proof=await jobs.submitFlat(jobId,resumed.lease,fresh.version,files.effectKey,files.comparisonKey,{hollow:true});
      assert.equal(proof.status,'review');
      const plate=(messageId?:string)=>jobs.decide(jobId,proof.version,'plate',undefined,undefined,'staff',[],proof.version,undefined,messageId);
      await assert.rejects(plate(),{status:409,message:/留言/});
      await plate(follow.messages.at(-1)!.id);
      assert.equal((await claim()).flatReferenceKey,files.effectKey);
      assert.equal((await read(id)).deliveredAt,null);
    });

    await t.test('answer replaces only its own pending question and keeps intervening artist notes',async ctx=>{
      const id='late-supplement';
      const {first,jobId,claim}=await start(ctx,id);
      const question={...ask(first.version),description:'小字 (A+B)？\n红心保留吗？'};
      await databaseRevisionConversation(id,staff,question);
      await expireQuestion(jobId);
      const resumed=await claim();
      await jobs.decide(jobId,resumed.version,'supplement','沿用原始草莓，待确认：笔画颜色',undefined,'staff');
      await databaseRevisionConversation(id,buyer,chat('去掉小字，保留红心'));
      const brief=await jobs.workerBrief(jobId,resumed.lease);
      assert.match(brief.note,/沿用原始草莓，待确认：笔画颜色/);
      assert.doesNotMatch(brief.note,/买家尚未回复/);
      assert.equal(brief.note.split(question.description).length,2);
      assert.match(brief.note,/去掉小字，保留红心/);
    });

    await t.test('a late text reply during upload archives the unread preview for comparison only',async ctx=>{
      const id='late-text-upload';
      const {first,jobId,claim,flat,art,current}=await start(ctx,id,true);
      await databaseRevisionConversation(id,staff,{...ask(first.version),description:'签名需要保留吗？'});
      await expireQuestion(jobId);
      const resumed=await claim();
      await jobs.renew(jobId,resumed.lease,'upload');
      const reply=await databaseRevisionConversation(id,buyer,chat('保留右下角的签名'));
      const old=art();
      const stale=await flat(resumed,old);
      assert.equal(stale.status,'queued');
      assert.equal((await current()).status,'queued');
      assert.ok((await jobs.draftHistory([jobId])).some(({draft})=>draft.effectKey===old.effectKey && draft.checks?.supersededBeforeReview));
      await assert.rejects(jobs.workerBrief(jobId,resumed.lease),{status:409});
      const next=await claim();
      assert.match(next.revisionNote,/保留右下角的签名/);
      assert.equal(next.previousEffectKey,old.effectKey);
      const proof=await flat(next,art());
      assert.equal(proof.status,'review');
      await assert.rejects(jobs.decide(jobId,proof.version,'approve',undefined,undefined,'staff',[],stale.version,undefined,
        reply.messages.at(-1)!.id),{status:409});
      assert.equal((await read(id)).deliveredAt,null);
    });

    await t.test('late process changes, attached questions and plate work still require a new preview claim',async ctx=>{
      for (const reason of ['print','mixed','question-image','plate'] as const) {
        const id='late-restart-'+reason;
        const {first,jobId,claim,art,flat,current}=await start(ctx,id);
        const question={...ask(first.version),description:'右下角的签名要保留吗？',
          attachments:reason==='question-image' ? [{name:'图.png',size:40,url:'https://example.test/ink.png'}] : []};
        await databaseRevisionConversation(id,staff,question);
        await expireQuestion(jobId);
        let resumed=await claim();
        if (reason==='question-image') {
          assert.match(resumed.revisionNote,/提问附件仅在沟通中可见/);
          assert.deepEqual(resumed.revisionAttachments,[]);
        }
        if (reason==='plate') {
          const proof=await flat(resumed,art());
          await jobs.decide(jobId,proof.version,'plate',undefined,undefined,'staff');
          resumed=await claim();
          assert.equal(resumed.flatStage,'approved');
        }
        const text=reason==='print' ? '整张不要镂空' : reason==='mixed' ? '保留签名，背景改为实底' : '保留签名';
        await databaseRevisionConversation(id,buyer,chat(text));
        assert.equal((await current()).status,'queued',reason);
        await assert.rejects(jobs.renew(jobId,resumed.lease),{status:409});
        const next=await claim();
        assert.equal(next.flatStage,'preview');
        assert.ok(next.revisionNote.includes(text));
        assert.doesNotMatch(next.revisionNote,/买家尚未回复/);
        if (reason==='question-image') {
          assert.match(next.revisionNote,/提问附件仅在沟通中可见/);
          assert.deepEqual(next.revisionAttachments,[]);
          assert.doesNotMatch(next.revisionNote,/example\.test/);
        }
        if (reason==='print') assert.equal(next.order.hollow,false);
        await pool.query("UPDATE dispatch_automation_jobs SET status='closed' WHERE id=?",[jobId]);
      }
    });

    await t.test('a matching late finish keeps the active lease but still requires the latest chat for review',async ctx=>{
      const id='same-finish-active';
      const {first,jobId,claim,art,flat,current} = await start(ctx,id);
      await databaseRevisionConversation(id,staff,ask(first.version));
      await expireQuestion(jobId);
      const resumed=await claim();
      const answer=chat('要镂空，谢谢！');
      const reply=await databaseRevisionConversation(id,buyer,answer);
      await databaseRevisionConversation(id,buyer,answer);
      const live=await current();
      assert.equal(live.status,'processing');
      assert.equal(live.version,resumed.version);
      assert.equal(live.attempt,resumed.attempt);
      assert.doesNotMatch(live.revisionNote,/买家尚未回复/);
      assert.match(live.revisionNote,/买家已确认工艺/);
      assert.notEqual((await read(id)).requirementsRevision,'0');
      await jobs.renew(jobId,resumed.lease);
      await assert.rejects(flat(resumed,art(),false),{status:409,message:/镂空/});
      const proof=await flat(resumed,art());
      assert.equal(proof.status,'review');
      const plate=(buyerMessageId?:string)=>jobs.decide(jobId,proof.version,'plate',undefined,undefined,'staff',[],proof.version,undefined,buyerMessageId);
      await assert.rejects(plate(),{status:409,message:/留言/});
      const thread=await databaseRevisionConversation(id,staff);
      assert.deepEqual(thread.messages.map(m=>m.text),['请确认背景是否镂空？',answer.description]);
      await plate(reply.messages.at(-1)!.id);
      assert.equal((await claim()).flatStage,'approved');
    });

    await t.test('confirming the existing solid proof preserves it, but a subsequent change still invalidates it',async ctx=>{
      const id='same-finish-review';
      const {first,jobId,claim,art,flat,current} = await start(ctx,id,true);
      await update(id,edit({hollow:false}));
      const files=art();
      const proof=await flat(await claim(),files);
      assert.ok(proof.version>first.version);
      await databaseRevisionConversation(id,staff,ask(proof.version));
      await expireQuestion(jobId);
      const reply=await databaseRevisionConversation(id,buyer,chat('不要镂空'));
      const live=await current();
      assert.equal(live.status,'review');
      assert.equal(live.version,proof.version);
      assert.equal(live.effectKey,files.effectKey);
      assert.equal((await read(id)).deliveredAt,null);
      const approve=(buyerMessageId?:string)=>jobs.decide(jobId,proof.version,'approve',undefined,undefined,'staff',[],proof.version,undefined,buyerMessageId);
      await assert.rejects(approve(),{status:409,message:/留言/});
      await databaseRevisionConversation(id,buyer,chat('再去掉右侧小字'));
      await assert.rejects(approve(reply.messages.at(-1)!.id),{status:409});
      assert.equal((await current()).status,'queued');
      assert.match((await claim()).revisionNote,/再去掉右侧小字/);
    });

    await t.test('a late confirmation while plating retains the approved flat and requires a fresh final decision',async ctx=>{
      const id='same-finish-plate';
      const {first,jobId,claim,art,flat,submit,current} = await start(ctx,id);
      const files=art();
      const proof=await flat(first,files);
      await databaseRevisionConversation(id,staff,ask(proof.version));
      await expireQuestion(jobId);
      await jobs.decide(jobId,proof.version,'plate',undefined,undefined,'staff');
      const plating=await claim();
      const reply=await databaseRevisionConversation(id,buyer,chat('镂空'));
      const live=await current();
      assert.equal(live.status,'processing');
      assert.equal(live.version,plating.version);
      assert.equal(live.checks?.flatEffect,files.effectKey);
      assert.equal(live.checks?.flatStage,'approved');
      await submit(plating,files);
      const review=await current();
      assert.equal(review.status,'review');
      assert.equal((await read(id)).deliveredAt,null);
      const approve=(buyerMessageId?:string)=>jobs.decide(jobId,review.version,'approve',undefined,undefined,'staff',[],review.version,undefined,buyerMessageId);
      await assert.rejects(approve(),{status:409,message:/留言/});
      await approve(reply.messages.at(-1)!.id);
      assert.equal((await read(id)).sourceFileKey,files.psdKey);
    });

    await t.test('a matching reply and concurrent upload keep one review and no automatic delivery',async ctx=>{
      const id='late-upload';
      const {first,jobId,claim,art,flat,current} = await start(ctx,id,true);
      await databaseRevisionConversation(id,staff,ask(first.version));
      await expireQuestion(jobId);
      const resumed=await claim();
      const files=art();
      const [proof,reply]=await Promise.all([flat(resumed,files), databaseRevisionConversation(id,buyer,chat('镂空'))]);
      assert.equal((await current()).status,'review');
      assert.equal((await jobs.draftHistory([jobId])).length,1);
      assert.equal((await read(id)).deliveredAt,null);
      await assert.rejects(jobs.decide(jobId,proof.version,'approve',undefined,undefined,'staff'),{status:409,message:/留言/});
      await jobs.decide(jobId,proof.version,'approve',undefined,undefined,'staff',[],proof.version,undefined,reply.messages.at(-1)!.id);
    });

    await t.test('a matching flat alone cannot certify a PSD without finish evidence',async ctx=>{
      const id='late-unknown-psd';
      const {first,jobId,art,plate,current} = await start(ctx,id);
      const files=art();
      const plating=await plate(first,files);
      await jobs.submit(jobId,plating.lease,{...files,checks:{}},plating.version);
      const review=await current();
      assert.equal(review.checks?.hollow,true);
      await databaseRevisionConversation(id,staff,ask(review.version));
      await expireQuestion(jobId);
      await databaseRevisionConversation(id,buyer,chat('镂空'));
      assert.equal((await current()).status,'queued');
      assert.equal((await read(id)).deliveredAt,null);
    });

    await t.test('attachments, extra instructions and ambiguous or incompatible proof history never bypass a revision',async ctx=>{
      for (const reason of ['attachment','extra','unrelated','mismatch','unknown','older'] as const) {
        const id='late-'+reason;
        const {first,jobId,claim,art,flat,current}=await start(ctx,id,true);
        let proof=await flat(first,art(),reason!=='mismatch' && reason!=='older');
        if (reason==='older') {
          await jobs.decide(jobId,proof.version,'revise','重新核对',undefined,'staff');
          proof=await flat(await claim(),art());
        }
        if (reason==='unknown') await pool.query(
          "UPDATE dispatch_automation_drafts SET checks_json=JSON_REMOVE(checks_json,'$.hollow') WHERE job_id=?",[jobId]);
        const question=ask(proof.version);
        if (reason==='unrelated') question.description='左上角的文字要保留吗？';
        await databaseRevisionConversation(id,staff,question);
        await expireQuestion(jobId);
        await databaseRevisionConversation(id,buyer,{
          ...chat(reason==='extra' ? '整单恢复镂空，平面稿、效果图和 PSD 都要镂空。\n另加红字' : '镂空'),
          attachments:reason==='attachment' ? [{name:'参考.png',size:40,url:'https://example.test/ink.png'}] : [],
        });
        assert.equal((await current()).status,'queued',reason);
        assert.equal((await read(id)).deliveredAt,null);
        await pool.query("UPDATE dispatch_automation_jobs SET status='closed' WHERE id=?",[jobId]);
      }
    });

    await t.test('a progress update after timeout does not swallow a late answer or its reference', async ctx => {
      const id = 'delayed-after-progress';
      const { first, jobId, claim, current } = await start(ctx, id);
      const question = { ...ask(first.version), description: '右下角的字要用什么颜色？' };
      await databaseRevisionConversation(id,staff,question);
      await pool.query('UPDATE dispatch_automation_jobs SET reply_until=UTC_TIMESTAMP(3)-INTERVAL 1 SECOND WHERE id=?', [jobId]);
      const resumed = await claim();
      await databaseRevisionConversation(id,buyer,chat('请问还要多久？'));
      await databaseRevisionConversation(id,buyer,chat('开始画了吗？画师接手了吗？'));
      assert.equal((await current()).version,resumed.version);
      await databaseRevisionConversation(id,staff,chat('已经在画了。'));
      await jobs.renew(jobId,resumed.lease);
      const answer = { ...chat('保留右下角的红字'), attachments:[{name:'字色.png',size:41,url:'https://example.test/ink.png'}] };
      await databaseRevisionConversation(id,buyer,answer);
      await databaseRevisionConversation(id,buyer,answer);
      assert.equal((await current()).status,'queued');
      await assert.rejects(jobs.renew(jobId,resumed.lease), {status:409});
      const updated = await claim();
      assert.match(updated.revisionNote,/右下角的字要用什么颜色/);
      assert.equal(updated.revisionNote.match(/保留右下角的红字/g)?.length,1);
      assert.doesNotMatch(updated.revisionNote,/已经在画|还要多久|开始画|接手了吗/);
      assert.deepEqual(updated.revisionAttachments,answer.attachments);
      await databaseRevisionConversation(id,staff,chat('好的，已记下。'));
      await databaseRevisionConversation(id,buyer,chat('我先去忙了'));
      await jobs.renew(jobId,updated.lease);
      assert.equal((await read(id)).deliveredAt,null);
    });

    await t.test('an unanswered question pauses approval but keeps the submitted draft intact',async ctx=>{
      const id='hold';
      const {first,jobId,art,flat,claim,current} = await start(ctx,id);
      const files=art();
      const review=await flat(first,files);
      await databaseRevisionConversation(id,staff,ask(review.version));
      await databaseRevisionConversation(id,buyer,chat('改好了吗？审核通过了吗？'));
      const afterQuery=await current();
      assert.equal(afterQuery.status,'review');
      assert.equal(afterQuery.version,review.version);
      assert.equal(afterQuery.effectKey,files.effectKey);
      const decide=()=>jobs.decide(jobId,review.version,'plate',undefined,undefined,'staff');
      await assert.rejects(decide(),{status:409,message:/买家回复/});
      await pool.query('UPDATE dispatch_automation_jobs SET reply_until=UTC_TIMESTAMP(3)-INTERVAL 1 SECOND WHERE id=?',[jobId]);
      assert.equal(await jobs.claim(1,true),null);
      await decide();
      assert.equal((await claim()).flatReferenceKey,files.effectKey);
    });

    await t.test('pending orders keep one buyer message per request and serialize competing changes', async () => {
      const id = 'pending';
      await seed(id);
      const request = edit({ note: '右下角补字' });
      await Promise.all([update(id, request), update(id, request)]);
      const saved = await read(id);
      assert.equal(saved.status, 'pending_assignment');
      assert.equal(saved.note, '保留签名\n买家补充：右下角补字');
      assert.match(saved.requirementsRevision, /^[a-f0-9]{64}$/);
      assert.deepEqual(await messages(id), [{ sender_id: 'buyer', sender_role: 'buyer', message_text: '买家补充：右下角补字',
        before_delivery: 1, client_id: 'requirements:' + request.requestId, ticket_no: null }]);
      await assert.rejects(update(id, { ...request, note: '改字', revision: saved.requirementsRevision }), { status: 409 });
      const results = await Promise.allSettled(['保留左上角', '保留右下角'].map(note => update(id, edit({ note }, saved.requirementsRevision))));
      assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
      assert.equal(results.find(r => r.status === 'rejected')?.reason.status, 409);
      await assert.rejects(update(id, request), { status: 409 });
      assert.equal((await messages(id)).length, 2);
      assert.equal((await jobs.list()).some(job=>job.orderId===id),false);
    });

    await t.test('ownership, PSD validation and finish conflicts are checked before mutating an order', async () => {
      const id = 'validation';
      await seed(id);
      const originalOrder = await read(id);
      await assert.rejects(updateDispatchRequirements(id, 'artist', edit({ materialTemplate: template('artist') }), noTemplate), { status: 404 });
      for (const change of [{}, { hollow: true }, { hollow: true, note: '不要镂空' }, { note: '改字', price: 0 },
        { materialTemplate: template('artist') }, { materialTemplate: { ...template(), name: 'wrong.png' } }]) {
        await assert.rejects(update(id, edit(change)), { status: 400 });
      }
      const replacement = template();
      const request = edit({ materialTemplate: replacement });
      await assert.rejects(update(id, request, async () => { throw new DispatchAutomationError(422, '无效 PSD'); }), { status: 422 });
      assert.deepEqual(await read(id), originalOrder);
      assert.deepEqual(await messages(id), []);
      // A competing buyer edit may commit while storage checks the PSD outside the lock.
      await assert.rejects(update(id, request, async key => {
        assert.equal(key, replacement.key);
        await update(id, edit({ note: '加上小字' }));
      }), { status: 409 });
      assert.deepEqual((await read(id)).materialTemplate, originalOrder.materialTemplate);
      assert.equal((await messages(id)).length, 1);
    });

    await t.test('replacing a format twice keeps the current PSD name across later notes without changing physical materials', async () => {
      for (const material of ['通用', '全屏图', '透明 PC 硬壳', '自定义']) {
        const id = 'replace-' + material;
        await seed(id);
        const originalName = material === '自定义' ? '磨砂壳' : null;
        await pool.execute('UPDATE dispatch_orders SET material=?, custom_material=?, material_template=? WHERE id=?',
          [material, originalName, JSON.stringify({ id: standardMaterialTemplate(material)!.id }), id]);
        const first = template();
        await update(id, edit({materialTemplate:first}), async () => {});
        const initial = await read(id);
        const formatted = material === '通用' || material === '全屏图';
        assert.equal(initial.material, formatted ? '自定义' : material);
        assert.equal(initial.customMaterial, formatted ? first.name : originalName);
        const latest = { ...template(), name:'新版' + '分区'.repeat(35) + '.psd' };
        await update(id, edit({materialTemplate:latest},initial.requirementsRevision), async () => {});
        await update(id, edit({note:'保留星星'}, (await read(id)).requirementsRevision));
        const saved = await read(id);
        assert.equal(saved.material, formatted ? '自定义' : material);
        assert.equal(saved.customMaterial, formatted ? latest.name.slice(0,60) : originalName);
        assert.deepEqual(saved.materialTemplate,latest);
        assert.match(saved.note!, /保留星星/);
      }
    });

    await t.test('manual delivery requires the latest brief and freezes requirements after delivery', async () => {
      const id = 'manual';
      await seed(id);
      await orders.claim(id, 'artist', '手动画师');
      const replacement = template();
      const request = edit({ materialTemplate: replacement });
      await update(id, request, async key => assert.equal(key, replacement.key));
      await update(id, request);
      const saved = await read(id);
      assert.deepEqual(saved.materialTemplate, replacement);
      await assert.rejects(update(id, edit({ materialTemplate: replacement }, saved.requirementsRevision), async () => {}), { status: 400 });
      const deliver = (requirementsRevision?: string) => orders.deliver(id, 'artist', '手动画师', {
        sourceFileKey: 'art.psd', comparisonImageUrl: 'art.png', requirementsRevision });
      await assert.rejects(deliver(), /更新要求/);
      await assert.rejects(deliver('0'), /更新要求/);
      assert.deepEqual(await orders.deliverySources(id), []);
      assert.equal((await deliver(saved.requirementsRevision))?.status, 'delivered');
      await assert.rejects(update(id, edit({ note: '再改一下' }, saved.requirementsRevision)), { status: 409 });
      await assert.rejects(update(id, edit({ materialTemplate: template() }, saved.requirementsRevision)), { status: 409 });
      assert.equal((await messages(id)).length, 1);
      assert.deepEqual(await orders.deliverySources(id), [{ version: 0, sourceFileKey: 'art.psd' }]);
    });

    await t.test('manual delivery also respects explicit corrections in buyer chat', async () => {
      const id = 'manual-chat';
      await seed(id);
      await orders.claim(id, 'artist', '手动画师');
      await changeDispatchReviewer(id, staff.id, {action:'claim'});
      await databaseRevisionConversation(id,staff,chat('请确认工艺'));
      await databaseRevisionConversation(id,buyer,chat('请问还要多久？'));
      assert.equal((await read(id)).requirementsRevision,'0');
      await databaseRevisionConversation(id,buyer,chat('实底'));
      const saved = await read(id);
      assert.equal(saved.hollow,false);
      assert.notEqual(saved.requirementsRevision,'0');
      assert.equal(saved.note,'保留签名');
      await assert.rejects(orders.deliver(id, 'artist', '手动画师', {
        sourceFileKey: 'art.psd', comparisonImageUrl: 'art.png', requirementsRevision:'0' }), /更新要求/);
    });

    await t.test('an image-only order cannot acquire a PSD through a buyer edit', async ctx => {
      const id = 'image-only';
      const { first, claim, art, flat, approve } = await start(ctx, id, true);
      await assert.rejects(update(id, edit({ materialTemplate: template() })), { status: 400 });
      await update(id, edit({ note: '小字保留' }));
      await assert.rejects(flat(first, art()), { status: 409 });
      const next = await claim();
      assert.deepEqual(next.order.materialTemplate, { imageOnly: true });
      assert.match(next.revisionNote, /小字保留/);
      const review = await flat(next, art());
      await approve(review.version);
      assert.deepEqual(await orders.deliverySources(id), [{ version: 0, sourceFileKey: null }]);
    });

    await t.test('a template and finish change while plating invalidates the lease and restarts flat review', async ctx => {
      const id = 'plating';
      const { first, jobId, current, claim, art, flat, plate, submit, approve } = await start(ctx, id);
      const old = art();
      const approved = await plate(first, old);
      const replacement = template();
      const request = edit({ hollow: false, materialTemplate: replacement, note: '不要镂空' });
      await update(id, request, async key => assert.equal(key, replacement.key));
      await update(id, request);
      const queued = await current();
      assert.equal(queued.status, 'queued');
      assert.equal(queued.version, approved.version + 1);
      assert.equal(queued.workerStage, null);
      await assert.rejects(jobs.renew(jobId, approved.lease), { status: 409 });
      await assert.rejects(submit(approved, old), { status: 409 });
      const next = await claim();
      assert.equal(next.flatStage, 'preview');
      assert.equal(next.flatReferenceKey, null);
      assert.equal(next.previousEffectKey, old.effectKey);
      assert.equal(next.previousPsdKey, null);
      assert.equal(next.templateChanged, true);
      assert.deepEqual(next.order.materialTemplate, replacement);
      assert.equal(next.order.hollow, false);
      assert.equal(next.order.hollowDetails, null);
      assert.deepEqual(next.order.hollowAttachments, []);
      assert.match(next.revisionNote, /不要镂空/);
      const revised = art();
      await assert.rejects(flat(next, revised, true), { status: 409, message: /实底/ });
      const fresh = await plate(next, revised);
      assert.equal(fresh.templateChanged, false);
      await submit(fresh, revised);
      await approve((await current()).version);
      assert.equal((await read(id)).sourceFileKey, revised.psdKey);
      assert.equal((await jobs.reviewHistory([jobId])).get(jobId)?.filter(event => event.kind === 'buyer').length, 1);
    });

    await t.test('new buyer instructions preserve the old proof for comparison but prevent selecting it', async ctx => {
      const id = 'old-proof';
      const { first, current, jobId, art, plate, submit, claim, approve } = await start(ctx, id);
      const old = art();
      await submit(await plate(first, old), old);
      const prior = await current();
      await update(id, edit({ materialTemplate: template() }), async () => {});
      await assert.rejects(approve(prior.version), { status: 409 });
      const latest = await claim();
      assert.equal(latest.previousEffectKey, old.effectKey);
      assert.equal(latest.previousPsdKey, null);
      const revised = art();
      await submit(await plate(latest, revised), revised);
      const review = await current();
      await assert.rejects(approve(review.version, prior.version), { status: 409, message: /旧稿/ });
      assert.ok((await jobs.draftHistory([jobId])).some(({ draft }) => draft.psdKey === old.psdKey));
      assert.deepEqual(await orders.deliverySources(id), []);
      await approve(review.version);
      assert.equal((await read(id)).sourceFileKey, revised.psdKey);
    });

    await t.test('a buyer change and a simultaneous reviewer approval cannot both commit', async ctx => {
      const id = 'race';
      const { first, current, art, plate, submit, approve } = await start(ctx, id);
      const files = art();
      await submit(await plate(first, files), files);
      const review = await current();
      const results = await Promise.allSettled([update(id, edit({ note: '补齐左上角' })), approve(review.version)]);
      assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
      assert.equal(results.find(r => r.status === 'rejected')?.reason.status, 409);
      const edited = results[0].status === 'fulfilled';
      const saved = await read(id);
      assert.equal(saved.status, edited ? 'in_progress' : 'delivered');
      assert.equal(saved.requirementsRevision !== '0', edited);
      assert.equal((await current()).status, edited ? 'queued' : 'approved');
      assert.equal((await messages(id)).length, edited ? 1 : 0);
      assert.deepEqual(await orders.deliverySources(id), edited ? [] : [{ version: 0, sourceFileKey: files.psdKey }]);
    });

    await t.test('a generic reminder applies only after the same artist’s revised draft is actually adopted', async ctx=>{
      const {first,jobId,claim,art,flat,approve}=await start(ctx,'learn-return',true);
      const proof=await flat(first,art());
      await jobs.decide(jobId,proof.version,'revise','左上角文字有错字，请修正',undefined,'staff',[],proof.version,'auto');
      const revised=await claim();
      assert.deepEqual(revised.artistChecks,[]);
      const second=await flat(revised,art());
      await jobs.decide(jobId,second.version,'revise','边缘有白边',undefined,'staff');
      const third=await flat(await claim(),art());
      await approve(third.version);
      const next=await start(ctx,'learn-next',true);
      assert.deepEqual(next.first.artistChecks,['逐字对照原照，核对文字内容、方向和相对位置。']);
      assert.doesNotMatch(next.first.revisionNote,/左上角|白边/);
    });

    await t.test('editing a failed job does not retry it or discard its original failure', async ctx => {
      const id = 'failed';
      const { first, jobId, current, claim } = await start(ctx, id);
      await jobs.fail(jobId, first.lease, '空间不足');
      const failed = await current();
      await update(id, edit({ materialTemplate: template(), note: '请按模板拆分文字' }), async () => {});
      const revised = await current();
      assert.equal(revised.status, 'failed');
      assert.equal(revised.error, failed.error);
      assert.equal(revised.updatedAt, failed.updatedAt);
      assert.equal(await jobs.claim(1, true), null);
      const retry = (version: number) => jobs.decide(jobId, version, 'retry', undefined, undefined, 'staff');
      await assert.rejects(retry(failed.version), { status: 409 });
      await retry(revised.version);
      const fresh = await claim();
      assert.equal(fresh.templateChanged, true);
      assert.match(fresh.revisionNote, /拆分文字/);
      const [archive] = await pool.query<mysql.RowDataPacket[]>('SELECT reason,action FROM dispatch_artwork_failures WHERE job_id=?', [jobId]);
      assert.deepEqual(archive, [{ reason: '空间不足', action: 'retry' }]);
    });
  } finally {
    if (process.env.MYSQL_URL !== original.MYSQL_URL) await (await getMysqlPool()).end();
    process.env = original;
    await root.query('DROP DATABASE IF EXISTS ' + database);
    await root.end();
  }
});
