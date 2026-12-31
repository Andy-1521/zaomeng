import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import mysql from 'mysql2/promise';
import { NextRequest } from 'next/server';
import { GET as orders } from '@/app/api/dispatch/orders/route';
import { GET as notifications, PATCH as markRead } from '@/app/api/notifications/route';
import type { InboxItem } from '@/lib/notificationFeed';
import { createAuthCookieValue } from '@/lib/serverAuth';
import { getMysqlPool } from './client';
import { initializeDatabase } from './init-db';
import { databaseRevisionConversation } from './dispatchRevisionManager';

const socketPath = process.env.DISPATCH_TEST_MYSQL_SOCKET;
test('reply queue and intake keep other tickets pending independently of read receipts', {skip:!socketPath}, async () => {
  assert.ok(socketPath && socketPath.startsWith('/'));
  const root = await mysql.createConnection({socketPath,user:'root'});
  const db = 'ticket_reply_' + randomUUID().replaceAll('-','');
  const previous = process.env.MYSQL_URL;
  function request(path:string, keys?:string[]) {
    const req = new NextRequest('http://localhost/api/'+path,keys ? {method:'PATCH',body:JSON.stringify({keys})} : {});
    req.cookies.set('user',createAuthCookieValue({id:'staff'}));
    return req;
  }
  try {
    await root.query('CREATE DATABASE '+db);
    process.env.MYSQL_URL=`mysql://root@localhost/${db}?socketPath=${encodeURIComponent(socketPath)}`;
    await initializeDatabase();
    const pool=await getMysqlPool();
    const staff={id:'staff',username:'审核员',isAdmin:true,isReviewer:false,isDesigner:false};
    const pending=async()=>{
      const conversation=await databaseRevisionConversation('o',staff);
      return conversation.pendingReplyTickets?.sort();
    };
    await pool.query(`INSERT INTO users(id,username,password,is_admin) VALUES ('staff','审核员','x',1),('buyer','买家','x',0)`);
    await pool.query(`INSERT INTO dispatch_orders(id,order_number,user_id,title,source_image_url,material,delivery_hours,status,reviewer_id,delivered_at)
      VALUES ('o','DP1','buyer','多工单','/photo','通用',24,'delivered','staff','2026-12-20 00:00:00')`);
    const at=(n:number)=>`2026-12-20 01:00:00.${String(n).padStart(3,'0')}`;
    const say=(n:number,role:'buyer'|'admin',quote?:number,ticket?:number,close?:number)=>pool.query(`INSERT INTO dispatch_revision_messages
      (id,order_id,sender_id,sender_role,message_text,attachments,created_at,quoted_ticket,ticket_no,ticket_state,resolves_ticket,after_receipt)
      VALUES (?,'o',?,?,'沟通','[]',?,?,?,?,?,?)`, ['m'+n,role==='buyer'?'buyer':'staff',role,at(n),quote??null,ticket??null,ticket?'open':null,close??null,n>=12]);
    async function assign(ticket:number,n:number) {
      await pool.query(`UPDATE dispatch_revision_messages SET ticket_state='working' WHERE ticket_no=?`,[ticket]);
      await pool.query(`INSERT INTO dispatch_after_sale_work(order_id,job_id,client_id,actor_id,delivery_version,job_version,buyer_messages,note,attachments,fingerprint,created_at,ticket_no)
        VALUES ('o','j',?,'staff',(SELECT COALESCE(MAX(version),0) FROM dispatch_delivery_versions WHERE order_id='o'),?,3,'派修','[]','x',?,?)`,
      ['c'+n,n,at(n),ticket]);
    }
    async function check(note:string,reply:boolean,open:number) {
      const response=await orders(request('dispatch/orders?view=hall&status=reply'));
      assert.equal(response.status,200);
      const rows=await response.json();
      const {data}=await (await notifications(request('notifications?scope=active'))).json();
      assert.equal(data.partial,false);
      const intake:InboxItem[]=data.items.filter((i:InboxItem)=>i.status==='待接待');
      const title=open ? `${open} 张售后工单待处理` : '买家售后待回复';
      assert.deepEqual([rows.counts.reply,rows.data.map((r:{id:string})=>r.id),intake.map(i=>i.title)],
        [Number(reply),reply?['o']:[],open||reply?[title]:[]],note);
      return intake[0];
    }
    await say(1,'buyer',undefined,1);
    await say(2,'buyer',undefined,2);
    await check('two tickets still produce only one row',true,2);
    assert.deepEqual(await pending(),[1,2]);
    assert.ok(!('pendingReplyTickets' in await databaseRevisionConversation('o',{...staff,id:'buyer',isAdmin:false})));
    await say(3,'admin',1);
    await check('replying to #1 leaves #2 unanswered',true,2);
    assert.deepEqual(await pending(),[2]);
    await say(4,'admin',2);
    await check('a reply is not acceptance of the repair',false,2);
    await say(5,'buyer');
    await assign(1,6);
    await check('unquoted follow-up belongs to latest application, not #1',true,1);
    await pool.query(`UPDATE dispatch_revision_messages SET ticket_state='resolved',ticket_delivery=1 WHERE ticket_no=1`);
    await pool.query(`INSERT INTO dispatch_delivery_versions(order_id,version,buyer_messages,delivered_at) VALUES ('o',1,3,?)`,[at(7)]);
    await pool.query(`UPDATE dispatch_orders SET delivered_at=? WHERE id='o'`,[at(7)]);
    await check('delivery for #1 cannot retire the #2 follow-up',true,1);
    await assign(2,8);
    await check('a matching handoff retires the preceding follow-up',false,0);
    await say(9,'buyer',2);
    await say(10,'admin',1);
    const notice=await check('working ticket has a later question',true,0);
    assert.equal((await markRead(request('notifications',[notice.key]))).status,200);
    assert.equal((await check('reading a reminder is not answering',true,0)).read,true);
    await say(11,'admin',2);
    await check('reply on matching working ticket',false,0);
    await pool.query(`UPDATE dispatch_orders SET status='completed',confirmed_at=? WHERE id='o'`,[at(11)]);
    await say(12,'buyer',1);
    await say(13,'admin',2,undefined,2);
    await pool.query(`UPDATE dispatch_revision_messages SET ticket_state='resolved' WHERE ticket_no=2`);
    await check('text resolution on #2 does not erase a new question about resolved #1',true,0);
    assert.deepEqual(await pending(),[1]);
    await say(14,'admin',1);
    await check('no repeat notification after answering',false,0);
    await say(15,'buyer',1);
    await check('a later follow-up on a delivered ticket opens a fresh reminder',true,0);
    await say(16,'admin');
    await check('a direct unquoted answer follows the preceding quoted question',false,0);
    await say(17,'buyer',undefined,3);
    await assign(3,18);
    await say(19,'buyer',3);
    await check('a supplement sent after the handoff needs attention',true,0);
    await pool.query(`UPDATE dispatch_revision_messages SET ticket_state='resolved',ticket_delivery=2 WHERE ticket_no=3`);
    await pool.query(`INSERT INTO dispatch_delivery_versions(order_id,version,buyer_messages,delivered_at) VALUES ('o',2,8,?)`,[at(20)]);
    await pool.query(`UPDATE dispatch_orders SET delivered_at=? WHERE id='o'`,[at(20)]);
    await check('a linked delivery retires the matching supplement',false,0);

    // Rewind the receipt boundary only, keeping the resolved ticket history.
    await pool.query(`UPDATE dispatch_orders SET status='delivered',confirmed_at=NULL WHERE id='o'`);
    await say(21,'buyer',1);
    await pool.query(`UPDATE dispatch_revision_messages SET after_receipt=FALSE WHERE order_id='o'`);
    await check('a question about resolved #1 before receipt',true,0);
    await pool.query(`UPDATE dispatch_orders SET status='completed',confirmed_at='2026-12-20 01:00:04' WHERE id='o'`);
    await check('confirming receipt retires the earlier question',false,0);
    assert.deepEqual(await pending(),[]);
    await pool.query(`UPDATE dispatch_revision_messages SET created_at='2026-12-20 01:00:04.001' WHERE id='m21'`);
    await check('an unmarked message in the receipt second is still pre-receipt',false,0);
    await say(22,'buyer',2);
    await pool.query(`UPDATE dispatch_revision_messages SET created_at='2026-12-20 01:00:04.002' WHERE id='m22'`);
    await check('explicitly marked follow-up in the same second remains visible',true,0);
    await say(23,'admin',2);
    await pool.query(`UPDATE dispatch_revision_messages SET created_at='2026-12-20 01:00:04.003' WHERE id='m23'`);
    await check('replying to #2 after receipt does not resurrect the old #1 question',false,0);
    await say(24,'buyer',1);
    await pool.query(`UPDATE dispatch_revision_messages SET after_receipt=FALSE,
      created_at=IF(id='m24','2026-12-20 01:00:06.001',created_at) WHERE order_id='o'`);
    await check('legacy later follow-up without an after-receipt flag',true,0);
    const sent=await databaseRevisionConversation('o',staff,{description:'已回复第一张。',attachments:[],quotedTicket:1,clientId:randomUUID()});
    assert.deepEqual(sent.pendingReplyTickets,[]);
    await pool.query('DELETE FROM dispatch_revision_messages WHERE order_id=\'o\'');
    await pool.query(`UPDATE dispatch_orders SET status='delivered',confirmed_at=NULL WHERE id='o'`);
    await say(1,'buyer',undefined,1);
    await say(9,'buyer');
    await say(11,'buyer',undefined,2);
    await pool.query(`UPDATE dispatch_revision_messages SET ticket_state='resolved',ticket_delivery=ticket_no WHERE ticket_no IS NOT NULL`);
    await check('the next delivered ticket covers intervening unquoted chat',false,0);
    assert.deepEqual(await pending(),[]);
    await pool.query(`UPDATE dispatch_revision_messages SET quoted_ticket=1 WHERE id='m9'`);
    await check('an explicit follow-up on the previous ticket is independent',true,0);
    assert.deepEqual(await pending(),[1]);
  } finally {
    if (process.env.MYSQL_URL!==previous) await (await getMysqlPool()).end();
    if (previous===undefined) delete process.env.MYSQL_URL; else process.env.MYSQL_URL=previous;
    await root.query('DROP DATABASE IF EXISTS '+db);
    await root.end();
  }
});
