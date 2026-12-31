import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import test from 'node:test';
import mysql from 'mysql2/promise';
import { NextRequest } from 'next/server';
import { generateRequestDetails, generateVAPIDKeys } from 'web-push';
import { pushConfig, pushDeviceCookie, subscriptionSchema, type PushPayload } from '@/lib/dispatchPush';
import { createAuthCookieValue } from '@/lib/serverAuth';
import { getMysqlPool } from '@/storage/database/client';
import { dispatchPushTick } from '@/storage/database/dispatchPushWorker';
import { initializeDatabase } from '@/storage/database/init-db';
import { POST as logout } from '../../auth/logout/route';
import { POST as register } from '../../auth/register/route';
import { POST as chat } from '../../support/chat/route';
import { verifyCodeStore } from '@/utils/verifyCodeStore';
import { GET, PATCH, POST } from './route';
import { allowsPush, topicEnabled } from '@/lib/dispatchPushPreferences';
import { listBuyerReplies } from '@/storage/database/dispatchPushEvents';
import { GET as inbox } from '../route';

const origin = 'https://preview.example.org';
const socketPath = process.env.DISPATCH_TEST_MYSQL_SOCKET;
const subscription = {
  endpoint: 'https://web.push.apple.com/example',
  keys: { p256dh: generateVAPIDKeys().publicKey, auth: randomBytes(16).toString('base64url') },
};

test('defaults and quiet hours respect local time, delivery time, critical exceptions and disabled categories', () => {
  assert.equal(topicEnabled({},'assignment'),false);
  const quiet = { enabled:true, start:'23:00', end:'08:00', zone:'Asia/Shanghai', allowCritical:true };
  const night = Date.parse('2026-12-31T15:00:00Z');
  const morning = Date.parse('2027-01-01T00:00:00Z');
  const event = { topic:'urgent' as const, at:night };
  assert.equal(allowsPush({quiet}, event, night),false);
  assert.equal(allowsPush({quiet}, event, morning),false);
  assert.equal(allowsPush({quiet}, {...event,at:morning}, morning),true);
  assert.equal(allowsPush({quiet}, {...event,critical:true}, night),true);
  assert.equal(allowsPush({quiet,topics:{urgent:false}}, {...event,critical:true}, night),false);
  assert.equal(allowsPush({quiet:{...quiet,start:'08:00',end:'12:00'}}, {...event,at:morning}, morning),false);
});

test('only supported HTTPS push destinations and properly formed device keys are accepted', () => {
  assert.ok(subscriptionSchema.safeParse(subscription).success);
  for (const endpoint of ['http://web.push.apple.com/test', 'https://example.org/', 'https://web.push.apple.com:444/test']) {
    assert.ok(!subscriptionSchema.safeParse({ ...subscription, endpoint }).success);
  }
  assert.ok(!subscriptionSchema.safeParse({ ...subscription, keys: { ...subscription.keys, p256dh: 'a'.repeat(87) } }).success);
  const options = { vapidDetails: { ...generateVAPIDKeys(), subject: origin } };
  const request = generateRequestDetails(subscription, '推送测试', options);
  assert.equal(request.headers['Content-Encoding'], 'aes128gcm');
  assert.ok(!request.body?.includes('推送测试'));
});

test('staff push lifecycle and delivery with an isolated database and a recording transport', { skip: !socketPath }, async t => {
  assert.ok(socketPath && socketPath.startsWith('/'));
  const root = await mysql.createConnection({ socketPath, user: 'root' });
  const name = 'dispatch_push_' + randomUUID().replaceAll('-', '');
  const env = { ...process.env };
  const keys = generateVAPIDKeys();
  const sent: PushPayload[] = [];
  let device: string | undefined;
  function patch(user: string, change: object) {
    return PATCH(new NextRequest(origin+'/api/notifications/push', { method:'PATCH', headers:req(undefined,user).headers,
      body:JSON.stringify({accountId:user, ...change}) }));
  }
  function req(action?: string, user = 'admin', from = origin) {
    const request = new NextRequest(origin + '/api/notifications/push', {
      headers: { origin: from, host: 'preview.example.org', 'content-type': 'application/json' },
      method: action ? 'POST' : 'GET', body: action ? JSON.stringify({ accountId: user, action, subscription }) : undefined,
    });
    if (user) request.cookies.set('user', createAuthCookieValue({ id: user }));
    if (device) request.cookies.set(pushDeviceCookie, device);
    return request;
  }
  try {
    await root.query('CREATE DATABASE ' + name);
    process.env.MYSQL_URL = `mysql://root@localhost/${name}?socketPath=${encodeURIComponent(socketPath)}`;
    await initializeDatabase();
    const db = await getMysqlPool();
    await db.query(`INSERT INTO users(id,username,password,is_admin,is_reviewer) VALUES
      ('admin','管理员甲','x',1,0),('other','管理员乙','x',1,0),('reviewer','审核员','x',0,1),('buyer','买家','x',0,0)`);
    delete process.env.DISPATCH_PUSH_ORIGIN;
    assert.equal((await (await GET(req())).json()).enabled, false);
    Object.assign(process.env, { DISPATCH_PUSH_ORIGIN: origin, DISPATCH_PUSH_SUBJECT: origin, DISPATCH_PUSH_ADMIN_ID:'admin',
      DISPATCH_PUSH_PUBLIC_KEY: keys.publicKey, DISPATCH_PUSH_PRIVATE_KEY: keys.privateKey });
    const config = pushConfig();
    assert.ok(config);
    const tick = (code = 201) => dispatchPushTick(config, async (_, sub, payload) => {
      assert.deepEqual(sub, subscription); sent.push(payload); return code;
    });
    const due = () => db.query('UPDATE dispatch_push_devices SET retry_ms=0');
    await t.test('only the designated admin can enable ordinary assignments, preferences are scoped to the account', async t => {
      const change = {topic:'assignment', enabled:true};
      assert.equal((await patch('buyer',change)).status,403);
      assert.equal((await patch('admin',{...change, accountId:'buyer'})).status,409);
      assert.equal((await patch('admin',{...change, topic:'unknown'})).status,403);
      const quiet = {enabled:false, start:'23:00',end:'08:00',zone:'Asia/Shanghai',allowCritical:true};
      assert.equal((await patch('admin',{quiet:{...quiet,zone:'bad'}})).status,400);
      assert.equal((await patch('admin',{quiet:{...quiet,end:'23:00'}})).status,400);
      assert.equal((await patch('admin',{quiet})).status,200);
      // Orders use second precision, so enable this category before the fixture second.
      const start = Date.now();
      const clock = t.mock.method(Date,'now',()=>start-2000);
      const result = await patch('admin',change);
      clock.mock.restore();
      assert.equal(result.status,200);
      for (const user of ['buyer','admin']) {
        const request = req(undefined,user);
        request.nextUrl.searchParams.set('preferences','1');
        const saved = (await (await GET(request)).json()).preferences;
        if (user==='buyer') assert.deepEqual(saved,{});
        else { assert.deepEqual(saved.quiet,quiet); assert.equal(saved.topics.assignment,true); }
      }
    });
    await t.test('server role, origin and device ownership are enforced', async () => {
      assert.equal((await GET(req(undefined, ''))).status, 401);
      for (const id of ['buyer','reviewer','other']) {
        assert.equal((await (await GET(req(undefined,id))).json()).audience, 'buyer');
      }
      assert.deepEqual(await (await GET(req())).json(), { success: true, enabled: true, accountId: 'admin', publicKey: keys.publicKey, audience:'admin' });
      assert.equal((await POST(req('subscribe', 'admin', 'https://other.example.org'))).status, 403);
      const mismatched = req('subscribe');
      mismatched.cookies.set('user', createAuthCookieValue({id:'buyer'}));
      assert.equal((await POST(mismatched)).status, 409);
      const response = await POST(req('subscribe'));
      assert.equal(response.status, 200);
      device = response.cookies.get(pushDeviceCookie)?.value;
      assert.ok(device);
      assert.equal((await POST(req('subscribe', 'other'))).status, 409);
      assert.equal((await POST(req('unsubscribe', 'other'))).status, 409);
      assert.equal((await (await POST(req('status'))).json()).subscribed, true);
    });
    await t.test('test notices are delayed and scoped, and simultaneous ticks send only once', async () => {
      assert.equal((await POST(req('test'))).status, 202);
      assert.equal((await POST(req('test'))).status, 429);
      await tick(); assert.equal(sent.length, 0);
      await db.query('UPDATE dispatch_push_devices SET test_ms=?', [Date.now()-1]);
      await Promise.all([tick(), tick()]);
      assert.deepEqual(sent.map(p => p.tag), ['dispatch-test']);
    });
    await t.test('no historical backlog, one private notice per new event, no resend after acceptance', async () => {
      // dispatch_orders.created_at uses the server's TIMESTAMP clock, with second precision.
      await db.query('UPDATE dispatch_push_devices SET since_ms=since_ms-2000');
      await db.query(`INSERT INTO dispatch_orders(id,order_number,user_id,title,source_image_url,material,delivery_hours,status,created_at)
        VALUES ('old','DP1','buyer','旧单','test','测试',24,'pending_assignment','2025-01-01'),
          ('fresh','DP2','buyer','请勿显示','test','测试',3,'pending_assignment',DEFAULT)`);
      await due(); await Promise.all([tick(),tick()]); await due(); await tick();
      assert.equal(sent.length, 2);
      assert.equal(sent[1].title, '【特急】收到新订单，3 小时内交付');
      assert.equal(sent[1].href, '/dispatch?view=hall&order=fresh');
      assert.ok(!JSON.stringify(sent).includes('请勿显示'));
    });
    await t.test('temporary rejection backs off, expired subscriptions are removed', async () => {
      await db.query("UPDATE dispatch_orders SET created_at=CURRENT_TIMESTAMP WHERE id='old'");
      await due(); await tick(503); await tick(); assert.equal(sent.length, 3);
      await due(); await tick(410);
      assert.equal((await (await POST(req('status'))).json()).subscribed, false);
    });
    await t.test('only the order arriving after subscription in the same SQL second is sent', async t => {
      const second = Math.floor(Date.now() / 1000);
      t.mock.method(Date, 'now', () => second * 1000 + 650);
      const insert = (id: string) => db.query(`INSERT INTO dispatch_orders(id,order_number,user_id,title,source_image_url,material,delivery_hours,status,created_at)
        VALUES (?,?,'buyer','测试','test','测试',24,'pending_assignment',FROM_UNIXTIME(?))`, [id, 'DP'+id, second]);
      await insert('earlier');
      const response = await POST(req('subscribe'));
      device = response.cookies.get(pushDeviceCookie)?.value;
      assert.ok(device);
      await insert('newer');
      const before = sent.length;
      await tick();
      assert.deepEqual(sent.slice(before).map(p => p.href), ['/dispatch?view=hall&order=newer']);
      await logout(req());
    });
    await t.test('registering a different user on a subscribed browser detaches the previous staff device', async t => {
      const response = await POST(req('subscribe'));
      device = response.cookies.get(pushDeviceCookie)?.value;
      assert.ok(device);
      t.mock.method(verifyCodeStore, 'check', async () => true);
      t.mock.method(verifyCodeStore, 'remove', async () => true);
      const r = new NextRequest(origin+'/api/auth/register', { method: 'POST', headers: req().headers,
        body: JSON.stringify({email:'new@example.test', username:'新买家', password:randomUUID(), verifyCode:'test'}) });
      assert.equal((await register(r)).status, 200);
      assert.equal((await (await POST(req('status'))).json()).subscribed, false);
    });
    await t.test('a failed detach still clears the login and tells this browser to stop the subscription', async t => {
      const response = await POST(req('subscribe'));
      device = response.cookies.get(pushDeviceCookie)?.value;
      assert.ok(device);
      const fail = t.mock.method(db, 'execute', async () => { throw new Error('offline'); });
      const result = await logout(req());
      fail.mock.restore();
      assert.equal(result.cookies.get('user')?.value, '');
      assert.equal(result.headers.get('X-Dispatch-Push-Detach'), 'unconfirmed');
      await logout(req());
    });
    await t.test('automatic claims, deadline transitions, isolation and every formal delivery per device', async t => {
      const subscribe = async (user:string, suffix:string) => {
        const request = new NextRequest(origin+'/api/notifications/push', {
          method:'POST',headers:req().headers,body:JSON.stringify({accountId:user,action:'subscribe',
            subscription:{...subscription,endpoint:subscription.endpoint+suffix}}),
        });
        request.cookies.set('user',createAuthCookieValue({id:user}));
        request.cookies.delete(pushDeviceCookie);
        const response = await POST(request);
        assert.equal(response.status,200);
        return response.cookies.get(pushDeviceCookie)!.value;
      };
      await db.query('DELETE FROM dispatch_orders');
      await subscribe('admin','staff');
      const phone = await subscribe('buyer','a');
      await subscribe('buyer','b');
      await subscribe('other','another-admin');
      await subscribe('reviewer','another-user');
      const records: Record<string,PushPayload[]> = {};
      const poll = async () => {
        await due();
        await dispatchPushTick(config,async (_,sub,payload)=>{
          const suffix = sub.endpoint.slice(subscription.endpoint.length);
          (records[suffix] ??= []).push(payload);
          return 201;
        });
      };
      const now = Math.floor(Date.now()/1000);
      await db.query('UPDATE dispatch_push_devices SET since_ms=?',[(now-3)*1000]);
      for (const [id,hours,age] of [['auto3',3,0],['auto9',9,0],['due',24,22],['late',9,9],['closed',3,3],['cancel',3,1]] as const) {
        await db.query(`INSERT INTO dispatch_orders(id,order_number,user_id,title,source_image_url,material,delivery_hours,status,created_at)
          VALUES (?,?,'buyer','private','test','test',?,?,FROM_UNIXTIME(?))`,
          [id,'DP'+id,hours,id==='closed'?'delivered':id==='cancel'?'cancelled':'in_progress',now-age*3600-1]);
      }
      await poll(); await poll();
      assert.deepEqual(Object.keys(records),['staff']);
      assert.deepEqual(records.staff.map(p=>p.title.slice(0,4)).sort(),['【加急】','【特急】','【紧急】','【超时】'].sort());
      await db.query("UPDATE dispatch_orders SET created_at=FROM_UNIXTIME(?) WHERE id='due'",[now-86401]);
      await poll(); await poll();
      assert.equal(records.staff.length,5);
      assert.equal(records.staff.at(-1)?.title,'【超时】订单尚未交付');
      assert.equal(new Set(records.staff.map(p=>p.tag)).size,5);
      await db.query(`INSERT INTO dispatch_delivery_versions(order_id,version,client_id,buyer_messages,delivered_at)
        VALUES ('auto3',0,'first',0,UTC_TIMESTAMP(3)),('closed',0,NULL,0,UTC_TIMESTAMP(3))`);
      await poll(); assert.deepEqual(Object.keys(records),['staff']);
      await db.query("UPDATE dispatch_orders SET status='delivered',delivered_at=CURRENT_TIMESTAMP WHERE id='auto3'");
      await poll(); await poll();
      await db.query("UPDATE dispatch_orders SET status='completed' WHERE id='auto3'");
      await db.query(`INSERT INTO dispatch_delivery_versions(order_id,version,client_id,buyer_messages,delivered_at)
        VALUES ('auto3',1,'second',1,UTC_TIMESTAMP(3)),('auto3',2,'third',2,UTC_TIMESTAMP(3))`);
      await poll(); await poll();
      assert.deepEqual(Object.keys(records).sort(),['a','b','staff']);
      assert.deepEqual(records.a,records.b);
      assert.deepEqual(records.a.map(p=>p.title.includes('修改稿')),[false,true,true]);
      assert.ok(records.a.every(p=>p.href==='/dispatch?view=mine&order=auto3'));
      assert.equal(new Set(records.a.map(p=>p.tag)).size,3);
      assert.doesNotMatch(JSON.stringify(records),/private|DPauto/);
      await t.test('customer replies respect read state and muting across both phones without replay', async () => {
        const start = Date.now()-30000;
        await db.query('UPDATE dispatch_push_devices SET since_ms=? WHERE user_id=?',[start,'buyer']);
        await db.query(`INSERT INTO dispatch_revision_messages(id,order_id,sender_id,sender_role,message_text,attachments,before_delivery,created_at)
          VALUES ('msg','auto9','admin','admin','private','[]',TRUE,UTC_TIMESTAMP(3)-INTERVAL 10 SECOND)`);
        const [message] = (await listBuyerReplies(['buyer'],start,Date.now())).get('buyer')!;
        assert.equal(message.href,'/dispatch?view=mine&order=auto9&chat=1&message=msg');
        await db.query(`INSERT INTO notification_reads VALUES ('buyer',SHA2('dispatch-chat-msg',256))`);
        assert.equal((await listBuyerReplies(['buyer'],start,Date.now())).size,0);
        await db.query(`DELETE FROM notification_reads WHERE user_id='buyer'`);
        assert.equal((await patch('buyer',{topic:'reply',enabled:false})).status,200);
        await poll();
        assert.equal((await patch('buyer',{topic:'reply',enabled:true})).status,200);
        await poll();
        assert.equal(records.a.length,3);
        assert.deepEqual(records.a,records.b);
      });
      await t.test('only a new, outstanding online support handoff alerts the designated admin', async t => {
        const support = async (text: string, ticket?: string, staff = false, clientId = randomUUID()) => {
          const url = new URL('/api/support/chat',origin);
          if (ticket) url.searchParams.set('ticket',ticket);
          if (staff) url.searchParams.set('desk','1');
          const request = new NextRequest(url,{method:'POST',body:JSON.stringify({clientId,text})});
          request.cookies.set('user',createAuthCookieValue({id:staff?'admin':'buyer'}));
          const reply = await chat(request);
          assert.equal(reply.status,200);
          return clientId;
        };
        const settle = async () => { await poll(); await poll(); };
        const conversation = await support('你好');
        await db.query('UPDATE support_tickets SET created_at=FROM_UNIXTIME(?) WHERE id=?',[now-7200,conversation]);
        await support('怎么下单？',conversation);
        await db.query(`INSERT INTO support_tickets(id,user_id,type,title,description) VALUES ('waiting','buyer','other','private','private')`);
        await db.query(`UPDATE support_tickets SET page_url='/dispatch',related_order_number='DPauto3' WHERE id=?`,[await support('转人工')]);
        await db.query(`UPDATE support_tickets SET user_id='admin' WHERE id=?`,[await support('转人工')]);
        await db.query(`UPDATE support_tickets SET status='closed' WHERE id=?`,[await support('转人工')]);
        await support('已收到',await support('转人工'),true);
        const initial = records.staff.length;
        await settle();
        assert.equal(records.staff.length,initial);
        const ticket = await support('请转人工，private');
        const next = await support('private',ticket);
        await support('private',ticket,false,next);
        await settle();
        assert.equal(records.staff.length,initial+1);
        const first = records.staff.at(-1)!;
        assert.equal(first.title,'在线客服已转人工，请及时回复');
        assert.equal(first.href,'/admin/generations?tab=support-tickets&queue=pending');
        await support('private',ticket);
        await settle();
        assert.equal(records.staff.length,initial+1);
        await support('请帮我核对发票抬头 private',conversation);
        await settle();
        assert.equal(records.staff.length,initial+2);
        assert.notEqual(first.tag,records.staff.at(-1)?.tag);
        await support('已收到',ticket,true);
        await support('还要开票 private');
        await settle();
        assert.equal(records.staff.length,initial+3);
        assert.deepEqual(Object.keys(records).sort(),['a','b','staff']);
        assert.equal(records.a.length,3); assert.equal(records.b.length,3);
        assert.doesNotMatch(JSON.stringify(records),/private|发票|已收到/);
        // A newly subscribed phone should see only the later handoff, even in the same SQL second.
        const second = Math.floor(Date.now()/1000);
        t.mock.method(Date, 'now', () => second * 1000 + 650);
        await db.query('UPDATE support_messages SET created_at=FROM_UNIXTIME(?)',[second]);
        await subscribe('admin','second-phone');
        const later = await support('转人工');
        await db.query('UPDATE support_messages SET created_at=FROM_UNIXTIME(?) WHERE ticket_id=?',[second,later]);
        await settle();
        assert.deepEqual(records['second-phone'],[records.staff.at(-1)]);
        assert.equal(records.staff.length,initial+4);
      });
      const signout = req(undefined,'buyer');
      signout.cookies.set(pushDeviceCookie,phone);
      await logout(signout);
      await db.query(`INSERT INTO dispatch_delivery_versions(order_id,version,client_id,buyer_messages,delivered_at)
        VALUES ('auto3',3,'fourth',3,UTC_TIMESTAMP(3))`);
      await poll(); assert.equal(records.a.length,3); assert.equal(records.b.length,4);
      await db.query('DELETE FROM dispatch_push_devices');
    });
    await t.test('only the latest unread human support reply reaches each phone and links to the buyer conversation', async t => {
      const now = Date.now();
      t.mock.method(Date, 'now', () => now + 20000);
      await db.query('DELETE FROM support_tickets');
      await db.query('DELETE FROM dispatch_push_preferences WHERE user_id=?',['buyer']);
      await db.query(`INSERT INTO support_tickets(id,user_id,type,title,description,status,handled_by,admin_note,handled_at)
        VALUES ('help','buyer','other','private','private','processing','admin','private',CURRENT_TIMESTAMP)`);
      await db.query(`INSERT INTO support_messages(ticket_id,role,client_id,body) VALUES ('help','staff','first','private')`);
      const {data} = await (await inbox(req(undefined,'buyer'))).json();
      const read = data.items.find((item:{id:string})=>item.id==='support-help-first');
      assert.ok(read);
      await db.query(`INSERT INTO notification_reads VALUES ('buyer',?)`,[read.key]);
      assert.equal((await listBuyerReplies(['buyer'],now-2000,Date.now())).size,0);
      await db.query(`INSERT INTO support_messages(ticket_id,role,client_id,body) VALUES ('help','staff','second','private')`);
      const replies = (await listBuyerReplies(['buyer'],now-2000,Date.now())).get('buyer');
      assert.equal(replies?.length,1);
      assert.equal(replies?.[0].href,'/support?ticket=help');
      assert.equal((await patch('buyer',{topic:'delivery',enabled:false})).status,200);
      assert.equal((await patch('buyer',{topic:'revision',enabled:false})).status,200);
      for (const suffix of ['c','d']) {
        const request = new NextRequest(origin+'/api/notifications/push', {method:'POST',headers:req(undefined,'buyer').headers,
          body:JSON.stringify({accountId:'buyer',action:'subscribe',subscription:{...subscription,endpoint:subscription.endpoint+suffix}})});
        request.cookies.delete(pushDeviceCookie);
        assert.equal((await POST(request)).status,200);
      }
      await db.query(`UPDATE dispatch_push_devices SET since_ms=?`,[now-2000]);
      const notifications:PushPayload[] = [];
      for (let i=0;i<2;i++) {
        await due();
        await dispatchPushTick(config,async (_,__,payload)=>{notifications.push(payload);return 201;});
      }
      assert.deepEqual(notifications.map(n=>n.href),['/support?ticket=help','/support?ticket=help']);
      assert.doesNotMatch(JSON.stringify(notifications),/private/);
      await db.query('DELETE FROM dispatch_push_devices');
    });
    await t.test('explicit disable, sign-out and loss of permission stop pending delivery', async () => {
      const before = sent.length;
      for (const action of ['unsubscribe','logout','demote']) {
        const response = await POST(req('subscribe'));
        device = response.cookies.get(pushDeviceCookie)?.value;
        assert.ok(device);
        assert.equal((await POST(req('test'))).status, 202);
        if (action === 'unsubscribe') await POST(req('unsubscribe'));
        if (action === 'logout') await logout(req());
        if (action === 'demote') await db.query("UPDATE users SET is_admin=0 WHERE id='admin'");
        await tick();
        const [rows] = await db.query<mysql.RowDataPacket[]>('SELECT id FROM dispatch_push_devices');
        assert.equal(rows.length, 0);
      }
      assert.equal(sent.length, before);
    });
  } finally {
    await (await getMysqlPool()).end();
    await root.query('DROP DATABASE IF EXISTS ' + name);
    await root.end();
    process.env = env;
  }
});
