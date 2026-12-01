import assert from 'node:assert/strict';
import test from 'node:test';
import mysql from 'mysql2/promise';
import { drizzle } from 'drizzle-orm/mysql2';
import * as schema from './shared/schema';
import { queryAdminSupportQueue } from './supportTicketManager';

const socketPath = process.env.SUPPORT_TEST_MYSQL_SOCKET;
test('MySQL feedback queue counts unfiltered tickets, excludes dispatch after-sale and pages active urgent work first', {skip:!socketPath},async()=>{
  const conn=await mysql.createConnection({socketPath,user:'root',database:'wallet_validation'});
  try {
    await conn.query("CREATE TEMPORARY TABLE dispatch_orders (user_id varchar(36),order_number varchar(50)) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci");
    const [definition] = await conn.query<mysql.RowDataPacket[]>("SHOW CREATE TABLE wallet_validation.support_tickets");
    await conn.query(String(definition[0]["Create Table"]).replace("CREATE TABLE", "CREATE TEMPORARY TABLE"));
    if (!String(definition[0]["Create Table"]).includes("`attachments`")) await conn.query("ALTER TABLE support_tickets ADD COLUMN attachments JSON NULL");
    await conn.query("INSERT INTO dispatch_orders VALUES ('buyer','DP1')");
    const rows=Array.from({length:206},(_,i)=>[String(i).padStart(4,'0'),'buyer','other','case '+i,'detail',i===0?'urgent':'normal',i===1?'resolved':'pending',i===205?'DP1':null,i===205?'/dispatch':'/support',i===0?'2020-01-01':'2026-01-01']);
    await conn.query('INSERT INTO support_tickets(id,user_id,type,title,description,priority,status,related_order_number,page_url,created_at) VALUES ?', [rows]);
    const db = drizzle(conn,{ schema,mode:'default' });
    const options={status:'pending' as const, priority:'all' as const,type:'all' as const,keyword:'',page:1,pageSize:20};
    const first=await queryAdminSupportQueue(db,options);
    assert.equal(first.counts.all,205);
    assert.equal(first.counts.urgent,1);
    assert.equal(first.counts.resolved,1);
    assert.equal(first.total,204);
    assert.equal(first.data[0].id,'0000');
    const last=await queryAdminSupportQueue(db,{...options,page:200});
    assert.equal(last.page,11);
    assert.equal(last.data.length,4);
    const match=await queryAdminSupportQueue(db,{...options,keyword:'case 204'});
    assert.equal(match.total,1);
    assert.equal(match.counts.pending,204);
    await conn.query("UPDATE support_tickets SET status='resolved' WHERE id='0000'");
    const updated=await queryAdminSupportQueue(db,{...options,priority:'urgent'});
    assert.equal(updated.total,0);
    assert.equal(updated.counts.resolved,2);
  } catch (error) { throw (error as Error).cause || error; } finally { await conn.end(); }
});
