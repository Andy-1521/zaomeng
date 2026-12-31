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
    const context = await browser.newContext({viewport:{width,height:844},serviceWorkers:'block',
      ...(width===390 && {userAgent:'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/131.0.0.0 Mobile Safari/537.36'})});
    const page = await context.newPage();
    const errors = [], sent = [], orders = [];
    let uploadCount = 0, previewCount = 0;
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
    let legacyThread = false, signedIn = false;
    await context.route('**/api/**',async route => {
      const request = route.request(), path = new URL(request.url()).pathname;
      const reply = data => route.fulfill({json:{success:true,data}});
      if (path === '/api/auth/login') {
        signedIn = true;
        return reply({id:user.id,username:user.username});
      }
      if (path === '/api/user/profile' || path === '/api/auth/refresh') return signedIn ? reply(user) : route.fulfill({status:401,json:{success:false}});
      if (path === '/api/notifications') return reply({items:[alert],userId:user.id});
      if (path === '/api/notifications/push') return route.fulfill({json:{success:true,enabled:true,hasDevice:false,accountId:user.id,audience:'buyer',publicKey:'preview'}});
      if (path === '/api/dispatch/orders' && request.method()==='GET') {
        const target = new URL(request.url()).searchParams.get('order');
        if (target === 'offline') return route.fulfill({status:503,json:{success:false}});
        if (target === 'outside') return route.fulfill({json:{success:true,detailOnlyId:target,
          data:[order,{...order,id:target,title:'跨页订单',orderNumber:'DPoutside'}]}});
        return reply([order]);
      }
      if (path === '/api/dispatch/orders' && request.method()==='POST') {
        orders.push(request.postDataJSON()); return reply({});
      }
      if (path === '/api/upload/file') return reply({url:photo});
      if (path === '/api/dispatch/templates/library') return reply({version:0,items:[],defaultKey:null});
      if (path === '/api/dispatch/templates' && request.method()==='POST') {
        uploadCount++;
        return route.fulfill({json:{success:true,key:`dispatch-templates/users/buyer/test-${uploadCount}.psd`,name:uploadCount===3?'四区定制.psd':'图层参考.psd'}});
      }
      if (path === '/api/dispatch/templates') {
        if (++previewCount <= 2) return route.fulfill({status:503});
        return route.fulfill({path:'public/assets/phone-case-demo.jpg',headers:{'X-Canvas-Width':'1344','X-Canvas-Height':'2696'}});
      }
      if (path === '/api/dispatch/orders/sample/revision') {
        if (legacyThread) {
          const legacy = {...messages[0],id:'legacy',beforeDelivery:false,text:'旧工单：请修改底色'};
          return reply({canSend:true,canApply:true,canHandle:false,messages:[legacy],timeline:[
            {kind:'delivery',version:0,at:now,image:photo,designer:'首稿画师'},
            {kind:'message',id:legacy.id,version:0},
            {kind:'delivery',version:3,at:now,image:order.comparisonImageUrl,designer:'返稿画师'},
          ]});
        }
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
    const missing = page.getByRole('alert').filter({hasText:'订单不存在或当前账号无权查看'});
    // A login response contains identity only. Don't rely on a full reload to read the wallet.
    await page.goto(new URL('/login?next=%2Fdispatch%3Fview%3Dmine',origin).href);
    await page.locator('input[name=email]').fill('buyer@example.test');
    await page.locator('input[name=password]').fill('local-fixture');
    await button('登录').last().click();
    await button('发布需求').click();
    await page.getByLabel('选择彩绘主图文件').setInputFiles('public/assets/phone-case-demo.jpg');
    await expect(button('确认下单，实付 3.9 钻')).toBeEnabled();
    await expect(page.getByText('钻石余额不足',{exact:true})).toHaveCount(0);
    await button('关闭发布需求窗口').click();
    const listPath = '/dispatch?view=mine&page=2&q=DP';
    await page.goto(new URL(`${listPath}&order=gone&files=1`,origin).href);
    await expect(missing).toBeVisible();
    await capture('失效订单链接');
    await button('关闭订单提示').click();
    await expect(page).toHaveURL(new URL(listPath,origin).href);
    await expect(missing).toHaveCount(0);
    await page.goto(new URL(`${listPath}&order=gone&chat=1&message=old&detail=1`,origin).href);
    await expect(missing).toBeVisible();
    await button('查看交付效果图和原图对比').click();
    await expect(page.getByRole('dialog',{name:order.title})).toBeVisible();
    await expect(page.getByRole('log')).toHaveCount(0);
    for (const key of ['chat','message','detail']) assert.ok(!new URL(page.url()).searchParams.has(key));
    await button('关闭订单详情').click();
    await expect(page).toHaveURL(new URL(listPath,origin).href);
    await page.goto(new URL(`${listPath}&order=outside&files=1`,origin).href);
    await expect(page.getByRole('dialog',{name:'跨页订单'})).toBeVisible();
    await button('关闭订单详情').click();
    await expect(page.getByRole('article')).toHaveCount(1);
    await expect(page.getByRole('article')).toContainText(order.title);
    await expect(missing).toHaveCount(0);
    await page.goto(new URL(`${listPath}&order=offline`,origin).href);
    await expect(button('重新加载')).toBeVisible();
    await expect(missing).toHaveCount(0);
    await page.goto(new URL('/dispatch',origin).href);
    const reminder = page.getByRole('complementary',{name:'订单提醒'});
    await expect(reminder).toBeVisible();
    await expect(page.getByRole('tablist',{name:'派单视图'})).toHaveCount(0);
    const publish = button('发布需求');
    assert.ok((await reminder.boundingBox()).y >= (await publish.boundingBox()).y + (await publish.boundingBox()).height);
    await capture('订单');
    await publish.click();
    const confirm = price=>button(`确认下单，实付 ${price} 钻`);
    const radio = name => page.getByRole('radio',{name,exact:true});
    const mainFile = page.getByLabel('选择彩绘主图文件');
    const psd = page.getByRole('checkbox',{name:'分层 PSD'});
    await expect(confirm(3.9)).toBeDisabled();
    await expect(mainFile).not.toHaveAttribute('multiple');
    await expect(psd).toBeChecked();
    await expect(page.getByText(/60 MB/)).toHaveCount(0);
    await expect(page.getByRole('radiogroup',{name:'交付时效'})).not.toContainText(/钻|预计/);
    await radio('加急 9 小时').check(); await expect(confirm(4.9)).toBeVisible();
    await radio('特急 3 小时').check(); await expect(confirm(5.9)).toBeVisible();
    await radio('标准 24 小时').check();
    const listing=page.getByRole('checkbox',{name:/允许平台使用成品/});
    await expect(listing).toBeChecked();
    await expect(radio('非全屏图')).toBeChecked();
    await capture('空白下单');
    await button('查看成品使用范围').click();
    await expect(page.getByRole('tooltip')).toContainText('展示、出售');
    await mainFile.setInputFiles('public/assets/phone-case-demo.jpg');
    await page.getByLabel('订单名称',{exact:true}).fill('彩绘样稿');
    await mainFile.setInputFiles({name:'wrong.txt',mimeType:'text/plain',buffer:Buffer.from('invalid')});
    await expect(page.getByText(/PNG、JPG 或 WebP 原图/)).toBeVisible();
    await expect(confirm(3.9)).toBeDisabled();
    await page.route('**/api/upload/file',route=>route.fulfill({status:503}),{times:1});
    await mainFile.setInputFiles('public/assets/phone-case-demo.jpg');
    const failedSource = page.getByText('原图替换失败，请重新上传',{exact:true});
    await expect(failedSource).toBeVisible();
    await page.getByLabel('选择备注附件文件').setInputFiles('public/assets/phone-case-demo.jpg');
    await button('移除phone-case-demo.jpg').click();
    await expect(failedSource).toBeVisible();
    await expect(confirm(3.9)).toBeDisabled();
    await button('关闭发布需求窗口').click(); await publish.click();
    await expect(failedSource).toBeVisible();
    await expect(confirm(3.9)).toBeDisabled();
    assert.equal(orders.length,0);
    const replacement = `${photo}?replacement=1`;
    await page.route('**/api/upload/file',route=>route.fulfill({json:{success:true,data:{url:replacement}}}),{times:1});
    await mainFile.setInputFiles('public/assets/phone-case-demo.jpg');
    await expect(confirm(3.9)).toBeEnabled();
    await expect(page.getByLabel('订单名称',{exact:true})).toHaveValue('彩绘样稿');
    await page.getByRole('checkbox',{name:'需要镂空'}).check();
    await expect(page.getByLabel('镂空位置')).toHaveCount(0);
    await capture('默认下单');
    await radio('全屏图（菲林壳）').check();
    await button('预览通用模板 · 全屏图（菲林壳）').click();
    const guide = page.getByRole('dialog',{name:'全屏图（菲林壳）'});
    await expect(guide).toContainText(/\d+ × \d+/);
    await expect.poll(()=>guide.locator('img').evaluateAll(images=>images.length>=2 && images.every(i=>i.naturalWidth>0))).toBe(true);
    await capture('模板选项');await button('关闭模板预览').click();
    await page.getByLabel('上传 PSD 模板',{exact:true}).setInputFiles({name:'custom.psd',mimeType:'image/vnd.adobe.photoshop',buffer:Buffer.from('test')});
    await expect(page.getByText('图层参考.psd',{exact:true})).toBeVisible();
    await expect(button('重试预览')).toBeVisible(); await expect(confirm(3.9)).toBeDisabled();
    assert.equal(previewCount,2); assert.equal(uploadCount,1);
    await button('重试预览').click(); await expect(confirm(3.9)).toBeEnabled();
    assert.equal(previewCount,3); assert.equal(uploadCount,1);
    await page.getByLabel('上传 PSD 模板',{exact:true}).evaluate(input=>{
      const files = new DataTransfer();
      files.items.add(new File([new Uint8Array(60*1024*1024+1)], 'over.psd'));
      input.files=files.files; input.dispatchEvent(new Event('change',{bubbles:true}));
    });
    await expect(page.getByRole('dialog',{name:'模板文件过大'})).toContainText('不能超过 60 MB');
    await capture('模板超限');
    await button('知道了').click();
    await expect(page.getByText(/60 MB/)).toHaveCount(0);
    await expect(page.getByText('图层参考.psd',{exact:true})).toBeVisible();
    assert.equal(uploadCount,1);
    await capture('自定义');
    await button('恢复通用模板').click();
    await expect(radio('全屏图（菲林壳）')).toBeChecked();
    await radio('非全屏图').check();
    await listing.uncheck();
    await expect(confirm(4.4)).toBeVisible();
    await capture('下单');
    await confirm(4.4).click();
    await expect.poll(()=>orders.length).toBe(1);
    await expect(page.getByRole('switch',{name:'手机通知'})).toHaveCount(width===390 ? 1 : 0);
    if (width===1280) await expect(button('扫码开启')).toBeVisible();
    await capture('下单后手机通知');
    if (width===390) await button('收起手机通知设置').click();
    else {
      await button('扫码开启').click();
      await expect(page.getByRole('dialog',{name:'手机通知'})).toContainText('作品和修改稿交付');
      await button('关闭手机通知').click();
      await button('收起手机通知提示').click();
    }
    assert.deepEqual(orders[0].sourceImageUrls,[replacement]);
    assert.equal(orders[0].hollow,true); assert.equal(orders[0].allowMarketListing,false);
    assert.equal(orders[0].material,'通用'); assert.match(orders[0].materialTemplate.id,/^format-/);
    assert.equal(orders[0].customMaterial,undefined);
    await publish.click();await expect(listing).toBeChecked();await expect(page.getByRole('checkbox',{name:'需要镂空'})).not.toBeChecked();
    await mainFile.setInputFiles('public/assets/phone-case-demo.jpg');
    await page.getByLabel('订单名称',{exact:true}).fill('自定义样稿');
    const note='两行字分别命名为首行签名和次行签名，眼白与瞳仁分层。';
    await page.locator('#dispatch-note').fill(note);
    await page.getByLabel('上传 PSD 模板',{exact:true}).setInputFiles({name:'custom.psd',mimeType:'image/vnd.adobe.photoshop',buffer:Buffer.from('test')});
    await expect(page.getByText('图层参考.psd',{exact:true})).toBeVisible();
    await page.getByLabel('上传 PSD 模板',{exact:true}).setInputFiles({name:'wrong.txt',mimeType:'text/plain',buffer:Buffer.from('invalid')});
    await expect(confirm(3.9)).toBeDisabled();
    await expect(page.getByText('请选择有效的 PSD 模板文件')).toBeVisible();
    await page.getByLabel('上传 PSD 模板',{exact:true}).setInputFiles({name:'second.psd',mimeType:'image/vnd.adobe.photoshop',buffer:Buffer.from('second')});
    await expect(page.getByText('四区定制.psd',{exact:true})).toBeVisible();
    await expect(page.locator('#dispatch-note')).toHaveValue(note);
    await page.locator('#dispatch-note').scrollIntoViewIfNeeded();
    await capture('替换与备注');
    await confirm(3.9).click();
    await expect.poll(()=>orders.length).toBe(2);
    await expect(button('扫码开启')).toHaveCount(0);
    assert.equal(orders[1].note,note);
    assert.equal(orders[1].customMaterial,'四区定制.psd');assert.equal(orders[1].materialTemplate.key,'dispatch-templates/users/buyer/test-3.psd');
    await publish.click(); await mainFile.setInputFiles('public/assets/phone-case-demo.jpg');
    await psd.uncheck(); await expect(radio('非全屏图')).toHaveCount(0);
    await confirm(3.9).click(); await expect.poll(()=>orders.length).toBe(3);
    assert.deepEqual(orders.map(order=>order.expectedCents), [440,390,390]);
    assert.deepEqual(orders[2].materialTemplate,{imageOnly:true}); assert.equal(orders[2].customMaterial,undefined);
    await button('查看交付效果图和原图对比').click();
    await expect(page.getByText('确认收货后可下载 PSD 源文件')).toBeVisible();
    const detail = page.getByRole('dialog',{name:order.title});
    await expect(detail.getByRole('figure').last()).toContainText('最新交付');
    await detail.getByRole('button',{name:'申请售后工单'}).click();
    await expect(button('提交工单')).toBeDisabled();
    await expect(button('申请新工单')).toHaveCount(0);
    await expect(page.getByRole('log')).toContainText('保留底色');
    const input = page.getByRole('textbox');
    await input.fill('左上角断线，请补齐');
    async function closeDraft(trigger, discard = false) {
      const [prompt] = await Promise.all([
        page.waitForEvent('dialog',{timeout:3000}).then(async dialog=>{
          if (discard) await dialog.accept(); else await dialog.dismiss();
          return {type:dialog.type(),message:dialog.message()};
        }),
        trigger(),
      ]);
      assert.equal(prompt.type,'confirm');
      assert.match(prompt.message,/未发送/);
    }
    await closeDraft(()=>page.mouse.click(3,3));
    await expect(input).toHaveValue('左上角断线，请补齐');
    await closeDraft(()=>button('关闭工单窗口').click());
    await expect(input).toHaveValue('左上角断线，请补齐');
    assert.equal(sent.length,0);
    await capture('首次售后');
    await button('提交工单').click();
    await expect(page.getByText('售后工单 #1',{exact:true})).toBeVisible();
    await expect(page.locator('summary').filter({hasText:'工单记录'})).toHaveText('工单记录 · 1 张未结');
    await input.fill('补充说明，底色不变');
    await button('发送').click();
    await expect(page.getByRole('log')).toContainText('补充说明');
    await button('售后进度').click();
    const firstProgress=page.getByRole('region',{name:'工单 #1 进度'});
    await expect(firstProgress).toContainText('补充已收到，待核对');
    await expect(firstProgress).not.toContainText('自动派修');
    await button('沟通记录').click();
    await button('申请新工单').click();
    await input.fill('右侧细线需要保留');
    await button('提交工单').click();
    await expect(page.getByText('售后工单 #2',{exact:true})).toBeVisible();
    assert.deepEqual(sent.map(s=>!!s.newTicket),[true,false,true]);
    await capture('跟进工单');
    await button('关闭工单窗口').click();
    await expect(detail.getByRole('button',{name:'工单处理中'})).toBeDisabled();
    await detail.getByRole('button',{name:'售后工单'}).click();
    const log = page.getByRole('log');
    await expect(log).toContainText('售后工单 #2');
    const tickets = page.getByRole('dialog',{name:'售后工单',exact:true});
    await expect(tickets.getByRole('button',{name:`复制订单号 ${order.orderNumber}`})).toBeVisible();
    await expect(tickets.locator('summary').filter({hasText:'工单记录'})).toHaveText('工单记录 · 2 张未结');
    if (width===390) {
      const remaining = () => log.evaluate(el=>el.scrollHeight-el.clientHeight-el.scrollTop);
      await expect.poll(remaining).toBeLessThan(2);
      const height = await log.evaluate(el=>el.clientHeight);
      await page.setViewportSize({width,height:660});
      await expect.poll(()=>log.evaluate(el=>el.clientHeight)).toBeLessThan(height);
      await expect.poll(remaining).toBeLessThan(2);
      await log.evaluate(el=>new Promise(resolve=>{
        el.addEventListener('scroll',()=>resolve(),{once:true}); el.scrollTop=0;
      }));
      await page.setViewportSize({width,height:844});
      await expect.poll(()=>log.evaluate(el=>el.clientHeight)).toBe(height);
      await expect.poll(()=>log.evaluate(el=>el.scrollTop)).toBe(0);
    }
    await tickets.getByLabel('选择附件文件').setInputFiles('public/assets/phone-case-demo.jpg');
    const attachment = tickets.getByRole('button',{name:'移除phone-case-demo.jpg'});
    await expect(attachment).toBeEnabled();
    await expect(input).toHaveValue('');
    await closeDraft(()=>page.keyboard.press('Escape'));
    await expect(attachment).toBeVisible();
    await closeDraft(()=>button('关闭工单窗口').click(),true);
    await expect(tickets).toHaveCount(0);
    assert.equal(sent.length,3);
    const first='/assets/market-hero/thumbs/dev-market-01.webp', revised='/assets/market-hero/thumbs/dev-market-02.webp';
    const history = detail.getByRole('region',{name:'交付版本记录'});
    const rows = history.getByRole('listitem');
    const effect = detail.getByRole('figure').last();
    const rowProgress = page.getByRole('article').getByRole('group',{name:'售后进度'});
    const detailProgress = detail.getByRole('group',{name:'售后进度'});
    Object.assign(order, {status:'completed', confirmedAt:now, revisionCount:2, hasOpenTickets:true,
      deliveryVersions:[first,revised,revised].map((comparisonImageUrl,version)=>({
        version,comparisonImageUrl,hasSourceFile:true,deliveredAt:now,ticketNo:version ? version+1 : null,
      })),comparisonImageUrl:revised,revisionInProgress:true,ticketProgress:{ticketNo:4,stage:'working',reviewCount:1}});
    await page.goto(new URL('/dispatch?view=mine',origin).href);
    await expect(button('查看需求原图 '+order.title).locator('img')).toHaveAttribute('src',photo);
    await expect(rowProgress).toContainText('修改中');
    await expect(rowProgress).not.toContainText(/审核|提审|接手/);
    await button('查看上次交付').click();
    await expect(detailProgress).toContainText('修改中');
    await expect(detailProgress).not.toContainText(/审核|提审|接手/);
    await expect(effect).toContainText('上次交付');
    await expect(effect).toContainText('第 2 次返稿');
    await expect(effect).toContainText('工单 #3');
    await expect(effect).toContainText('沿用上一版效果图');
    await expect(effect.getByRole('img')).toHaveAttribute('src',revised);
    await expect(detail.getByText('本次修改尚未交付')).toBeVisible();
    await expect(detail.getByText('最新交付',{exact:true})).toHaveCount(0);
    await expect(detail.locator('[data-file-action=psd]')).toHaveAttribute('href','/api/dispatch/orders/sample/source?version=2');
    await detail.getByRole('button',{name:/交付记录/}).click();
    await expect(rows).toHaveCount(3);
    await expect(rows.first()).toHaveAttribute('aria-current','true');
    await expect(rows.first()).toContainText('上次交付');
    await expect(rows.first()).toContainText('沿用上一版效果图');
    await expect(rows.first().locator('[data-file-action=psd],[data-file-action=layers]')).toHaveCount(0);
    await expect(detail.locator('[data-file-action=layers]')).toHaveCount(3);
    await expect(detail.locator('[data-file-action=psd]')).toHaveCount(3);
    await expect(detail.locator('[data-file-action=psd]').first()).toHaveAttribute('href','/api/dispatch/orders/sample/source?version=2');
    await expect(rows.nth(1)).toContainText('历史');
    await expect(rows.nth(1)).toContainText('第 1 次返稿');
    await expect(rows.last()).toContainText('首次交付');
    await expect(rows.nth(1).locator('[data-file-action=psd]')).toHaveAttribute('href','/api/dispatch/orders/sample/source?version=1');
    await expect(rows.last().locator('[data-file-action=psd]')).toHaveAttribute('href','/api/dispatch/orders/sample/source?version=0');
    const historicalTools = rows.last().locator('[data-file-action]');
    await expect(historicalTools).toHaveCount(5);
    const bounds = await historicalTools.evaluateAll(nodes=>nodes.map(node=>node.getBoundingClientRect().toJSON()));
    assert.ok(bounds.every(rect=>rect.height===32 && Math.abs(rect.y-bounds[0].y)<1),'历史文件工具应同行等高');
    await expect(rows.last().getByRole('link',{name:'下载 PSD'})).toHaveText('PSD');
    await expect(rows.last().getByRole('button',{name:'下载效果图'})).toHaveText('效果图');
    await capture('修稿未交付');
    await rows.last().scrollIntoViewIfNeeded(); await capture('历史文件');
    const latest='/assets/market-hero/thumbs/dev-market-03.webp';
    Object.assign(order,{materialTemplate:{imageOnly:true},hasSourceFile:false,revisionCount:3,
      hasOpenTickets:false,revisionInProgress:false,ticketProgress:null,comparisonImageUrl:latest});
    order.deliveryVersions.push({version:3,comparisonImageUrl:latest,hasSourceFile:false,deliveredAt:now,ticketNo:4});
    await page.goto(new URL('/dispatch?view=mine&order=sample&files=1',origin).href);
    await expect(effect).toContainText('最新交付');
    await expect(effect).toContainText('第 3 次返稿');
    await expect(effect).toContainText('工单 #4');
    await expect(effect.getByRole('img')).toHaveAttribute('src',latest);
    await expect(effect).not.toContainText('沿用上一版效果图');
    await expect(rows.first()).toContainText('最新交付');
    await expect(rows.nth(1)).toContainText('历史');
    await expect(detail.locator('[data-file-action=psd],[data-file-action=layers]')).toHaveCount(0);
    await expect(detail.getByText('本次修改尚未交付')).toHaveCount(0);
    await capture('最新返稿');
    for (const [row,label] of [[rows.first(),'第 3 次返稿'],[rows.last(),'首次交付']]) {
      await row.getByRole('button',{name:'效果对比图'}).click();
      const comparison = page.getByRole('dialog',{name:`效果对比图 · ${label}`,exact:true});
      await expect(comparison).toBeVisible();
      await comparison.getByRole('button',{name:'关闭对比图'}).click();
      await expect(comparison).toHaveCount(0);
    }
    legacyThread = true;
    order.revisionInProgress = true;
    await page.goto(new URL('/dispatch?view=mine&order=sample&chat=1',origin).href);
    await tickets.getByRole('button',{name:'稿件与交付'}).click();
    const deliveries = tickets.getByRole('region',{name:'稿件与交付'});
    const previous = deliveries.getByRole('article').first();
    await expect(previous).toContainText('上次交付 · 第 3 次返稿');
    await expect(previous).toContainText('返稿画师');
    await expect(deliveries).toContainText('修稿处理中，新稿尚未交付');
    await expect(deliveries.getByRole('article').last()).toContainText('首稿画师');
    await capture('旧工单待交付');
    legacyThread = false;
    // Buyers receive ticketProgress, never the internal artworkReview job.
    for (const [stage,label] of [['assigned','已收到'],['paused','待跟进'],['review','修改中']]) {
      order.hasOpenTickets = true;
      order.ticketProgress = {ticketNo:5,stage,reviewCount:stage === 'review' ? 2 : 0};
      await page.goto(new URL('/dispatch?view=mine',origin).href);
      await expect(rowProgress).toContainText(label);
      await expect(rowProgress).not.toContainText(/提审|审核|接手/);
      await button('查看上次交付').click();
      await expect(detailProgress).toContainText(label);
      await expect(detailProgress).not.toContainText(/提审|审核|接手/);
      await expect(effect).toContainText('上次交付');
    }
    const waitForComparison = async () => {
      const images = detail.locator('figure img');
      await expect(images).toHaveCount(2);
      await images.evaluateAll(async nodes=>{
        await Promise.all(nodes.map(node=>node.decode()));
        await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
      });
    };
    await waitForComparison();
    await capture('买家修改稿待审核');
    Object.assign(user,{isAdmin:true,id:'staff'});
    order.artworkReview = {id:'test',status:'review',round:9,isRevision:true};
    await page.goto(new URL('/dispatch?view=hall&order=sample&files=1',origin).href);
    await expect(detailProgress).toContainText('修改稿待审核');
    await expect(detailProgress).toContainText('工单 #5 · 第 2 次提审');
    await expect(effect).toContainText('上次交付');
    await expect(effect).toContainText('工单 #4');
    await expect(rows.first()).toContainText('上次交付');
    await expect(detail.getByText('本次修改尚未交付')).toBeVisible();
    await waitForComparison();
    await capture('管理员上次交付');
    assert.deepEqual(errors,[]);
    console.log(width,'PASS buyer order, quote, ticket, reply, second ticket, re-open, receipt lock, revision and delivery labels (fixtures)');
    await context.close();
  }
} finally { await browser.close(); }
