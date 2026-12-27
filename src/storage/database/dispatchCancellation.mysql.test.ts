import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import mysql from "mysql2/promise";
import { NextRequest } from "next/server";
import { createAuthCookieValue } from "@/lib/serverAuth";
import { getMysqlPool } from "./client";
import { initializeDatabase } from "./init-db";
import { dispatchOrderManager } from "./dispatchOrderManager";
import { POST } from "@/app/api/dispatch/orders/[id]/cancel/route";
import { GET as notifications } from '@/app/api/notifications/route';
import { dispatchAutomation } from './dispatchAutomation';
import { databaseRevisionConversation } from './dispatchRevisionManager';
import { GET as reviewBrief } from '@/app/api/dispatch/orders/[id]/revision/route';

const socketPath = process.env.DISPATCH_TEST_MYSQL_SOCKET;
test("cancellation enforces ownership and pending status, and reverses the original debit once", {skip: !socketPath}, async () => {
  const dbName = "cancel_test_" + randomUUID().replaceAll("-", "");
  const root = await mysql.createConnection({socketPath, user:"root"});
  const oldUrl = process.env.MYSQL_URL;
  const id = randomUUID();
  function cancel(user: string | null, order = id) {
    const req = new NextRequest("http://localhost/api/dispatch/orders/" + order + "/cancel", {method:"POST"});
    if (user) req.cookies.set("user", createAuthCookieValue({id:user}));
    return POST(req, {params:Promise.resolve({id:order})});
  }
  try {
    await root.query("CREATE DATABASE " + dbName + " CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci");
    process.env.MYSQL_URL = "mysql://root@localhost/" + dbName + "?socketPath=" + encodeURIComponent(socketPath!);
    await initializeDatabase();
    const pool = await getMysqlPool();
    await pool.query("INSERT INTO users(id,username,password,ordinary_cents,vip_cents) VALUES ('buyer','Buyer','test',200,10),('artist','Artist','test',0,0)");
    async function order(id: string) {
      await pool.query("INSERT INTO dispatch_orders(id,order_number,user_id,title,source_image_url,material,delivery_hours) VALUES (?,?,'buyer','图案','/cover','菲林壳',24)", [id,"DP"+id]);
    }
    await order(id);
    await pool.query("INSERT INTO diamond_entries(user_id,reference_id,kind,ordinary_delta,vip_delta,list_cents) VALUES ('buyer',?,'dispatch',0,-441,490)",[id]);
    assert.equal((await cancel(null)).status,401);
    assert.equal((await cancel("artist")).status,404);
    const cancelled = await Promise.all([cancel("buyer"),cancel("buyer")]);
    assert.deepEqual(cancelled.map(response=>response.status),[200,200]);
    const refundsReturned = await Promise.all(cancelled.map(async response=>(await response.json()).refundedCents));
    assert.deepEqual(refundsReturned.sort((a:number,b:number)=>a-b),[0,441]);
    assert.equal((await dispatchOrderManager.getById(id))?.status,"cancelled");
    await assert.rejects(dispatchOrderManager.claim(id,"artist","画师"));
    const [balances] = await pool.query<mysql.RowDataPacket[]>("SELECT ordinary_cents,vip_cents FROM users WHERE id='buyer'");
    assert.deepEqual([balances[0].ordinary_cents,balances[0].vip_cents],[200,451]);
    const assigned = randomUUID();
    await order(assigned);
    await dispatchOrderManager.claim(assigned,"artist","画师");
    assert.equal((await cancel("buyer",assigned)).status,409);

    const ordinary = randomUUID();
    await order(ordinary);
    await pool.query("INSERT INTO diamond_entries(user_id,reference_id,kind,ordinary_delta,vip_delta,list_cents) VALUES ('buyer',?,'dispatch',-490,0,490)",["DP"+ordinary]);
    assert.equal((await (await cancel("buyer",ordinary)).json()).refundedCents,490);
    const [restored] = await pool.query<mysql.RowDataPacket[]>("SELECT ordinary_cents,vip_cents FROM users WHERE id='buyer'");
    assert.deepEqual([restored[0].ordinary_cents,restored[0].vip_cents],[690,451]);

    const race = randomUUID();
    await order(race);
    const [claim,withdraw] = await Promise.allSettled([dispatchOrderManager.claim(race,"artist","画师"),cancel("buyer",race)]);
    assert.equal(withdraw.status,"fulfilled");
    if (withdraw.status === "fulfilled") assert.equal(withdraw.value.status, claim.status === "fulfilled" ? 409 : 200);
    const legacy = randomUUID();
    await order(legacy);
    assert.equal((await (await cancel("buyer",legacy)).json()).refundedCents,0);
    const [refunds] = await pool.query<mysql.RowDataPacket[]>("SELECT reference_id FROM diamond_entries WHERE kind='dispatch-refund'");
    assert.deepEqual(refunds.map(row=>row.reference_id).sort(),["DP"+id,"DP"+ordinary].sort());
    await pool.query("INSERT INTO users(id,username,password,is_reviewer,is_admin) VALUES ('reviewer','Review','test',1,0),('other','Other','test',1,0),('admin','Admin','test',0,1)");
    const production = randomUUID();
    async function change(user:string, action:string, version:number, reason:string, orderId=production) {
      const req = new NextRequest('http://localhost/api/dispatch/orders/'+orderId+'/cancel',{method:'POST',body:JSON.stringify({action,reason,version})});
      req.cookies.set('user',createAuthCookieValue({id:user}));
      return POST(req,{params:Promise.resolve({id:orderId})});
    }
    await order(production);
    await pool.query("UPDATE dispatch_orders SET reviewer_id='reviewer',status='in_progress' WHERE id=?",[production]);
    await pool.query("INSERT INTO dispatch_automation_jobs(id,order_id,status,version,attempt,lease,lease_expires_at,revision_note,updated_at) VALUES (?,?,'processing',4,1,'worker-lease',UTC_TIMESTAMP()+INTERVAL 1 HOUR,'',UTC_TIMESTAMP())",[production,production]);
    await pool.query("INSERT INTO diamond_entries(user_id,reference_id,kind,ordinary_delta,vip_delta,list_cents) VALUES ('buyer',?,'dispatch',-100,-341,490)",[production]);
    assert.equal((await change('buyer','request',0,'改款')).status,200);
    const pending = async (user:string) => {
      const req=new NextRequest('http://localhost/api/notifications?scope=active');
      req.cookies.set('user',createAuthCookieValue({id:user}));
      const feed=await (await notifications(req)).json();
      assert.equal(feed.success,true);
      return feed.data.items.filter((n:{orderId:string;actionable:boolean})=>n.orderId===production && n.actionable);
    };
    assert.deepEqual((await pending('admin')).map((n:{actionLabel:string})=>n.actionLabel),['处理申请']);
    assert.deepEqual(await pending('reviewer'),[]);
    assert.deepEqual(await pending('other'),[]);
    await assert.rejects(dispatchAutomation.renew(production,'worker-lease'),{status:409});
    const held=await dispatchAutomation.get(production);
    assert.equal(held?.intervention,true);
    assert.equal(held?.status,'queued');
    await assert.rejects(dispatchAutomation.decide(production,held!.version,'supplement','继续',undefined,'admin'),/取消申请/);
    assert.equal((await change('other','approve',1,'越权')).status,403);
    assert.equal((await change('reviewer','reject',1,'已开始绘图')).status,403);
    assert.equal((await change('admin','reject',1,'已开始绘图')).status,200);
    assert.deepEqual(await pending('admin'),[]);
    assert.equal((await dispatchAutomation.get(production))?.intervention,false);
    const buyer={id:'buyer',username:'Buyer',isAdmin:false,isDesigner:false};
    const reviewer={id:'admin',username:'Admin',isAdmin:true,isDesigner:false,isReviewer:false};
    const chat=(description:string)=>({description,attachments:[],clientId:randomUUID()});
    const stopped=await databaseRevisionConversation(production,buyer,chat('请先停止制作'));
    assert.equal((await dispatchAutomation.get(production))?.version,6);
    const stopId=stopped.intervention!.messageId;
    const resume={...chat('已与您核实，继续制作'),resumeIntervention:stopId,buyerMessageId:stopId};
    assert.equal((await change('buyer','request',2,'仍需取消')).status,200);
    assert.deepEqual((await pending('admin')).map((n:{actionLabel:string})=>n.actionLabel),['处理申请']);
    await assert.rejects(databaseRevisionConversation(production,reviewer,resume),{status:409});
    const poll=async()=>{
      const req=new NextRequest(`http://localhost/api/dispatch/orders/${production}/revision?review=1`);
      req.cookies.set('user',createAuthCookieValue({id:'admin'}));
      req.headers.set('x-review-brief',`0:${stopId}`);
      return (await reviewBrief(req,{params:Promise.resolve({id:production})})).json();
    };
    assert.deepEqual(await poll(),{success:true,unchanged:true,intervention:true});
    assert.equal((await change('admin','reject',3,'需要再沟通')).status,200);
    assert.deepEqual(await poll(),{success:true,unchanged:true,intervention:true});
    assert.deepEqual((await pending('admin')).map((n:{actionLabel:string})=>n.actionLabel),['处理留言']);
    await databaseRevisionConversation(production,reviewer,resume);
    assert.deepEqual(await poll(),{success:true,unchanged:true});
    assert.equal((await change('buyer','request',4,'还是要取消')).status,200);
    assert.equal((await change('admin','approve',1,'旧申请')).status,409);
    const approvals = await Promise.all([change('admin','approve',5,'同意改款'),change('admin','approve',5,'同意改款')]);
    assert.deepEqual(approvals.map(r=>r.status).sort(),[200,409]);
    const [job] = await pool.query<mysql.RowDataPacket[]>('SELECT status,version,lease FROM dispatch_automation_jobs WHERE order_id=?',[production]);
    assert.deepEqual([job[0].status,job[0].version,job[0].lease],['closed',7,null]);
    await assert.rejects(dispatchAutomation.fail(production,'worker-lease','迟到的回写'),{status:409});
    const [money] = await pool.query<mysql.RowDataPacket[]>("SELECT ordinary_delta,vip_delta FROM diamond_entries WHERE kind='dispatch-refund' AND reference_id=?",['DP'+production]);
    assert.deepEqual(money.map(x=>[x.ordinary_delta,x.vip_delta]),[[100,341]]);
    const noticeReq = new NextRequest('http://localhost/api/notifications');
    noticeReq.cookies.set('user',createAuthCookieValue({id:'buyer'}));
    const feed=await (await notifications(noticeReq)).json();
    assert.match(JSON.stringify(feed),/同意改款/); assert.match(JSON.stringify(feed),/已开始绘图/);
    const direct = randomUUID(); await order(direct);
    await pool.query("UPDATE dispatch_orders SET status='completed' WHERE id=?",[direct]);
    assert.equal((await change('admin','direct',0,'取消',direct)).status,409);
    await pool.query("UPDATE dispatch_orders SET status='in_progress',reviewer_id='reviewer' WHERE id=?",[direct]);
    await pool.query(`INSERT INTO dispatch_automation_jobs(id,order_id,status,version,attempt,revision_note,updated_at)
      VALUES (?,?,'queued',1,0,'',UTC_TIMESTAMP())`,[direct,direct]);
    const waiting=await databaseRevisionConversation(direct,reviewer,{...chat('请确认背景是否镂空？'),waitMinutes:5,jobVersion:1});
    assert.ok(waiting.productionWait?.until);
    assert.equal((await dispatchAutomation.get(direct,true))?.replyUntil,waiting.productionWait.until);
    const [before]=await pool.query<mysql.RowDataPacket[]>('SELECT question_id FROM dispatch_automation_jobs WHERE id=?',[direct]);
    assert.equal(before[0].question_id,waiting.messages.at(-1)?.id);
    assert.equal((await change('admin','direct',0,'无法制作',direct)).status,200);
    const [closed]=await pool.query<mysql.RowDataPacket[]>('SELECT status,question_id,reply_until FROM dispatch_automation_jobs WHERE id=?',[direct]);
    assert.deepEqual({...closed[0]},{status:'closed',question_id:null,reply_until:null});
    // Older cancellations retained the waiting deadline. It must not override the archive status.
    await pool.query('UPDATE dispatch_automation_jobs SET question_id=?,reply_until=UTC_TIMESTAMP(3)+INTERVAL 5 MINUTE WHERE id=?',[before[0].question_id,direct]);
    assert.equal((await dispatchAutomation.get(direct,true))?.replyUntil,null);
  } finally {
    await (await getMysqlPool()).end();
    if (oldUrl === undefined) delete process.env.MYSQL_URL; else process.env.MYSQL_URL=oldUrl;
    await root.query("DROP DATABASE IF EXISTS "+dbName); await root.end();
  }
});
