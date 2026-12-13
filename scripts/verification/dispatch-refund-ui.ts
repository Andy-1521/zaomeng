import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdir} from 'node:fs/promises';
import {join} from 'node:path';
import {chromium,expect} from '@playwright/test';
import mysql from 'mysql2/promise';
import {NextRequest} from 'next/server';
import {getMysqlPool} from '@/storage/database/client';
import {initializeDatabase} from '@/storage/database/init-db';
import {createAuthCookieValue} from '@/lib/serverAuth';
import {GET as orders} from '@/app/api/dispatch/orders/route';
import {POST as cancel} from '@/app/api/dispatch/orders/[id]/cancel/route';

async function run() {
  const socketPath = process.env.DISPATCH_TEST_MYSQL_SOCKET;
  const dir=process.env.AUDIT_DIR || '.cache/refund-ui';
  const origin=new URL(process.env.PREVIEW_ORIGIN || 'http://localhost:5001');
  assert.ok(socketPath && ['localhost','127.0.0.1'].includes(origin.hostname));
  const database='refund_ui_'+randomUUID().replaceAll('-','');
  const root=await mysql.createConnection({socketPath,user:'root'});
  await root.query(`CREATE DATABASE ${database} CHARACTER SET utf8mb4`);
  process.env.MYSQL_URL=`mysql://root@localhost/${database}?socketPath=${encodeURIComponent(socketPath)}`;
  const browser=await chromium.launch();
  try {
    await mkdir(dir,{recursive:true}); await initializeDatabase();
    const pool=await getMysqlPool();
    await pool.query("INSERT INTO users(id,username,password,is_reviewer) VALUES ('buyer','买家','test',0),('reviewer','审核员','test',1)");
    for (const width of [1080,390]) {
      const id=randomUUID();
      await pool.query("INSERT INTO dispatch_orders(id,order_number,user_id,reviewer_id,title,source_image_url,material,delivery_hours,status,designer_name) VALUES (?,?,'buyer','reviewer','手机壳彩绘','/assets/phone-case-demo.jpg','透明壳',24,'in_progress','制作画师')",[id,'DP'+id]);
      for(const staff of [false,true]) {
        const actorId=staff?'reviewer':'buyer';
        const context=await browser.newContext({viewport:{width,height:840},isMobile:width===390});
        const page=await context.newPage();
        const errors:string[]=[]; page.on('pageerror',e=>errors.push(e.message));
        await context.route('**/api/**',async route=>{
          const {pathname}=new URL(route.request().url());
          if (pathname==='/api/dispatch/orders' || pathname.endsWith('/cancel')) {
            const req=new NextRequest(route.request().url(),{method:route.request().method(),body:route.request().postData()});
            req.cookies.set('user',createAuthCookieValue({id:actorId}));
            const result=pathname.endsWith('/cancel')?await cancel(req,{params:Promise.resolve({id})}):await orders(req);
            return route.fulfill({status:result.status,contentType:'application/json',body:await result.text()});
          }
          const data=pathname==='/api/user/profile'||pathname==='/api/auth/refresh'?{id:actorId,username:staff?'审核员':'买家',isReviewer:staff}:pathname==='/api/notifications'?{items:[]}:[];
          return route.fulfill({json:{success:true,data}});
        });
        await page.goto(new URL(`/dispatch?view=${staff?'hall':'mine'}&order=${id}`,origin).href);
        const panel=page.getByRole('region',{name:'订单取消'});
        const label=staff?'同意取消并退款':'申请取消订单';
        await panel.getByRole('button',{name:label,exact:true}).click({timeout:15000});
        await panel.getByRole('textbox').fill(staff?'已确认买家需求，原路退回钻石。':'需要更换手机型号，请取消本单。');
        await panel.scrollIntoViewIfNeeded();
        const bounds=await panel.boundingBox(); assert.ok(bounds && bounds.x>=0 && bounds.x+bounds.width<=width+1);
        await page.screenshot({path:join(dir,`退款-${staff?'审核':'申请'}-${width}.png`)});
        const posted=page.waitForResponse(r=>r.url().endsWith('/cancel') && r.request().method()==='POST');
        await panel.getByRole('button',{name:'确认'+label}).click();assert.equal((await posted).status(),200);
        if (!staff) await expect(panel.getByText('已申请取消',{exact:true})).toBeVisible();
        assert.deepEqual(errors,[]);await context.close();
      }
    }
  } finally { await browser.close();await (await getMysqlPool()).end();await root.query(`DROP DATABASE ${database}`);await root.end(); }
}
run().catch(err=>{console.error(err);process.exitCode=1;});
