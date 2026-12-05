// MYSQL_TEST_SOCKET=/path/to/local/mysql.sock node --import tsx scripts/verification/admin-users-db.cjs
const assert = require('node:assert/strict');
const {randomUUID} = require('node:crypto');
const mysql = require('mysql2/promise');
const {NextRequest} = require('next/server');
const socketPath = process.env.MYSQL_TEST_SOCKET;
assert.ok(socketPath?.startsWith('/'), 'Provide a local MySQL test socket');
const schema = 'adminusers_' + randomUUID().replaceAll('-','');
Object.assign(process.env,{MYSQL_URL:'mysql://root@localhost/'+schema+'?socketPath='+encodeURIComponent(socketPath),AUTH_COOKIE_SECRET:randomUUID()});
const {createAuthCookieValue} = require('../../src/lib/serverAuth');
const {getMysqlPool} = require('../../src/storage/database/client');
const {initializeDatabase} = require('../../src/storage/database/init-db');
const {GET:list} = require('../../src/app/api/user/users/route');
const {GET:diamonds,POST:adjustDiamonds} = require('../../src/app/api/admin/diamonds/route');
const {POST:update} = require('../../src/app/api/admin/update-user/route');
const {GET:ledger} = require('../../src/app/api/user/ledger/route');
const request = (actor,path,body) => new NextRequest('http://fixture.invalid'+path,{method: body?'POST':'GET',
  headers:actor?{cookie:'user='+createAuthCookieValue({id:actor,username:actor}),'content-type':'application/json'}:{},
  body:body?JSON.stringify(body):undefined});
async function run(){
  const conn=await mysql.createConnection({socketPath,user:'root'});
  let db;
  try {
    await conn.query('CREATE DATABASE '+mysql.escapeId(schema));
    await initializeDatabase(); db=await getMysqlPool();
    const rows=Array.from({length:1005},(_,i)=>['user-'+i,'测试用户'+i,'account'+i+'@example.test',randomUUID(),100,0,'2026-12-01']);
    rows.push(['admin','管理员','admin@example.test',randomUUID(),100,1,'2026-12-01']);
    rows.push(['target-uid','老账号','special_100%@example.test',randomUUID(),100,0,'2025-12-01']);
    await db.query('INSERT INTO users(id,username,email,password,points,is_admin,created_at) VALUES ?', [rows]);
    await db.query("UPDATE users SET ordinary_cents=1250, vip_cents=305 WHERE id='target-uid'");
    for(const key of ['target-u','老账号','special_100%','100%@example']){
      const response=await list(request('admin','/api/user/users?keyword='+encodeURIComponent(key)));
      const {data,total}=await response.json(); assert.equal(total,1);assert.equal(data[0].id,'target-uid');assert.equal('password' in data[0],false);
      assert.equal(data[0].ordinaryCents,1250);assert.equal(data[0].vipCents,305);assert.equal(data[0].isVip,true);
    }
    const walletPath='/api/admin/diamonds?userId=target-uid';
    const adjust={pocket:'vipCents',expected:305,target:0,requestId:randomUUID()};
    assert.deepEqual((await (await diamonds(request('admin',walletPath))).json()).balance,{ordinaryCents:1250,vipCents:305});
    assert.deepEqual((await (await adjustDiamonds(request('admin',walletPath,adjust))).json()).balance,{ordinaryCents:1250,vipCents:0});
    assert.equal((await adjustDiamonds(request('admin',walletPath,{...adjust,target:300,requestId:randomUUID()}))).status,409);
    const after=(await (await list(request('admin','/api/user/users?keyword=target-uid'))).json()).data[0];
    assert.equal(after.ordinaryCents,1250);assert.equal(after.vipCents,0);assert.equal(after.isVip,false);
    const finalPage=await (await list(request('admin','/api/user/users?page=41'))).json();
    assert.equal(finalPage.total,1007);assert.equal(finalPage.data.length,7);assert.equal(finalPage.data.at(-1).id,'target-uid');
    const body={userId:'target-uid',points:130,expected:100,reason:'测试纠正余额',requestId:randomUUID()};
    const change=(actor,data)=>update(request(actor,'/api/admin/update-user',data));
    assert.equal((await list(request('target-uid','/api/user/users'))).status,403);
    assert.equal((await change(null,body)).status,401);assert.equal((await change('target-uid',body)).status,403);
    assert.equal((await change('admin',{...body,reason:'  '})).status,400);
    const repeated=await Promise.all([change('admin',body),change('admin',body)]);
    for(const response of repeated) assert.deepEqual(await response.json(),{success:true,data:{id:body.userId,points:130}});
    const [audit]=await db.query('SELECT actor_id,reason,before_points,after_points FROM admin_point_adjustments');
    assert.deepEqual(audit,[{actor_id:'admin',reason:body.reason,before_points:100,after_points:130}]);
    const stale=await change('admin',{...body,requestId:randomUUID(),points:140});assert.equal(stale.status,409);assert.equal((await stale.json()).currentPoints,130);
    const decrease={...body,points:90,expected:130,requestId:randomUUID()};assert.equal((await change('admin',decrease)).status,200);
    for(const [filter,amount] of [['income',30],['expense',-40]]){
      const data=(await (await ledger(request('target-uid','/api/user/ledger?wallet=points&filter='+filter))).json()).data;
      assert.equal(data.length,1);assert.equal(data[0].delta,amount);assert.equal(data[0].status,'已调整');
      assert.ok(!JSON.stringify(data).includes(body.reason));
    }
    const avatar=await change('admin',{userId:'target-uid',avatar:'/images/avatar.png'});
    assert.deepEqual(await avatar.json(),{success:true,data:{id:'target-uid',avatar:'/images/avatar.png'}});
    // A downstream ledger failure must roll back both the audit and new balance.
    const collide={...body,requestId:randomUUID(),expected:90,points:91};
    await db.execute("INSERT INTO transactions (id,user_id,order_number,tool_page,description,points,remaining_points) VALUES (?,?,?,'测试','',0,0)",[randomUUID(),'admin','ADJ'+collide.requestId]);
    assert.equal((await change('admin',collide)).status,503);
    const [[state]]=await db.query("SELECT points,(SELECT COUNT(*) FROM admin_point_adjustments) AS audits FROM users WHERE id='target-uid'");
    assert.deepEqual(state,{points:90,audits:2});
    console.log('PASS 1007 users: UID/email/name literal search, last page, auth, atomic credits and deductions, audit, duplicate and stale requests, rollback, public response fields');
  } finally {
    if(db) await db.end();
    await conn.query('DROP DATABASE IF EXISTS '+mysql.escapeId(schema));
    await conn.end();
  }
}
run().catch(error=>{console.error(error);process.exitCode=1});
