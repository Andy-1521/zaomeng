// Local fixtures only. Exercise the real form and ticket controls without charging a wallet.
import { chromium, expect } from '@playwright/test';
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';

const origin = new URL(process.env.PREVIEW_ORIGIN || 'http://127.0.0.1:5001');
assert.ok(['localhost','127.0.0.1'].includes(origin.hostname));
const out = process.env.SCREENSHOT_DIR || '.cache/dispatch-buyer-ui';
await mkdir(out,{recursive:true});
const browser = await chromium.launch();
try {
  for (const width of [1280,390]) {
    const context = await browser.newContext({viewport:{width,height:844},serviceWorkers:'block'});
    const page = await context.newPage();
    const errors = [], sent = [], orders = [];
    let uploadCount = 0;
    page.on('pageerror',e => errors.push(e.message));
    const user = {id:'buyer',username:'测试买家',ordinaryCents:2000,vipCents:0};
    const now = new Date().toISOString();
    const photo = '/assets/phone-case-demo.jpg';
    const order = {id:'sample',orderNumber:'DPsample',title:'彩绘印花',material:'透明壳',userId:user.id,
      createdAt:now,deliveredAt:now,status:'delivered',sourceImageUrl:photo,comparisonImageUrl:photo,
      designerName:'测试画师',deliveryHours:24,hasSourceFile:true,hasAfterSale:false,hasOpenTickets:false};
    const alert = {id:'demo',key:'demo',orderId:order.id,kind:'dispatch',alertType:'delivery-ready',title:order.title,
      actionLabel:'查看交付',actionable:true,read:false,createdAt:now,href:'/dispatch?order=sample'};
    const messages = [{id:'prior',beforeDelivery:true,role:'buyer',isOwn:true,sender:{name:user.username},text:'保留底色',createdAt:now,attachments:[]}];
    await context.route('**/api/**',async route => {
      const request = route.request(), path = new URL(request.url()).pathname;
      const reply = data => route.fulfill({json:{success:true,data}});
      if (path === '/api/user/profile' || path === '/api/auth/refresh') return reply(user);
      if (path === '/api/notifications') return reply({items:[alert],userId:user.id});
      if (path === '/api/dispatch/orders' && request.method()==='GET') return reply([order]);
      if (path === '/api/dispatch/orders' && request.method()==='POST') {
        orders.push(request.postDataJSON()); return reply({});
      }
      if (path === '/api/upload/file') return reply({url:photo});
      if (path === '/api/dispatch/templates' && request.method()==='POST') {
        uploadCount++;
        return route.fulfill({json:{success:true,key:`dispatch-templates/users/buyer/test-${uploadCount}.psd`,name:uploadCount===3?'四区定制.psd':'图层参考.psd'}});
      }
      if (path === '/api/dispatch/orders/sample/revision') {
        if (request.method()==='POST') {
          const body = request.postDataJSON();
          sent.push(body);
          const ticketNo = body.newTicket ? sent.filter(s=>s.newTicket).length : undefined;
          messages.push({...messages[0],id:'msg'+sent.length,beforeDelivery:false,text:body.description,ticketNo,ticketState:'open',ticketDelivery:0});
          order.hasAfterSale = order.hasOpenTickets = true;
        }
        return reply({canSend:true,canApply:true,canHandle:false,messages,timeline:[
          {kind:'message',id:'prior',version:null},{kind:'delivery',version:0,at:now,image:photo},
          ...messages.slice(1).map(m=>({kind:'message',id:m.id,version:0}))]});
      }
      if (request.method()!=='GET') errors.push(request.method()+' '+path);
      return reply([]);
    });
    const button = name => page.getByRole('button',{name,exact:true});
    const capture = async name => {
      assert.ok(await page.evaluate(()=>[document.documentElement,...document.querySelectorAll('dialog[open]')].every(el=>el.scrollWidth<=el.clientWidth+1)));
      await page.screenshot({path:`${out}/${name}-${width}.png`});
    };
    await page.goto(new URL('/dispatch',origin).href);
    const reminder = page.getByRole('complementary',{name:'订单提醒'});
    await expect(reminder).toBeVisible();
    await expect(page.getByRole('tablist',{name:'派单视图'})).toHaveCount(0);
    const publish = button('发布需求');
    assert.ok((await reminder.boundingBox()).y >= (await publish.boundingBox()).y + (await publish.boundingBox()).height);
    await capture('订单');
    await publish.click();
    await expect(button('确认发布，实付 4.9 钻')).toHaveText(/确认发布/);
    const listing=page.getByRole('checkbox',{name:/允许平台使用成品/});
    await expect(listing).toBeChecked();
    const format=page.getByRole('combobox',{name:'PSD 模板'});
    await expect(format).toHaveValue('通用');
    await expect(format.locator('option')).toHaveText(['通用','全屏图（菲林壳）','自定义']);
    await button('查看成品使用范围').click();
    await expect(page.getByRole('tooltip')).toContainText('展示、出售');
    await page.getByPlaceholder('例如：海浪蓝鲸').fill('彩绘样稿');
    await page.getByLabel('选择彩绘主图文件').setInputFiles('public/assets/phone-case-demo.jpg');
    await page.getByRole('checkbox',{name:'镂空'}).check();
    await expect(page.getByLabel('镂空位置')).toHaveCount(0);
    await capture('默认下单');
    await format.click();await capture('模板选项');await page.keyboard.press('Escape');
    await format.selectOption('全屏图');
    await page.getByText('查看或上传 PSD 模板').click();
    await expect(page.getByText('全屏图模板.psd',{exact:true})).toBeVisible();
    await page.getByLabel('上传 PSD 模板',{exact:true}).setInputFiles({name:'custom.psd',mimeType:'image/vnd.adobe.photoshop',buffer:Buffer.from('test')});
    await expect(page.getByText('图层参考.psd',{exact:true})).toBeVisible();
    await format.selectOption('自定义');
    await page.getByLabel('自定义模板名称').fill('我的尺寸');
    await capture('自定义');
    await format.selectOption('通用');
    await expect(page.getByText('图层参考.psd',{exact:true})).toBeVisible();
    await button('恢复默认模板').click();
    await expect(page.getByText('通用模板.psd',{exact:true})).toBeVisible();
    await page.getByText('查看或上传 PSD 模板').click();
    await listing.uncheck();
    await expect(button('确认发布，实付 5.4 钻')).toBeVisible();
    await capture('下单');
    await button('确认发布，实付 5.4 钻').click();
    await expect.poll(()=>orders.length).toBe(1);
    assert.equal(orders[0].hollow,true); assert.equal(orders[0].allowMarketListing,false);
    assert.equal(orders[0].material,'通用'); assert.match(orders[0].materialTemplate.id,/^format-/);
    assert.equal(orders[0].customMaterial,undefined);
    await publish.click();await expect(listing).toBeChecked();await expect(page.getByRole('checkbox',{name:'镂空'})).not.toBeChecked();
    await format.selectOption('自定义');
    await page.getByPlaceholder('例如：海浪蓝鲸').fill('自定义样稿');
    await page.getByLabel('选择彩绘主图文件').setInputFiles('public/assets/phone-case-demo.jpg');
    await button('确认发布，实付 4.9 钻').click();
    await expect(page.getByText('请填写自定义模板名称或上传 PSD').first()).toBeVisible();
    const note='两行字分别命名为首行签名和次行签名，眼白与瞳仁分层。';
    await page.locator('#dispatch-note').fill(note);
    await page.getByText('查看或上传 PSD 模板').click();
    await page.getByLabel('上传 PSD 模板',{exact:true}).setInputFiles({name:'custom.psd',mimeType:'image/vnd.adobe.photoshop',buffer:Buffer.from('test')});
    await expect(page.getByText('图层参考.psd',{exact:true})).toBeVisible();
    await page.getByLabel('上传 PSD 模板',{exact:true}).setInputFiles({name:'wrong.txt',mimeType:'text/plain',buffer:Buffer.from('invalid')});
    await expect(button('确认发布，实付 4.9 钻')).toBeDisabled();
    await expect(page.getByText('上传失败，请重新上传或恢复默认模板')).toBeVisible();
    await page.getByLabel('上传 PSD 模板',{exact:true}).setInputFiles({name:'second.psd',mimeType:'image/vnd.adobe.photoshop',buffer:Buffer.from('second')});
    await expect(page.getByText('四区定制.psd',{exact:true})).toBeVisible();
    await expect(page.locator('#dispatch-note')).toHaveValue(note);
    await page.locator('#dispatch-note').scrollIntoViewIfNeeded();
    await capture('替换与备注');
    await button('确认发布，实付 4.9 钻').click();
    await expect.poll(()=>orders.length).toBe(2);
    assert.equal(orders[1].note,note);
    assert.equal(orders[1].customMaterial,'四区定制.psd');assert.equal(orders[1].materialTemplate.key,'dispatch-templates/users/buyer/test-3.psd');
    await button('查看交付效果图和原图对比').click();
    await expect(page.getByText('确认收货后可下载 PSD 源文件')).toBeVisible();
    const detail = page.getByRole('dialog',{name:order.title});
    await detail.getByRole('button',{name:'申请售后工单'}).click();
    await expect(button('提交工单')).toBeDisabled();
    await expect(button('申请新工单')).toHaveCount(0);
    await expect(page.getByRole('log')).toContainText('保留底色');
    const input = page.getByRole('textbox');
    await input.fill('左上角断线，请补齐');
    await capture('首次售后');
    await button('提交工单').click();
    await expect(page.getByText('售后工单 #1',{exact:true})).toBeVisible();
    await input.fill('补充说明，底色不变');
    await button('发送').click();
    await expect(page.getByRole('log')).toContainText('补充说明');
    await button('申请新工单').click();
    await input.fill('右侧细线需要保留');
    await button('提交工单').click();
    await expect(page.getByText('售后工单 #2',{exact:true})).toBeVisible();
    assert.deepEqual(sent.map(s=>!!s.newTicket),[true,false,true]);
    await capture('跟进工单');
    await button('关闭工单窗口').click();
    await expect(detail.getByRole('button',{name:'工单处理中'})).toBeDisabled();
    await detail.getByRole('button',{name:'售后工单'}).click();
    await expect(page.getByRole('log')).toContainText('售后工单 #2');
    assert.deepEqual(errors,[]);
    console.log(width,'PASS buyer order, quote, ticket, reply, second ticket, re-open, receipt lock (fixtures)');
    await context.close();
  }
} finally { await browser.close(); }
