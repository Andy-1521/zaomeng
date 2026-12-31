import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import test from 'node:test';
import {writePsdBuffer} from 'market-ag-psd';
import mysql from 'mysql2/promise';
import {NextRequest} from 'next/server';
import {orderTemplateFile, type TemplateLibrary} from '@/lib/dispatchTemplateLibrary';

const socketPath = process.env.DISPATCH_TEST_MYSQL_SOCKET;
test('private PSD library, concurrent edits and historical order snapshots', {skip:!socketPath}, async t => {
  assert.ok(socketPath?.startsWith('/'));
  const root = await mysql.createConnection({socketPath,user:'root'});
  const database = 'dispatch_library_' + randomUUID().replaceAll('-','');
  Object.assign(process.env, {
    MYSQL_URL:`mysql://root@localhost/${database}?socketPath=${encodeURIComponent(socketPath!)}`,
    AUTH_COOKIE_SECRET:randomUUID(), ALIYUN_OSS_ACCESS_KEY_ID:'fixture', ALIYUN_OSS_ACCESS_KEY_SECRET:'fixture',
    ALIYUN_OSS_REGION:'oss-cn-hangzhou', ALIYUN_OSS_BUCKET:'dispatch-fixture',
  });
  await root.query('CREATE DATABASE ' + database);
  const { getMysqlPool } = await import('@/storage/database/client');
  try {
    await (await import('@/storage/database/init-db')).initializeDatabase();
    const db = await getMysqlPool();
    await db.query(`INSERT INTO users(id,username,password,is_designer) VALUES
      ('buyer','买家','x',0),('other','另一位','x',0),('artist','画师','x',1)`);
    const {createAuthCookieValue} = await import('@/lib/serverAuth');
    const {GET,POST} = await import('./route');
    const {GET:preview} = await import('../route');
    const file = {key:`dispatch-templates/users/buyer/${randomUUID()}.psd`,name:'first.psd'};
    const newer = {key:`dispatch-templates/users/buyer/${randomUUID()}.psd`,name:'second.psd'};
    const reads:string[] = [];
    t.mock.method(globalThis,'fetch',async (url:string)=>{
      const key = new URL(url).pathname.slice(1);
      reads.push(key);
      const width = key===file.key ? 32 : 64;
      const imageData = {width,height:60,data:new Uint8ClampedArray(width*60*4).fill(255)};
      return new Response(new Uint8Array(writePsdBuffer({width,height:60,imageData,children:[{name:'参考',imageData}]})));
    });
    const request = (user:string, body?:unknown, path='library') => {
      const req = new NextRequest('http://localhost/api/dispatch/templates/'+path, {method:body?'POST':'GET',
        headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
      if (user) req.cookies.set('user',createAuthCookieValue({id:user}));
      return req;
    };
    const read = async (id='buyer'):Promise<TemplateLibrary> => (await (await GET(request(id))).json()).data;
    const post = async (version:number,change:unknown,owner='buyer') => POST(request(owner,{version,change}));
    const save = {action:'save',file,label:'原版',makeDefault:true};
    for (const actor of ['','artist']) assert.equal((await GET(request(actor))).status,403);
    assert.equal((await post(0,save,'other')).status,400);
    assert.equal((await post(0,{...save,label:' '})).status,400);
    assert.deepEqual(reads,[]);
    assert.deepEqual((await Promise.all([post(0,save),post(0,save)])).map(r=>r.status).sort(),[200,409]);
    const saved = await read();
    assert.equal(saved.defaultKey,file.key);
    assert.equal(saved.items[0].width,32);
    assert.match(saved.items[0].thumbnail,/^data:image\/webp;base64,/);
    assert.equal((await read('other')).items.length,0);
    assert.equal((await post(0,{action:'remove',key:file.key},'other')).status,404);
    const snapshot = orderTemplateFile(saved.items[0]);
    assert.deepEqual(snapshot,file);
    await db.execute(`INSERT INTO dispatch_orders(id,order_number,user_id,title,source_image_url,material,material_template,delivery_hours,status)
      VALUES ('old','DPold','buyer','旧订单','/photo','自定义',?,24,'completed')`,[JSON.stringify(snapshot)]);
    assert.equal((await post(1,{action:'rename',key:file.key,label:'工厂模板'})).status,200);
    assert.equal((await post(1,{action:'remove',key:file.key})).status,409);
    assert.equal((await post(2,{action:'replace',key:file.key,file:newer})).status,200);
    const replaced = await read();
    assert.equal(replaced.items[0].label,'工厂模板');
    assert.equal(replaced.items[0].width,64);
    assert.equal(replaced.defaultKey,newer.key);
    assert.equal((await post(3,{action:'default',key:null})).status,200);
    assert.equal((await read()).defaultKey,null);
    assert.equal((await post(4,{action:'default',key:newer.key})).status,200);
    assert.equal((await post(5,{action:'remove',key:newer.key})).status,200);
    assert.deepEqual(await read(),{version:6,items:[],defaultKey:null});
    const old = await preview(request('buyer',undefined,'?preview=1&order=old'));
    assert.equal(old.headers.get('X-Canvas-Width'),'32');
    assert.equal(reads.at(-1),file.key);
  } finally {
    await (await getMysqlPool()).end();
    await root.query('DROP DATABASE '+database);
    await root.end();
  }
});
