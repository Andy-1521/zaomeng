// Run with tsx and a disposable local MySQL socket. Only the object store and unrelated APIs are simulated.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { chromium, expect } from '@playwright/test';
import { NextRequest } from 'next/server';
import { writePsdBuffer } from 'market-ag-psd';
import mysql from 'mysql2/promise';
import OSS from 'ali-oss';
import { mock } from 'node:test';

async function verify() {
  const origin = new URL(process.env.PREVIEW_ORIGIN || 'http://127.0.0.1:5001');
  assert.ok(['localhost','127.0.0.1'].includes(origin.hostname));
  const socketPath = process.env.DISPATCH_TEST_MYSQL_SOCKET;
  assert.ok(socketPath?.startsWith('/'));
  const database = 'dispatch_ui_' + randomUUID().replaceAll('-','');
  const root = await mysql.createConnection({socketPath,user:'root'});
  const out = '.cache/template-library';
  await mkdir(out,{recursive:true});
  const browser = await chromium.launch();
  const files = new Map<string,Buffer>();
  Object.assign(process.env, {
    MYSQL_URL:`mysql://root@localhost/${database}?socketPath=${encodeURIComponent(socketPath!)}`,
    AUTH_COOKIE_SECRET:randomUUID(), ALIYUN_OSS_ACCESS_KEY_ID:'fixture', ALIYUN_OSS_ACCESS_KEY_SECRET:'fixture',
    ALIYUN_OSS_REGION:'oss-cn-hangzhou', ALIYUN_OSS_BUCKET:'dispatch-fixture',
  });
  mock.method(OSS.prototype,'put',async (key:string,bytes:Buffer)=>{files.set(key,bytes);return {};});
  mock.method(globalThis,'fetch',async (url:string)=>{
    const bytes = files.get(new URL(url).pathname.slice(1));
    return bytes ? new Response(new Uint8Array(bytes)) : new Response(null,{status:404});
  });
  const {getMysqlPool} = await import('@/storage/database/client');
  await root.query('CREATE DATABASE '+database);
  try {
    await (await import('@/storage/database/init-db')).initializeDatabase();
    await (await getMysqlPool()).query("INSERT INTO users(id,username,password) VALUES('buyer','测试买家','x')");
    const {createAuthCookieValue} = await import('@/lib/serverAuth');
    const library = await import('@/app/api/dispatch/templates/library/route');
    const templates = await import('@/app/api/dispatch/templates/route');
    const user = {id:'buyer',username:'测试买家',ordinaryCents:2000,vipCents:0};
    const photo = '/assets/phone-case-demo.jpg';
    const sample = (name:string) => {
      const width = name==='初版' ? 120 : 132, height = 240;
      const data = new Uint8ClampedArray(width*height*4).fill(255);
      for (let i=0;i<width*height;i++) {
        if (i%width<8 || i%width>=width-8 || i<width*8 || i>=width*232 || (i%width<60 && i<width*60)) data.set([96,131,187,255],4*i);
      }
      const imageData = {width,height,data};
      return {name:name+'.psd',mimeType:'application/octet-stream',buffer:writePsdBuffer({width,height,imageData,children:[{name,imageData}]})};
    };
    const errors:string[] = [];
    for (const width of [1280,390,320]) {
      const page = await browser.newPage({viewport:{width,height:800},serviceWorkers:'block'});
      const orders: {materialTemplate:unknown}[] = [];
      page.setDefaultTimeout(6000);
      page.on('pageerror',err=>errors.push(err.message));
      await page.route('**/api/**',async route=>{
        const request = route.request();
        const path = new URL(request.url()).pathname;
        const send = (data:unknown) => route.fulfill({json:{success:true,data}});
        if (path==='/api/user/profile'||path==='/api/auth/refresh') return send(user);
        if (path==='/api/upload/file') return send({url:photo});
        if (path==='/api/dispatch/orders' && request.method()==='POST') {
          orders.push(request.postDataJSON());
          return send({});
        }
        if (path==='/api/plugin/captured-images') return route.fulfill({json:{success:true,pagination:{total:1,hasMore:false},
          data:[{id:'1',imageUrl:photo,createdAt:new Date().toISOString()}]}});
        if (path==='/api/dispatch/orders/batch') {
          assert.equal(request.postDataJSON().action,'check');
          return route.fulfill({json:{success:true,duplicates:[-1],previous:[false]}});
        }
        if (path.startsWith('/api/dispatch/templates')) {
          const body = request.postDataBuffer();
          const req = new NextRequest(request.url(), {method:request.method(),headers:request.headers(),body:body && new Uint8Array(body)});
          req.cookies.set('user',createAuthCookieValue({id:user.id}));
          const api = path.endsWith('/library') ? library : templates;
          const res = await (request.method()==='GET' ? api.GET(req) : api.POST(req));
          return route.fulfill({status:res.status,headers:Object.fromEntries(res.headers),body:Buffer.from(await res.arrayBuffer())});
        }
        if (request.method()==='POST') errors.push('unexpected POST '+path);
        return send([]);
      });
      const button = (name:string) => page.getByRole('button',{name,exact:true});
      const shot = async (name:string) => {
        assert.ok(await page.evaluate(()=>Array.from(document.querySelectorAll('dialog[open],dialog[open] fieldset')).every(d=>d.scrollWidth<=d.clientWidth+1)));
        await page.screenshot({path:`${out}/${name}-${width}.png`});
      };
      const url = new URL('/dispatch?view=mine',origin).href;
      await page.goto(url);
      await button('发布需求').click();
      const hint = page.getByText('上传自己的 PSD 模板，保存后可重复使用。',{exact:true});
      if (width===1280) {
        await expect(hint).toBeVisible();
        await expect(page.getByText('上传模板',{exact:true})).toBeVisible();
        await shot('first');
        await page.getByLabel('上传 PSD 模板',{exact:true}).setInputFiles(sample('初版'));
        await expect(button('保存为我的模板')).toBeEnabled();
        await expect(button('保存为我的模板')).toHaveText('保存模板');
        await expect(hint).toHaveCount(0);
        await shot('upload');
        await button('保存为我的模板').click();
        await page.getByLabel('模板名称').fill('A厂 · 菲林壳');
        await page.getByLabel('设为默认模板').check();
        await shot('save');
        await button('保存').click();
        await expect(page.getByText('A厂 · 菲林壳',{exact:true})).toBeVisible();
        await page.reload();
      }
      const name = width===320 ? 'B厂 · 镂空壳' : 'A厂 · 菲林壳';
      await expect(button('预览客户模板 · '+name)).toBeEnabled();
      await shot('default');
      await button('恢复通用模板').click();
      await expect(hint).toHaveCount(0);
      await button('我的模板').click();
      await button('管理模板 '+name).click();
      await shot('manage');
      await button('使用模板 '+name).click();
      await expect(button('预览客户模板 · '+name)).toBeEnabled();
      await page.getByLabel('选择彩绘主图文件').setInputFiles('public/assets/phone-case-demo.jpg');
      await page.getByRole('button',{name:/^确认下单/}).click();
      await expect(page.getByRole('dialog',{name:'发布临摹需求'})).toHaveCount(0);
      assert.deepEqual(orders[0].materialTemplate, {key:[...files.keys()].at(-1),name:width===320?'新版.psd':'初版.psd'});
      await page.goto(url+'&batch=1');
      await button('选择原图 1').click();
      await button('下一步').click();
      await expect(button('预览客户模板 · '+name)).toBeEnabled();
      await shot('batch');
      await button('我的模板').click();
      await button('管理模板 '+name).click();
      if (width===390) {
        assert.equal(files.size,1);
        await button('重命名').click();
        await page.getByLabel('模板名称').fill('B厂 · 镂空壳');
        await button('保存').click();
        await button('管理模板 B厂 · 镂空壳').click();
        await button('替换文件').click();
        await page.getByLabel('选择替换文件').setInputFiles(sample('新版'));
        await expect(button('确认替换')).toBeEnabled();
        await shot('replace');
        await button('确认替换').click();
        await expect(page.getByText('132 × 240',{exact:false})).toBeVisible();
        await button('关闭我的模板').click();
        await button('预览客户模板 · B厂 · 镂空壳').click();
        await expect(page.getByText('132 × 240')).toBeVisible();
      } else if (width===320) {
        await button('取消默认 '+name).click();
        await expect(button('设为默认 '+name)).toBeEnabled();
        await button('移除').click();
        await button('确认移除').click();
        await expect(button('保存为我的模板')).toBeEnabled();
        await expect(button('保存为我的模板')).toHaveText('保存模板');
        await shot('upload');
        await page.goto(url);
        await button('发布需求').click();
        await expect(hint).toBeVisible();
        await shot('first');
        await expect(page.getByRole('radio',{name:'非全屏图'})).toBeChecked();
        await expect(button('我的模板')).toHaveCount(0);
        assert.equal(files.size,2);
      }
      await page.close();
      assert.deepEqual(errors,[]);
      console.log(width,'PASS');
    }
  } finally {
    await browser.close();
    await (await getMysqlPool()).end();
    await root.query('DROP DATABASE '+database);
    await root.end();
    mock.restoreAll();
  }
}
void verify();
