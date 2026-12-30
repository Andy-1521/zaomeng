import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import mysql from "mysql2/promise";
import { NextRequest } from "next/server";
import { createAuthCookieValue } from "@/lib/serverAuth";
import { initializeDatabase } from "@/storage/database/init-db";
import { getMysqlPool } from "@/storage/database/client";
import { GET, POST } from "./route";
import {processSupport} from '@/storage/database/supportPilot';
import {processReception} from '@/storage/database/dispatchReception';
import {listSupportHandoffs} from '@/storage/database/dispatchPushEvents';

const socketPath = process.env.DISPATCH_TEST_MYSQL_SOCKET;
test("customer service preserves legacy replies, scopes conversations and appends retried messages once", { skip: !socketPath }, async () => {
  const name = "support_chat_" + randomUUID().replaceAll("-", "");
  const root = await mysql.createConnection({ socketPath, user: "root" });
  process.env.MYSQL_URL = "mysql://root@localhost/" + name + "?socketPath=" + encodeURIComponent(socketPath!);
  function req(user: string, query: string, body?: object) {
    const request = new NextRequest("http://localhost/api/support/chat?" + query, body ? { method: "POST", body: JSON.stringify(body) } : {});
    if (user) request.cookies.set("user", createAuthCookieValue({ id: user }));
    return request;
  }
  try {
    await root.query("CREATE DATABASE " + name + " CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci");
    await initializeDatabase();
    const pool = await getMysqlPool();
    await pool.query("INSERT INTO users(id,username,password,is_admin) VALUES ('staff','客服','x',1),('buyer','买家','x',0)");
    const query = "ticket=old";
    await pool.query("INSERT INTO support_tickets(id,user_id,type,title,description,admin_note) VALUES ('old','buyer','other','旧咨询','最初的问题','历史回复')");
    assert.equal((await GET(req("", query))).status, 401);
    assert.equal((await GET(req("other", query))).status, 404);
    assert.equal((await POST(req("buyer", query + "&desk=1", { clientId: randomUUID(), text: "越权" }))).status, 403);
    const first = await (await GET(req("buyer", query))).json();
    assert.deepEqual(first.messages.map((m: {body:string}) => m.body), ["最初的问题","历史回复"]);
    const invalidMessages = [
      { text: " " }, { text: "长".repeat(4001) },
      { attachments: Array(7).fill({}) }, { attachments: [{ name: "截图", size: 1, url: "/invalid" }] },
    ];
    for (const invalid of invalidMessages) {
      assert.equal((await POST(req("buyer", query, { clientId: randomUUID(), ...invalid }))).status, 400);
    }
    assert.equal((await GET(req("buyer", query + "&after=-1"))).status, 400);
    const follow = { clientId: randomUUID(), text: "还有一个问题" };
    const attempts = await Promise.all([POST(req("buyer", query, follow)), POST(req("buyer", query, follow))]);
    assert.ok(attempts.every(r => r.ok));
    assert.equal((await POST(req("staff", query + "&desk=1", { clientId: randomUUID(), text: "新的回复" }))).status, 200);
    const history = await (await GET(req("buyer", query))).json();
    assert.deepEqual(history.messages.map((m: {body:string}) => m.body), ["最初的问题","历史回复","还有一个问题","新的回复"]);
    assert.deepEqual((await (await GET(req("buyer", query + "&after=" + history.cursor))).json()).messages, []);
    const initial = { clientId: randomUUID(), text: "独立咨询" };
    assert.equal((await POST(req("buyer", "", initial))).status, 200);
    assert.equal((await POST(req("buyer", "", initial))).status, 200);
    assert.equal((await POST(req("other", "", initial))).status, 404);
    const hello={clientId:randomUUID(),text:'在吗'};
    await Promise.all([POST(req('buyer','',hello)),POST(req('buyer','',hello))]);
    const live='ticket='+hello.clientId;
    const chat=async()=> (await (await GET(req('buyer',live))).json()).messages as {body:string;role:string}[];
    const say=async(text:string)=>{
      const turn={clientId:randomUUID(),text};
      await Promise.all([POST(req('buyer',live,turn)),POST(req('buyer',live,turn))]);
      return (await chat()).at(-1)!;
    };
    assert.equal((await chat()).length,2);
    assert.match((await chat())[1].body,/在的/);
    assert.match((await say('怎么下单？')).body,/发布需求/);
    assert.match((await say('进度怎么样了？')).body,/完整订单号/);
    await pool.query(`INSERT INTO dispatch_orders(id,order_number,user_id,title,source_image_url,material,delivery_hours,status,material_template)
      VALUES ('owned','DP00001','buyer','图片','/image','通用',24,'delivered',JSON_OBJECT('imageOnly',true)),
      ('other','DP00002','staff','私密','/private','通用',24,'completed',NULL)`);
    assert.match((await say('DP00001')).body,/已交付/);
    assert.match((await say('有PSD吗？')).body,/不含分层/);
    assert.match((await say('DP00002 进度怎么样了？')).body,/没查到/);
    assert.equal((await chat()).length,12);
    assert.match((await say('您好，客服在吗？')).body,/在的/);
    assert.match((await say('售后工单改稿要收费吗？')).body,/免费/);
    const beforeHandoff=await chat();
    assert.equal((await say('申请退款')).role,'customer');
    assert.equal((await chat()).length,beforeHandoff.length+1);
    assert.equal((await say('在吗')).role,'customer');
    await POST(req('staff',live+'&desk=1',{clientId:randomUUID(),text:'收到'}));
    assert.equal((await say('怎么下单？')).role,'customer');
    await pool.query("UPDATE support_tickets SET status='closed' WHERE id='old'");
    const again = { clientId: randomUUID(), text: "重新咨询" };
    assert.equal((await POST(req("buyer", query, again))).status, 200);
    const [reopened] = await pool.query<mysql.RowDataPacket[]>("SELECT status FROM support_tickets WHERE id='old'");
    assert.equal(reopened[0].status, "pending");
    const delta = await (await GET(req("buyer", query + "&after=" + history.cursor))).json();
    assert.deepEqual(delta.messages.map((m: {id:string}) => m.id), [again.clientId]);
    await pool.query("INSERT INTO dispatch_orders(id,order_number,user_id,title,source_image_url,material,delivery_hours) VALUES ('order','DPX','buyer','款式','/source','菲林',24)");
    await pool.query("UPDATE support_tickets SET page_url='/dispatch',related_order_number='DPX' WHERE id='old'");
    assert.equal((await GET(req("buyer", query))).status, 404);
    assert.equal((await POST(req("staff", query + "&desk=1", follow))).status, 404);
    Object.assign(process.env,{SUPPORT_V2_ENABLED:'1',SUPPORT_V2_BUYERS:'buyer'});
    const tick=async()=>{
      await pool.query('UPDATE support_reception SET due=UTC_TIMESTAMP(3) WHERE due IS NOT NULL');
      await Promise.all([processSupport(),processSupport()]);
    };
    const id=randomUUID(),q='ticket='+id;
    const read=async(staff=false)=>(await GET(req(staff?'staff':'buyer',q+(staff?'&desk=1':'')))).json();
    const send=async(text:string)=>POST(req('buyer',q,{clientId:randomUUID(),text}));
    const initialPilot={clientId:id,text:'在吗'};
    await Promise.all([POST(req('buyer','',initialPilot)),POST(req('buyer','',initialPilot))]);
    await send('怎么充值？');await tick();
    const merged=await read();assert.equal(merged.messages.length,3);assert.match(merged.messages.at(-1).body,/充值码/);
    await send('退款');await tick();
    const silent=await read();
    assert.equal(silent.messages.length,merged.messages.length+1);
    assert.equal(silent.messages.at(-1).role,'customer');
    assert.equal(silent.messages.at(-1).body,'退款');
    const events=async()=> (await listSupportHandoffs('staff',Date.now()-60000)).filter(e=>e.href.endsWith(id));
    const event=await events();assert.equal(event.length,1);
    await send('补充');await tick();assert.deepEqual(await events(),event);
    assert.equal((await read()).messages.length,silent.messages.length+1);
    const hand=await read(true);assert.ok(hand.reception.handoff);assert.equal((await read()).reception.handoff,undefined);
    const action={action:'reception',human:true,revision:hand.reception.revision};
    assert.equal((await POST(req('buyer',q,action))).status,403);
    assert.ok((await POST(req('staff',q+'&desk=1',action))).ok);
    assert.deepEqual(await events(),[]);
    await send('怎么下单');await tick();assert.equal((await read()).messages.at(-1).role,'customer');
    assert.equal((await POST(req('staff',q+'&desk=1',{...action,human:false}))).status,409);
    assert.ok((await POST(req('staff',q+'&desk=1',{...action,human:false,revision:(await read(true)).reception.revision}))).ok);
    await send('投诉');await tick();
    const nextEvent=await events();assert.equal(nextEvent.length,1);assert.notEqual(nextEvent[0].id,event[0].id);
    assert.equal((await read()).messages.at(-1).role,'customer');
    assert.ok((await POST(req('staff',q+'&desk=1',{...action,human:false,revision:(await read(true)).reception.revision}))).ok);
    await send('PSD 在哪里下载');await tick();
    const pick=(await read()).reception;
    assert.deepEqual(pick.choices.map((o:{id:string})=>o.id),['owned']);
    const link={action:'link',revision:pick.revision,orderId:'owned'};
    assert.equal((await POST(req('buyer',q,{...link,orderId:'other'}))).status,404);
    const linked=await Promise.all([POST(req('buyer',q,link)),POST(req('buyer',q,link))]);
    assert.deepEqual(linked.map(r=>r.status).sort(),[200,409]);
    await pool.query('UPDATE dispatch_orders SET service_due=UTC_TIMESTAMP(3) WHERE service_due IS NOT NULL');
    await processReception();
    const [chatRows]=await pool.query<mysql.RowDataPacket[]>('SELECT message_text FROM dispatch_revision_messages ORDER BY created_at');
    assert.equal(chatRows.length,2);assert.match(chatRows[1].message_text,/不含 PSD/);
  } finally {
    await (await getMysqlPool()).end();
    await root.query("DROP DATABASE IF EXISTS " + name);
    await root.end();
  }
});
