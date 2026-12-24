import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import mysql from 'mysql2/promise';
import { NextRequest } from 'next/server';
import { POST as submit } from '@/app/api/dispatch/orders/[id]/market-submission/route';
import { GET as listings, PATCH as review } from '@/app/api/market/listings/route';
import { GET as marketDownload } from '@/app/api/market/download/route';
import { createAuthCookieValue } from '@/lib/serverAuth';
import { marketManager } from './marketManager';
import { getMysqlPool } from './client';
import { initializeDatabase } from './init-db';
import { dispatchOrderManager } from './dispatchOrderManager';
import { dispatchAutomation } from './dispatchAutomation';

const socketPath = process.env.DISPATCH_TEST_MYSQL_SOCKET;
test('submitted dispatch files stay private until receipt and current-version market approval', { skip: !socketPath }, async () => {
  const db = 'dispatch_market_' + randomUUID().replaceAll('-', '');
  const root = await mysql.createConnection({ socketPath, user: 'root' });
  const original = process.env.MYSQL_URL;
  const request = (user: string | null, path: string, method = 'GET', body?: object) => {
    const req = new NextRequest('https://example.test' + path, { method, body: body && JSON.stringify(body) });
    if (user) req.cookies.set('user', createAuthCookieValue({ id: user }));
    return req;
  };
  const send = (id: string, version = 0, user = 'artist') => submit(request(user, '/submit', 'POST', {
    deliveryVersion: version, title: '最终交付图案', priceCents: 320, sellerId: 'buyer', sourceImageUrl: 'spoof', status: 'approved',
  }), { params: Promise.resolve({ id }) });
  const approve = (id: string, user = 'admin') => review(request(user, '/api/market/listings', 'PATCH', { id, status: 'approved' }));
  try {
    await root.query('CREATE DATABASE ' + db);
    process.env.MYSQL_URL = 'mysql://root@localhost/' + db + '?socketPath=' + encodeURIComponent(socketPath!);
    await initializeDatabase();
    const pool = await getMysqlPool();
    await pool.query("INSERT INTO users(id,username,password,is_designer,is_admin,ordinary_cents) VALUES ('artist','画师','x',1,0,0),('buyer','买家','x',0,0,0),('admin','管理员','x',0,1,0),('other','路人','x',0,0,1000)");
    await pool.query(`INSERT INTO dispatch_orders(id,order_number,user_id,title,source_image_url,material,delivery_hours,status,designer_user_id,designer_name,source_file_key,comparison_image_url)
      VALUES ('manual','DP1','buyer','手工交付','secret-input','透明',24,'delivered','artist','画师',NULL,'https://example.test/delivered.png'),
      ('psd','DP2','buyer','旧版 PSD','secret-input','透明',24,'completed',NULL,'画师','dispatch-source/artist/manual.psd',NULL)`);
    assert.equal((await send('manual', 0, 'buyer')).status, 403);
    assert.equal((await send('manual', 2)).status, 409);
    const retries = await Promise.all([send('manual'), send('manual')]);
    for (const response of retries) assert.equal(response.status, 200);
    const [a, b] = await Promise.all(retries.map(res => res.json()));
    assert.equal(a.data.id, b.data.id);
    const first = a.data.id;
    assert.equal((await marketManager.getItemById(first))?.sourceImageUrl, 'https://example.test/delivered.png');
    assert.equal((await approve(first, 'artist')).status, 403);
    assert.equal((await approve(first)).status, 409);
    assert.equal((await (await listings(request(null, '/api/market/listings'))).json()).data.length, 0);
    assert.equal((await marketDownload(request('other','/api/market/download?itemId=' + first))).status, 403);

    const job = randomUUID();
    const effectKey = 'dispatch-review/' + job + '/effect-' + randomUUID() + '.png';
    const psdKey = 'dispatch-review/' + job + '/psd-' + randomUUID() + '.psd';
    await pool.query(`INSERT INTO dispatch_revision_messages(id,order_id,sender_id,sender_role,message_text,attachments,created_at)
      VALUES (UUID(),'manual','buyer','buyer','请改色',JSON_ARRAY(),NOW())`);
    await pool.query(`INSERT INTO dispatch_automation_jobs(id,order_id,status,version,attempt,revision_note,effect_key,psd_key,updated_at)
      VALUES (?,'manual','review',2,1,'请改色',?,?,NOW())`,[job,effectKey,psdKey]);
    await pool.query(`INSERT INTO dispatch_automation_drafts(job_id,review_version,source,effect_key,psd_key)
      VALUES (?,2,'automation',?,?)`, [job,effectKey,psdKey]);
    await dispatchAutomation.decide(job, 2, 'approve', undefined, undefined, 'admin');
    assert.equal((await marketManager.getItemById(first))?.status,'rejected');
    assert.equal((await send('manual', 0)).status,409);
    const current = (await (await send('manual', 1)).json()).data.id;
    assert.equal((await approve(current)).status,409);
    assert.ok(await dispatchOrderManager.confirm('manual','buyer',1));
    const preserved = await marketManager.getItemById(current);
    assert.equal(preserved?.priceCents, 320);
    assert.equal(preserved?.title, '最终交付图案');
    assert.equal((await approve(first)).status,409);
    assert.equal((await approve(current)).status,200);
    const publicItems = (await (await listings(request(null, '/api/market/listings'))).json()).data;
    assert.equal(publicItems.length,1);
    assert.equal(publicItems[0].isMine,false);
    assert.ok(!('sellerId' in publicItems[0]));
    assert.ok(!JSON.stringify(publicItems).includes('dispatch-review'));
    const item = await marketManager.getItemById(current);
    assert.equal(item?.sourceImageUrl, 'dispatch-market-file:' + effectKey);
    assert.equal(item?.psdUrl, 'dispatch-market-file:' + psdKey);
    await marketManager.purchaseItem(current,'other',320);
    const [[seller]] = await pool.query<mysql.RowDataPacket[]>("SELECT ordinary_cents FROM users WHERE id='artist'");
    assert.equal(Number(seller.ordinary_cents),256);
    await pool.query(`INSERT INTO dispatch_orders(id,order_number,user_id,title,source_image_url,material,delivery_hours,status,designer_user_id,designer_name,source_file_key,comparison_image_url)
      VALUES ('receipt','DP3','buyer','收货自动待审','secret-input','透明',24,'delivered','artist','画师','dispatch-source/artist/receipt.psd','https://example.test/receipt.png')`);
    assert.equal(await dispatchOrderManager.confirm('receipt','buyer',1), null);
    const confirmations = await Promise.all([dispatchOrderManager.confirm('receipt','buyer',0), dispatchOrderManager.confirm('receipt','buyer',0)]);
    assert.equal(confirmations.filter(Boolean).length, 1);
    const [queued] = await pool.query<mysql.RowDataPacket[]>("SELECT * FROM market_items WHERE dispatch_order_id='receipt'");
    assert.equal(queued.length, 1);
    assert.equal(queued[0].status, 'pending');
    assert.equal(queued[0].seller_id, 'artist');
    assert.equal(queued[0].dispatch_delivery_version, 0);
    assert.equal(queued[0].title, '收货自动待审');
    assert.equal(queued[0].price_cents, 150);
    assert.equal(queued[0].source_image_url, 'https://example.test/receipt.png');
    assert.equal(queued[0].psd_url, 'dispatch-market-file:dispatch-source/artist/receipt.psd');
    const publicBeforeApproval = (await (await listings(request(null, '/api/market/listings'))).json()).data;
    assert.ok(!publicBeforeApproval.some((listing:{id:string}) => listing.id === queued[0].id));
    assert.equal((await approve(queued[0].id)).status, 200);
    await pool.query(`INSERT INTO dispatch_orders(id,order_number,user_id,title,source_image_url,material,delivery_hours,status,designer_user_id,comparison_image_url,allow_market_listing)
      VALUES ('private','DP4','buyer','仅交付','input','透明',24,'delivered','artist','https://example.test/private.png',0)`);
    assert.equal((await send('private')).status,403);
    assert.ok(await dispatchOrderManager.confirm('private','buyer',0));
    assert.equal((await send('private')).status,403);
    const [privateListings] = await pool.query<mysql.RowDataPacket[]>("SELECT id FROM market_items WHERE dispatch_order_id='private'");
    assert.deepEqual(privateListings,[]);
    await pool.query(`INSERT INTO dispatch_orders(id,order_number,user_id,title,source_image_url,material,material_template,delivery_hours,status,designer_user_id,source_file_key,comparison_image_url)
      VALUES ('image-only','DP5','buyer','只交成稿','input','通用',JSON_OBJECT('imageOnly',TRUE),24,'delivered','artist','dispatch-source/artist/stale.psd','https://example.test/image-only.png')`);
    assert.ok(await dispatchOrderManager.confirm('image-only','buyer',0));
    const [imageOnly] = await pool.query<mysql.RowDataPacket[]>("SELECT source_image_url,psd_url,psd_file_name FROM market_items WHERE dispatch_order_id='image-only'");
    assert.deepEqual(imageOnly,[{source_image_url:'https://example.test/image-only.png',psd_url:null,psd_file_name:null}]);
    const psdItem = (await (await send('psd')).json()).data.id;
    assert.equal((await marketManager.getItemById(psdItem))?.sourceImageUrl,'dispatch-market-composite:dispatch-source/artist/manual.psd');
    assert.equal((await approve(psdItem)).status,200);
    const authorized = await marketDownload(request('artist','/api/market/download?itemId=' + psdItem));
    assert.equal(authorized.status,200);
    assert.match((await authorized.json()).data.url,/file=1/);
  } finally {
    await (await getMysqlPool()).end();
    if (original === undefined) delete process.env.MYSQL_URL; else process.env.MYSQL_URL = original;
    await root.query('DROP DATABASE IF EXISTS ' + db);
    await root.end();
  }
});
