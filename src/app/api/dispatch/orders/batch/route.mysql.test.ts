import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import test from 'node:test';
import { NextRequest } from 'next/server';
import mysql from 'mysql2/promise';
import OSS from 'ali-oss';
import { quoteBatch } from '@/lib/dispatchBatch';

test('batch quotes consume VIP diamonds one order at a time and preserve the privacy surcharge', () => {
  assert.deepEqual(quoteBatch(3,24,false,{ordinaryCents:880,vipCents:391}),{amounts:[391,440,440],total:1271,affordable:true});
  assert.equal(quoteBatch(3,24,false,{ordinaryCents:879,vipCents:391}).affordable,false);
  assert.equal(quoteBatch(2,3,true,{ordinaryCents:1180,vipCents:0}).total,1180);
});

const socketPath = process.env.DISPATCH_TEST_MYSQL_SOCKET;
test('gallery batch checks, concurrent replays, rollback, duplicate orders and independent cancellation', {skip:!socketPath}, async t => {
  const database = 'batch_'+randomUUID().replaceAll('-','');
  const root = await mysql.createConnection({socketPath,user:'root'});
  await root.query(`CREATE DATABASE ${database}`);
  Object.assign(process.env, {
    MYSQL_URL:`mysql://root@localhost/${database}?socketPath=${encodeURIComponent(socketPath!)}`,
    AUTH_COOKIE_SECRET:randomUUID(), ALIYUN_OSS_ACCESS_KEY_ID:'fixture', ALIYUN_OSS_ACCESS_KEY_SECRET:'fixture',
    ALIYUN_OSS_REGION:'oss-cn-hangzhou', ALIYUN_OSS_BUCKET:'dispatch-fixture',
  });
  t.mock.method(OSS.prototype as unknown as {head:(name:string)=>Promise<unknown>}, 'head', async (key:string) => {
    if (key === 'missing.jpg') throw new Error('NoSuchKey');
    return {res:{headers:{etag:key==='3.jpg'?'2.jpg':key}}};
  });
  const {getMysqlPool} = await import('@/storage/database/client');
  try {
    await (await import('@/storage/database/init-db')).initializeDatabase();
    const pool = await getMysqlPool();
    const {POST} = await import('./route');
    const {createAuthCookieValue} = await import('@/lib/serverAuth');
    const {dispatchOrderManager} = await import('@/storage/database/dispatchOrderManager');
    await pool.query(`INSERT INTO users(id,username,password,ordinary_cents,vip_cents) VALUES ('buyer','买家','fixture',879,391),('other','其他','fixture',5000,0)`);
    for (const i of [1,2,3,4,5]) await pool.query(`INSERT INTO captured_images(id,user_id,image_url) VALUES (?,'buyer',?)`,[String(i),`https://dispatch-fixture.oss-cn-hangzhou.aliyuncs.com/${i}.jpg`]);
    const send = (body:object, id='buyer') => {
      const request = new NextRequest('http://localhost/api/dispatch/orders/batch',{method:'POST',body:JSON.stringify(body)});
      if (id) request.cookies.set('user',createAuthCookieValue({id}));
      return POST(request);
    };
    const items = [1,2,4].map((i,k)=>({id:String(i),title:'素材'+i,note:'备注'+i,hollow:i!==2,expectedCents:k?440:391,repeat:false}));
    const body = {action:'publish',requestId:randomUUID(),material:'通用',deliveryHours:24,allowMarketListing:false,total:1271,items};
    const materialTemplate = {key:`dispatch-templates/users/buyer/${randomUUID()}.psd`,name:'四区定制.psd'};
    const custom = {...body,material:'自定义',materialTemplate};
    for (const bad of [undefined,{none:true},{...materialTemplate,key:materialTemplate.key.replace('buyer','other')}]) {
      assert.equal((await send({...custom,materialTemplate:bad})).status,400);
    }
    assert.equal((await send({...body,materialTemplate})).status,400);
    const check = {action:'check',items:[{id:'1'},{id:'2'},{id:'3'}]};
    assert.deepEqual(await (await send(check)).json(),{duplicates:[-1,-1,1],previous:[false,false,false]});
    assert.equal((await send(body,'')).status,401);
    assert.equal((await send(body,'other')).status,400);
    assert.equal((await send({...body,total:1})).status,400);
    assert.equal((await send({...body,items:Array(21).fill(items[0])})).status,400);
    assert.equal((await send(body)).status,400);
    async function counts() {
      const [[result]] = await pool.query<mysql.RowDataPacket[]>(`SELECT ordinary_cents, vip_cents, (SELECT COUNT(*) FROM dispatch_orders) orders, (SELECT COUNT(*) FROM diamond_entries) entries FROM users WHERE id='buyer'`);
      return [result.ordinary_cents,result.vip_cents,result.orders,result.entries];
    }
    assert.deepEqual(await counts(),[879,391,0,0]);
    await pool.query(`UPDATE users SET ordinary_cents=880 WHERE id='buyer'`);
    const stale = {...body,total:1571,items:items.map(item=>({...item,expectedCents:item.expectedCents+100}))};
    assert.equal((await send(stale)).status,400);
    assert.deepEqual(await counts(),[880,391,0,0]);
    const responses = await Promise.all(Array.from({length:5},()=>send(custom)));
    assert.deepEqual(responses.map(r=>r.status),[200,200,200,200,200]);
    assert.deepEqual(await counts(),[0,0,3,3]);
    assert.deepEqual((await (await send(check)).json()).previous,[true,true,true]);
    const recaptured = {action:'check',items:[{id:'3'},{id:'5'}]};
    assert.deepEqual((await (await send(recaptured)).json()).previous,[true,false]);
    assert.equal((await send({...body,material:'全屏图'})).status,400);
    const [orders] = await pool.query<mysql.RowDataPacket[]>('SELECT * FROM dispatch_orders ORDER BY order_number');
    for (const row of orders) {
      assert.equal(row.custom_material,materialTemplate.name);
      assert.deepEqual(typeof row.material_template==='string' ? JSON.parse(row.material_template) : row.material_template,materialTemplate);
    }
    assert.deepEqual(orders.map(o=>[o.title,o.note,o.hollow,o.allow_market_listing,o.source_image_url.slice(-5)]),items.map(i=>[i.title,i.note,Number(i.hollow),0,i.id+'.jpg']));
    await dispatchOrderManager.cancel(orders[0].id,'buyer');
    assert.deepEqual((await (await send(check)).json()).previous,[false,true,true]);
    assert.deepEqual(await counts(),[0,391,3,4]);
    await pool.query(`UPDATE users SET ordinary_cents=5000 WHERE id='buyer'`);
    assert.equal((await send({...body,requestId:randomUUID()})).status,400);
    assert.equal((await send({...body,requestId:randomUUID(),items:items.map((item,i)=>({...item,repeat:i===1}))})).status,400);
    const fresh = {...body,items:[{...items[0],id:'5'}],total:391};
    const tabs = await Promise.all([1,2].map(()=>send({...fresh,requestId:randomUUID()})));
    assert.deepEqual(tabs.map(r=>r.status).sort(),[200,400]);
    assert.deepEqual(await counts(),[5000,0,4,5]);
    await pool.query(`UPDATE dispatch_orders SET source_image_url='https://dispatch-fixture.oss-cn-hangzhou.aliyuncs.com/missing.jpg' WHERE id=?`, [orders[2].id]);
    assert.deepEqual(await (await send(check)).json(),{duplicates:[-1,-1,1],previous:[false,true,true],historyIncomplete:true});
    assert.deepEqual(await counts(),[5000,0,4,5]);
    const imageOnlyBatch = {...body, requestId:randomUUID(), materialTemplate:{imageOnly:true}, total:880,
      items:[{...items[0],expectedCents:440},{...items[1],repeat:true}]};
    assert.equal((await send(imageOnlyBatch)).status,200);
    assert.equal((await send(imageOnlyBatch)).status,200);
    assert.deepEqual(await counts(),[4120,0,6,7]);
    const [flat] = await pool.query<mysql.RowDataPacket[]>("SELECT id FROM dispatch_orders WHERE JSON_EXTRACT(material_template, '$.imageOnly') = TRUE");
    assert.equal(flat.length,2);
  } finally {
    await (await getMysqlPool()).end();
    await root.query(`DROP DATABASE ${database}`);
    await root.end();
  }
});
