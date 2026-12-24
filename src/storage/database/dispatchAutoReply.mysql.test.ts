import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import mysql from 'mysql2/promise';
import nextServer, { NextRequest } from 'next/server';
import type { RevisionMessage } from '@/lib/dispatchRevisionConversation';

const socketPath = process.env.DISPATCH_TEST_MYSQL_SOCKET;

test('deferred service replies respect first contact, human takeover and dedicated ownership', {skip:!socketPath}, async t => {
  assert.ok(socketPath?.startsWith('/'));
  const database = 'dispatch_auto_reply_' + randomUUID().replaceAll('-','');
  const root = await mysql.createConnection({socketPath,user:'root'});
  const previous = {...process.env};
  const tasks: Array<() => Promise<void>> = [];
  t.mock.method(nextServer,'after',(task:() => Promise<void>) => { tasks.push(task); });
  t.after(async () => {
    process.env = previous;
    try { await root.query(`DROP DATABASE IF EXISTS ${database}`); } finally { await root.end(); }
  });
  await root.query(`CREATE DATABASE ${database} CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
  Object.assign(process.env,{
    MYSQL_URL:`mysql://root@localhost/${database}?socketPath=${encodeURIComponent(socketPath!)}`,
    AUTH_COOKIE_SECRET:randomUUID(), ALIYUN_OSS_ACCESS_KEY_ID:'fixture', ALIYUN_OSS_ACCESS_KEY_SECRET:'fixture',
    ALIYUN_OSS_REGION:'oss-cn-hangzhou', ALIYUN_OSS_BUCKET:'dispatch-fixture',
  });
  delete process.env.DISPATCH_SERVICE_REVIEWER_ID;
  delete process.env.DISPATCH_UNCLAIMED_SERVICE_FROM;
  const {getMysqlPool} = await import('./client');
  const pool = await getMysqlPool();
  t.after(async () => {await pool.end();});
  await (await import('./init-db')).initializeDatabase();
  const {createAuthCookieValue} = await import('@/lib/serverAuth');
  const {GET,POST} = await import('@/app/api/dispatch/orders/[id]/revision/route');
  const buyer = randomUUID(), service = randomUUID(), other = randomUUID();
  await pool.execute(`INSERT INTO users(id,username,password,is_reviewer,is_active) VALUES
    (?,'买家','fixture',0,1),(?,'专用接待','fixture',1,1),(?,'值班审核员','fixture',1,1)`,[buyer,service,other]);

  async function seed(id:string, reviewer:string|null = service, owner = buyer) {
    await pool.execute(`INSERT INTO dispatch_orders(id,order_number,user_id,title,source_image_url,material,material_template,
      hollow,delivery_hours,status,reviewer_id) VALUES (?,?,?,'实底手机壳','/photo','通用',?,0,24,'in_progress',?)`,
    [id,'DP'+id,owner,JSON.stringify({imageOnly:true}),reviewer]);
    await pool.execute(`INSERT INTO dispatch_automation_jobs(id,order_id,status,version,attempt,revision_note,updated_at)
      VALUES (?,?,'queued',3,1,'内部制作记录',UTC_TIMESTAMP(3))`,[id,id]);
  }
  async function call(id:string, body?:object, user:string = buyer) {
    const req = new NextRequest(`http://localhost/api/dispatch/orders/${id}/revision`, body
      ? {method:'POST',body:JSON.stringify(body),headers:{'content-type':'application/json'}} : {});
    req.cookies.set('user',createAuthCookieValue({id:user}));
    const response = await (body ? POST : GET)(req,{params:Promise.resolve({id})});
    const result = await response.json();
    assert.equal(response.status,200,`${id}: ${result.message}`);
    assert.equal(result.data.serviceQuestion,undefined);
    return result.data.messages as RevisionMessage[];
  }
  const replies = async (id:string,user = buyer) => (await call(id,undefined,user)).filter(m=>m.role==='admin');
  const question = (description = '请问进度怎么样了？') => ({description,clientId:randomUUID()});

  await seed('disabled');
  await call('disabled',question());
  await seed('disabled-new',null);
  await call('disabled-new',question());
  assert.equal(tasks.length,0);
  process.env.DISPATCH_UNCLAIMED_SERVICE_FROM = '2026-01-01T00:00:00Z';
  await seed('historical',null);
  const enabledAt = Date.parse(process.env.DISPATCH_UNCLAIMED_SERVICE_FROM)/1000;
  await pool.execute("UPDATE dispatch_orders SET created_at=FROM_UNIXTIME(?) WHERE id='historical'",[enabledAt-1]);
  await call('historical',question());
  assert.equal(tasks.length,0);
  for (const id of ['unclaimed','claimed','released','manual','paused','edited','waiting']) {
    await seed(id,null);
    await pool.execute("UPDATE dispatch_orders SET created_at=FROM_UNIXTIME(?) WHERE id=?",[enabledAt,id]);
    await call(id,question());
  }
  assert.equal(tasks.length,7);
  await call('unclaimed',question('这单是实底还是镂空？'));
  const replayBeforeClaim = tasks.at(-1)!;
  const {changeDispatchReviewer} = await import('./dispatchReviewer');
  const admin = randomUUID();
  await pool.execute("INSERT INTO users(id,username,password,is_admin,is_active) VALUES (?,'管理员','fixture',1,1)",[admin]);
  await changeDispatchReviewer('claimed',other,{action:'claim'});
  await changeDispatchReviewer('released',other,{action:'claim'});
  await changeDispatchReviewer('released',admin,{action:'assign',expectedReviewerId:other,reviewerId:null});
  await pool.query("UPDATE dispatch_automation_jobs SET question_id='pending',reply_until=UTC_TIMESTAMP()+INTERVAL 1 MINUTE WHERE id='waiting'");
  await call('paused',question('请先停工'));
  await call('edited',question('去掉镜头旁边两行字'));
  await pool.execute(`INSERT INTO dispatch_revision_messages(id,order_id,sender_id,sender_role,message_text,attachments,before_delivery,created_at)
    VALUES (UUID(),'manual',?,'admin','我在核对','[]',1,UTC_TIMESTAMP(3))`,[other]);
  await call('manual',question('请问这单包含 PSD 吗？'));
  process.env.DISPATCH_SERVICE_REVIEWER_ID = service;
  await seed('combined');
  const beforeCombined = tasks.length;
  await call('combined',question());
  const second = question('请问这单包含 PSD 吗？');
  await call('combined',second);
  const scheduled = tasks.length;
  assert.equal(scheduled,beforeCombined+2);
  await call('combined',second);
  assert.deepEqual(await replies('combined'),[]);
  assert.equal(tasks.length,scheduled,'重试和轮询不应再排队');
  const replay = tasks.at(-1)!;

  // During the delay the buyer may add instructions, staff may intervene or the order may change hands.
  const attachment = {name:'备注.png',size:40,
    url:`https://dispatch-fixture.oss-cn-hangzhou.aliyuncs.com/uploads/support-feedback/${buyer}/123_4.png?Expires=4102444800`};
  const followUps = {
    stopped:question('请先停工'),
    screenshot:{...question('这张图是实底吗？'),attachments:[attachment]},
    refund:question('请问能退款吗？'),
    edit:question('这单有 PSD 吗？右下角的字改成蓝色'),
  };
  for (const [id,payload] of Object.entries(followUps)) {
    await seed(id);
    await call(id,question());
    await call(id,payload);
  }
  await seed('other',other);
  await call('other',question());
  await seed('own',service,service);
  await call('own',question(),service);
  for (const id of ['transfer','human','updated']) {
    await seed(id);
    await call(id,question());
  }
  await pool.execute("UPDATE dispatch_orders SET reviewer_id=? WHERE id='transfer'",[other]);
  await pool.query("UPDATE dispatch_automation_jobs SET status='review',version=4 WHERE id='updated'");
  const beforeHuman = tasks.length;
  await call('human',question('我来核对一下。'),service);
  assert.equal(tasks.length,beforeHuman);

  await seed('repair');
  await pool.query("UPDATE dispatch_orders SET status='delivered',delivered_at=UTC_TIMESTAMP() WHERE id='repair'");
  const beforeTicket = tasks.length;
  await call('repair',{...question('请修边缘'),newTicket:true});
  assert.equal(tasks.length,beforeTicket);
  await pool.query("UPDATE dispatch_revision_messages SET ticket_state='working' WHERE order_id='repair' AND ticket_no=1");
  await pool.query(`INSERT INTO dispatch_after_sale_work(order_id,job_id,client_id,actor_id,ticket_no,delivery_version,
    job_version,buyer_messages,note,attachments,fingerprint,created_at)
    VALUES ('repair','repair','request',?,1,0,3,1,'修稿','[]','test',UTC_TIMESTAMP(3))`,[service]);
  await pool.query("UPDATE dispatch_automation_jobs SET production_mode='manual',status='processing',worker_progress_at=UTC_TIMESTAMP(3) WHERE id='repair'");
  await call('repair',{...question('修稿进度怎么样了？'),quotedTicket:1});

  // Start the real deferred callbacks together, including a concurrent replay of the newest question.
  const pending = tasks.splice(0);
  await Promise.all([...pending,replay,replayBeforeClaim].map(run=>run()));
  const first = await replies('unclaimed');
  assert.equal(first.length,1);
  assert.match(first[0].text,/等画师接手.*实底/);
  assert.equal(first[0].sender.name,'客服');
  const [owned] = await pool.query<mysql.RowDataPacket[]>("SELECT reviewer_id FROM dispatch_orders WHERE id='unclaimed'");
  assert.equal(owned[0].reviewer_id,null);
  await changeDispatchReviewer('unclaimed',other,{action:'claim'});
  const history = await replies('unclaimed',other);
  assert.equal(history[0].sender.name,'订单助手');
  await call('unclaimed',question('这单包含 PSD 吗？'));
  assert.equal(tasks.length,0);
  for (const id of ['disabled-new','historical','claimed','released','paused','edited','waiting']) assert.deepEqual(await replies(id),[],id);
  assert.deepEqual((await replies('manual')).map(m=>m.text),['我在核对']);
  const combined = await replies('combined');
  assert.equal(combined.length,1);
  assert.match(combined[0].text,/等画师接手.*不含分层 PSD/);
  assert.equal(combined[0].sender.name,'客服');
  assert.equal((await call('combined')).length,3);
  const [senders] = await pool.query<mysql.RowDataPacket[]>("SELECT sender_id FROM dispatch_revision_messages WHERE order_id='combined' AND sender_role='admin'");
  assert.deepEqual(senders,[{sender_id:service}]);
  for (const id of ['disabled','other','transfer',...Object.keys(followUps)]) assert.deepEqual(await replies(id),[],id);
  assert.deepEqual(await replies('own',service),[]);
  assert.deepEqual((await replies('human')).map(m=>m.text),['我来核对一下。']);
  assert.match((await replies('updated'))[0].text,/待审核/);
  const repaired = await replies('repair');
  assert.equal(repaired.length,1);
  assert.equal(repaired[0].quotedTicket,1);
  assert.match(repaired[0].text,/修改稿正在制作/);
  assert.equal(tasks.length,0,'系统回复与读取不能递归触发回复');

  for (const [id,change] of Object.entries({inactive:'is_active=0',revoked:'is_reviewer=0',admin:'is_reviewer=0,is_admin=1',artist:'is_reviewer=0,is_designer=1'})) {
    await seed(id);
    await call(id,question());
    assert.equal(tasks.length,1);
    await pool.execute(`UPDATE users SET ${change} WHERE id=?`,[service]);
    // Skip only the debounce delay. Restore real timers before the asynchronous MySQL work.
    t.mock.timers.enable({apis:['setTimeout']});
    const run = tasks.shift()!();
    t.mock.timers.tick(3000);
    t.mock.timers.reset();
    await run;
    assert.deepEqual(await replies(id),[],id);
    await pool.execute('UPDATE users SET is_active=1,is_reviewer=1,is_admin=0,is_designer=0 WHERE id=?',[service]);
  }
});
