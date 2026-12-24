import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { type TestContext } from 'node:test';
import mysql from 'mysql2/promise';
import { completionRevisionText } from '@/lib/dispatchRevisionFinish';
import { getMysqlPool } from './client';
import { readAfterSaleWork, requestAfterSaleWork } from './dispatchAfterSaleWork';
import { dispatchAutomation as jobs } from './dispatchAutomation';
import { releaseArtistOrder } from './dispatchArtistRelease';
import { dispatchOrderManager as orders } from './dispatchOrderManager';
import { changeDispatchReviewer } from './dispatchReviewer';
import { databaseRevisionConversation } from './dispatchRevisionManager';
import { initializeDatabase } from './init-db';

const socketPath = process.env.DISPATCH_TEST_MYSQL_SOCKET;
const opaque = '加一层底色图。不要镂空的';
const transparent = '整单恢复镂空，平面稿、效果图和 PSD 都要镂空。';
const details = '底色露壳，白色花瓣和细字保留';
const attachments = [{ name: '镂空说明.png', url: 'https://example.test/hollow.png', size: 20 }];
const reviewer = { id: 'staff', username: '审稿', isAdmin: false, isReviewer: true, isDesigner: false };
const buyer = { id: 'buyer', username: '买家', isAdmin: false, isDesigner: false };
type Claim = NonNullable<Awaited<ReturnType<typeof jobs.claim>>>;

test('reviewer-controlled hollow instructions follow the production version, not the source order',
  { skip: !socketPath }, async t => {
    assert.ok(socketPath && socketPath.startsWith('/'));
    const root = await mysql.createConnection({ socketPath, user: 'root' });
    const database = 'dispatch_hollow_' + randomUUID().replaceAll('-', '');
    const original = { ...process.env };
    try {
      await root.query('CREATE DATABASE ' + database + ' CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci');
      process.env.MYSQL_URL = 'mysql://root@localhost/' + database + '?socketPath=' + encodeURIComponent(socketPath);
      process.env.DISPATCH_AUTOMATION_DESIGNER_IDS = 'artist';
      const pool = await getMysqlPool();
      await initializeDatabase();
      await pool.query(`INSERT INTO users(id,username,password,is_designer,is_reviewer) VALUES
        ('artist','画师','x',1,0),('buyer','买家','x',0,0),('staff','审稿','x',0,1)`);

      async function start(ctx: TestContext, orderId: string, hollow = true) {
        await pool.query(`INSERT INTO dispatch_orders(id,order_number,user_id,title,source_image_url,material,
          hollow,hollow_details,hollow_attachments,delivery_hours,status,created_at)
          VALUES (?,?,'buyer','工艺退修','src','磁吸翻盖皮套',?,?,?,24,'pending_assignment',NOW()-INTERVAL 4 MINUTE)`,
        [orderId, 'DP' + orderId, hollow, hollow ? details : null, JSON.stringify(hollow ? attachments : [])]);
        // Failed subtests must not leave claimable work for the next case on the same test database.
        ctx.after(async () => {
          await pool.query("UPDATE dispatch_automation_jobs SET status='closed' WHERE order_id=?", [orderId]);
        });
        await changeDispatchReviewer(orderId, 'staff', { action: 'claim' });
        const claim = async () => {
          const work = await jobs.claim(1, true);
          assert.equal(work?.order.id, orderId);
          assert.ok(work);
          return work;
        };
        const first = await claim();
        const { jobId } = first;
        const key = (kind: string) => `dispatch-review/${jobId}/${kind}-${randomUUID()}.${kind === 'psd' ? 'psd' : 'png'}`;
        const art = () => ({ effectKey: key('effect'), comparisonKey: key('comparison'), psdKey: key('psd') });
        const current = async () => (await jobs.get(jobId))!;
        const decide = async (action: 'revise' | 'supplement' | 'plate' | 'approve', note?: string) =>
          jobs.decide(jobId, (await current()).version, action, note, undefined, reviewer.id);
        const flat = (work: Claim, files: ReturnType<typeof art>, checks?: Record<string, unknown>) =>
          jobs.submitFlat(jobId, work.lease, work.version, files.effectKey, files.comparisonKey, checks);
        const psd = (work: Claim, files: ReturnType<typeof art>, checks?: Record<string, unknown>) =>
          jobs.submit(jobId, work.lease, { ...files, checks }, work.version);
        const afterSale = async (note: string) => {
          await databaseRevisionConversation(orderId, buyer, { description: '请再改一下', attachments: [] });
          await requestAfterSaleWork(orderId, reviewer, 0, note,
            { clientId: randomUUID(), fingerprint: randomUUID() }, async () => []);
        };
        return { jobId, first, current, claim, decide, art, flat, psd, afterSale };
      }

      await t.test('a reviewer can combine a whole-print correction with the occlusion shortcut on successive revisions', async ctx => {
        const {first, current, claim, decide, art, flat} = await start(ctx,'occlusion');
        await flat(first,art(),{hollow:true});
        const solid=`整单不要镂空。\n${completionRevisionText}`;
        await assert.rejects(decide('revise',`${solid}\n整单恢复镂空。`),/工艺冲突/);
        assert.equal((await current()).status,'review');
        await decide('revise',solid);
        const next=await claim();
        assert.ok(next.revisionNote.includes(solid));
        assert.equal(next.order.revisionHollow,false);
        assert.equal(next.order.hollow,false);
        assert.deepEqual(next.order.hollowAttachments,[]);
        await assert.rejects(flat(next,art(),{hollow:true}),{status:409,message:/实底/});
        await flat(next,art(),{hollow:false});
        const restore=`${completionRevisionText}\n这单恢复镂空。`;
        await decide('revise',restore);
        const restored=await claim();
        assert.ok(restored.revisionNote.includes(restore));
        assert.equal(restored.order.revisionHollow,true);
        assert.equal(restored.order.hollow,true);
        assert.deepEqual(restored.order.hollowAttachments,attachments);
        await assert.rejects(flat(restored,art(),{hollow:false}),{status:409,message:/镂空/});
        await flat(restored,art(),{hollow:true});
        const backing=`把原图的绿色底铺满整张，别再留透明区域。\n${completionRevisionText}`;
        await decide('revise',backing);
        const filled=await claim();
        assert.ok(filled.revisionNote.includes(backing));
        assert.equal(filled.order.hollow,false);
        assert.deepEqual(filled.order.hollowAttachments,[]);
      });

      await t.test('neither flat nor PSD workers can invent a revision override', async ctx => {
        const { first, current, claim, decide, art, flat, psd } = await start(ctx, 'forged');
        const files = art();
        const forged = { hollow: true, revisionHollow: false };
        await flat(first, files, forged);
        assert.equal((await current()).checks?.revisionHollow, undefined);
        await decide('plate');
        const approved = await claim();
        assert.equal(approved.order.hollow, true);
        await psd(approved, files, forged);
        const checks = (await current()).checks;
        assert.equal(checks?.revisionHollow, undefined);
        assert.equal((checks?.psdChecks as Record<string, unknown>)?.revisionHollow, undefined);
      });

      await t.test('a full opaque revision survives ordinary notes, flat review, PSD and a later unrelated ticket', async ctx => {
        const { first, jobId, current, claim, decide, art, flat, psd, afterSale } = await start(ctx, 'revise');
        await flat(first, art(), { hollow: true });
        const [old] = await jobs.draftHistory([jobId]);
        await decide('revise', opaque);
        const queued = await current();
        assert.equal(queued.checks?.revisionHollow, false);
        assert.equal(queued.hollow, false);
        assert.equal(queued.originalHollow, true);
        await decide('supplement', '左上角的字请再对照实拍。');
        const revised = await claim();
        assert.equal(revised.order.hollow, false);
        assert.equal(revised.order.hollowDetails, null);
        assert.deepEqual(revised.order.hollowAttachments, []);
        const files = art();
        await assert.rejects(flat(revised, files), { status: 409, message: /实底/ });
        await assert.rejects(flat(revised, files, { hollow: true }), { status: 409, message: /实底/ });
        const correct = { hollow: false, revisionHollow: true };
        await flat(revised, files, correct);
        assert.equal((await current()).checks?.revisionHollow, false);
        await decide('plate');
        const approved = await claim();
        assert.equal(approved.flatStage, 'approved');
        assert.equal(approved.order.hollow, false);
        await assert.rejects(psd(approved, files), { status: 409, message: /实底/ });
        await assert.rejects(psd(approved, files, { hollow: true }), { status: 409, message: /实底/ });
        await psd(approved, files, correct);
        assert.equal((await current()).checks?.revisionHollow, false);
        const drafts = await jobs.draftHistory([jobId]);
        assert.deepEqual(drafts[0].draft, old.draft);
        assert.deepEqual(drafts.slice(1).map(({ draft }) => draft.checks?.revisionHollow), [false, false]);
        await decide('approve');
        assert.equal((await readAfterSaleWork('revise', reviewer)).hollow, false);
        await afterSale('请修一下右下角的文字。');
        assert.equal((await claim()).order.hollow, false);
        const source = (await orders.getById('revise'))!;
        assert.equal(source.hollow, true);
        assert.equal(source.hollowDetails, details);
        assert.deepEqual(source.hollowAttachments, attachments);
        const summary = (await orders.deliverySummaries([source])).get('revise');
        assert.equal(summary?.deliveryVersions[0].hollow, false);
      });

      await t.test('releasing an order preserves the latest finish and does not expose it to a legacy worker', async ctx => {
        const id = 'released';
        const { first, claim, decide, art, flat } = await start(ctx, id);
        await flat(first, art(), {hollow:true});
        await decide('revise', opaque);
        await releaseArtistOrder(id, {id:'artist', username:'画师', isDesigner:true, isAdmin:false}, '改派', randomUUID());
        assert.equal(await jobs.claim(1,false), null);
        const next = await claim();
        assert.equal(next.order.revisionHollow,false);
        assert.equal(next.order.hollow,false);
        assert.equal(next.order.hollowDetails,null);
        assert.deepEqual(next.order.hollowAttachments,[]);
        assert.equal(next.flatStage,'preview');
        await assert.rejects(flat(next, art(), {hollow:true}), {status:409, message:/实底/});
      });

      await t.test('only a process change invalidates the active lease, including during plating', async ctx => {
        const { first, jobId, current, claim, decide, art, flat, psd } = await start(ctx, 'processing');
        await assert.rejects(decide('supplement', `整单不要镂空\n${transparent}`), /工艺/);
        assert.equal((await jobs.workerBrief(jobId, first.lease)).version, first.version);
        assert.equal((await jobs.reviewHistory([jobId])).get(jobId)?.length ?? 0, 0);
        const note = await decide('supplement', '保留原来的文字，左侧小花不要镂空。');
        assert.equal(note.status, 'processing');
        assert.equal((await jobs.workerBrief(jobId, first.lease)).version, note.version);
        assert.equal((await current()).checks?.revisionHollow, undefined);
        assert.equal((await decide('supplement', opaque)).status, 'queued');
        await assert.rejects(jobs.renew(jobId, first.lease));
        await assert.rejects(jobs.workerBrief(jobId, first.lease));
        await assert.rejects(flat(first, art(), { hollow: true }));
        assert.deepEqual(await jobs.draftHistory([jobId]), []);
        const revised = await claim();
        assert.equal(revised.order.hollow, false);
        const files = art();
        await flat(revised, files, { hollow: false });
        await decide('plate');
        const plate = await claim();
        assert.equal(plate.flatStage, 'approved');
        assert.equal((await decide('supplement', transparent)).status, 'queued');
        await assert.rejects(psd(plate, files, { hollow: false }));
        await assert.rejects(jobs.renew(jobId, plate.lease));
        assert.deepEqual((await jobs.draftHistory([jobId])).map(({ draft }) => draft.psdKey), [null]);
        const restored = await claim();
        assert.equal(restored.flatStage, 'preview');
        assert.equal(restored.flatReferenceKey, null);
        assert.equal(restored.order.hollow, true);
        assert.equal(restored.order.hollowDetails, details);
        assert.deepEqual(restored.order.hollowAttachments, attachments);
        assert.equal((await current()).checks?.revisionHollow, true);
      });

      await t.test('after-sale restoration does not rewrite the original order or delivered artwork', async ctx => {
        const { first, jobId, current, claim, decide, art, flat, psd, afterSale } = await start(ctx, 'ticket', false);
        const v1 = art();
        await flat(first, v1, { hollow: false });
        await decide('plate');
        await psd(await claim(), v1, { hollow: false });
        await decide('approve');
        const oldDrafts = await jobs.draftHistory([jobId]);
        await afterSale(transparent);
        assert.equal((await current()).checks?.revisionHollow, true);
        assert.equal((await readAfterSaleWork('ticket', reviewer)).hollow, true);
        const revised = await claim();
        assert.equal(revised.order.hollow, true);
        assert.deepEqual(revised.order.hollowAttachments, []);
        assert.equal(revised.previousPsdKey, v1.psdKey);
        const v2 = art();
        await assert.rejects(flat(revised, v2, { hollow: false }), { status: 409, message: /镂空/ });
        await flat(revised, v2, { hollow: true });
        await decide('plate');
        await psd(await claim(), v2, { hollow: true });
        await decide('approve');
        const source = (await orders.getById('ticket'))!;
        assert.equal(source.hollow, false);
        const summary = (await orders.deliverySummaries([source])).get('ticket');
        assert.deepEqual(summary?.deliveryVersions.map(v => [v.version, v.hollow]), [[0, false], [1, true]]);
        assert.deepEqual((await jobs.draftHistory([jobId])).slice(0, 2), oldDrafts);
        assert.deepEqual((await jobs.archivedDeliveries([jobId])).map(row => [row.deliveryVersion, row.effectKey, row.psdKey]),
          [[1, v2.effectKey, v2.psdKey], [0, v1.effectKey, v1.psdKey]]);
      });
    } finally {
      if (process.env.MYSQL_URL !== original.MYSQL_URL) await (await getMysqlPool()).end();
      process.env = original;
      await root.query('DROP DATABASE IF EXISTS ' + database);
      await root.end();
    }
  });
