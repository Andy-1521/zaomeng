// Read-only browser fixtures exercise the order archive on a local build.
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { chromium, expect } from '@playwright/test';

const origin = new URL(process.env.PREVIEW_ORIGIN || 'http://127.0.0.1:5001');
assert.ok(['127.0.0.1','localhost'].includes(origin.hostname));
const output = process.env.SCREENSHOT_DIR || '.cache/admin-dispatch-record-ui';
await mkdir(output, {recursive:true});
const admin = {id:'fixture-admin', username:'测试管理员', isAdmin:true};
const photo = '/assets/phone-case-demo.jpg';
const at = '2026-12-04T04:30:00Z';
const base = '/api/dispatch/orders/fixture-record';
const versions = [0,1].map(version => ({version, hollow:version === 0, deliveredAt:at, hasSourceFile:true, comparisonImageUrl:base + '/delivery-image?version=' + version}));
const order = {id:'fixture-record', title:'透明壳彩绘打样', orderNumber:'DP20261204036', userId:'buyer', buyerName:'晓荷',
  designerUserId:'artist', designerName:'山雀', status:'completed', deliveryHours:24, material:'透明壳', customMaterial:null, hollow:true, hollowDetails:'保留边框的透明效果。',
  payment:{ordinaryCents:0, vipCents:441, paidCents:441, listCents:490, savedCents:49, refundCents:0},
  marketSubmissions:[{title:'透明壳彩绘',status:'approved',version:1,artist:'山雀',rejectionReason:null}],
  sourceImageUrl:photo, sourceImageUrls:[photo], note:'保留原图案的轮廓。', deliveryVersions:versions,
  comparisonImageUrl:versions[1].comparisonImageUrl, deliveryAccess:'original', createdAt:at, deliveredAt:at, confirmedAt:at, reviewJobId:'fixture-job',
  revisionCount:1, hasOpenTickets:false, hasAfterSale:true, revisionAwaitingReview:false};
const review = { ...order, originalHollow:true, hollow:false, orderId:order.id, jobId:'fixture-job', artist:{name:'山雀'}, status:'delivered', version:2, currentDraftVersion:2,
  decisions:[{version:2,selected:2,at,by:'小禾'}],
  drafts:[{version:1, label:'初稿', round:0, source:'artist', createdAt:at, status:'returned', effectUrl:photo, comparisonUrl:photo},
    {version:2, label:'第 1 次修改', round:1, source:'artist', createdAt:at, status:'approved', decidedAt:at, checks:{revisionHollow:false},
    effectUrl:photo, effectDownload:{url:photo,name:'效果图.jpg'}, psdUrl:'/fixture/draft.psd'}],
  reviewHistory:[{kind:'revise',version:1,reviewerName:'小禾',createdAt:at,note:'复核透明边缘。',attachments:[]}]};
const message = {id:'fixture-message', role:'buyer', isOwn:false,sender:{name:'晓荷'},ticketNo:1,ticketState:'resolved',ticketDelivery:1,
  text:'请把右侧边缘再收窄一点。',attachments:[],createdAt:at};
const reply = {id:'fixture-reply', role:'designer', isOwn:false, sender:{name:'山雀'},
  text:'收到，我把右侧边缘再收窄一点。',attachments:[],createdAt:at};
const timeline = [{kind:'delivery',version:0,at,image:versions[0].comparisonImageUrl,designer:'山雀'}, {kind:'message',id:message.id,version:0},
  {kind:'message',id:reply.id,version:0}, {kind:'delivery',version:1,at,image:versions[1].comparisonImageUrl,designer:'山雀'}, {kind:'receipt',at,buyer:'晓荷'}];

const browser = await chromium.launch({channel:process.env.BROWSER_CHANNEL || 'chrome'});
try {
  for (const width of [1365,390]) {
    const context = await browser.newContext({viewport:{width,height:width<600?844:900},hasTouch:width<600});
    const errors = [];
    let currentOrder = order;
    let usageRequests = 0;
    let currentReview = structuredClone(review);
    currentReview.drafts[0].comparisonUrl = '/fixture/history.jpg?Expires=1&Signature=old';
    await context.route('**/fixture/history.jpg?*',route=>route.request().url().includes('Signature=old') ?
      route.fulfill({status:403}) : route.fulfill({path:'public/assets/phone-case-demo.jpg'}));
    let failEffect = false;
    // A newly opened tab can have a valid server session and no cached profile.
    if (width < 600) await context.addInitScript(profile => localStorage.setItem('user',JSON.stringify(profile)),admin);
    await context.route('**/api/**', async route => {
      const url = new URL(route.request().url());
      const path = url.pathname;
      if (path === '/api/admin/dispatch-orders/artist-usage') {
        assert.equal(url.searchParams.get('orderId'), order.id);
        usageRequests++;
        return route.fulfill({json:{usage:usageRequests > 1 ? null : {
          turns:3,inputTokens:2345000,cachedInputTokens:1210000,outputTokens:8950,reasoningOutputTokens:5200,
          missingTurns:1,artistCostMicros:0,unpricedTurns:3,incompleteAttempts:1,googleImages:3,gptImages:1,
          reusedImages:2,unknownImages:1,imageCostMicros:72050,unpricedImages:2,imageTokens:2300,
        }}});
      }
      if (path === '/api/admin/dispatch-orders') return route.fulfill({json:{success:true,data:[currentOrder],hasMore:false,
        counts:{all:1,completed:1,pending_assignment:0,in_progress:0,delivered:0,aftersale:0,cancelled:0}}});
      if (path === '/api/admin/dispatch-reviews') return route.fulfill({json:{items:[currentReview]}});
      if (path === base+'/revision') return route.fulfill({json:{success:true,data:{messages:[message,reply],timeline,canHandle:true,canSend:true}}});
      if (path === base+'/delivery-image' || (path === base+'/psd-preview' && url.searchParams.has('layer'))) {
        if (path === base+'/delivery-image' && failEffect && url.searchParams.has('preview') && !url.searchParams.has('retry')) return route.fulfill({status:404});
        return route.fulfill({path:'public/assets/phone-case-demo.jpg'});
      }
      if (path === base+'/psd-preview') return route.fulfill({json:{width:1080,height:1920,layers:[]}});
      if (path === '/api/notifications') return route.fulfill({json:{success:true,data:{userId:admin.id,items:[]}}});
      return route.fulfill({json:{success:true,data:['/api/auth/refresh','/api/user/profile'].includes(path)?admin:[]}});
    });
    const page = await context.newPage();
    page.on('pageerror', e=>errors.push(e.message));
    await page.goto(new URL('/admin/generations?tab=dispatch',origin).href);
    const list = page.getByRole('region',{name:'临摹画图'});
    await list.getByLabel('派单状态').selectOption('completed');
    const search = list.getByRole('searchbox');
    await search.fill('打样');
    await search.press('Enter');
    await list.getByRole('button',{name:'查看订单档案'}).click();
    const record = page.getByRole('dialog',{name:'订单档案',exact:true});
    async function capture(label) {
      const problems = await record.evaluate(el => {
        const bounds = el.getBoundingClientRect();
        const visible = [...el.querySelectorAll('button,a,summary')].filter(control => control.getClientRects().length > 0);
        return {overflow:el.scrollWidth-el.clientWidth, outOfViewport:bounds.left<0 || bounds.right>innerWidth+1,
          clipped:visible.filter(control => control.scrollWidth > control.clientWidth+2 && getComputedStyle(control).overflowX === 'hidden').map(control => control.textContent)};
      });
      assert.deepEqual(problems,{overflow:0,outOfViewport:false,clipped:[]});
      await page.screenshot({path:output+'/'+width+'-'+label+'.png'});
    }
    await expect(record.getByRole('heading',{name:'支付明细'})).toBeVisible();
    await expect(record.getByText('透明壳 · 镂空 · 最近交付实底',{exact:true})).toBeVisible();
    await expect(record.getByRole('heading',{name:'镂空位置'})).toBeVisible();
    await expect(record.getByText('实付金额',{exact:true}).locator('..')).toContainText('4.41钻石');
    await expect(record.getByText('查看分账户扣款')).toHaveCount(0);
    await expect(record.getByText('图市已上架')).toBeVisible();
    await expect(record.getByText('投稿画师 山雀 · 第 1 次返稿')).toBeVisible();
    await expect(record.getByText('交付期限')).toBeVisible();
    await record.getByRole('heading',{name:'支付明细'}).scrollIntoViewIfNeeded();
    await capture('订单与支付');
    const usage = record.getByText('画师用量与成本',{exact:true});
    assert.equal(usageRequests,0);
    await usage.click();
    await expect(record.getByText('画师 Token · 已记录 2,353,950')).toBeVisible();
    await expect(record.getByText('画师 待核',{exact:true})).toBeVisible();
    await expect(record.getByText('本单成本 · US$0.07205（部分待核）')).toBeVisible();
    await expect(record.getByText('另复用 2 次，不重复计费')).toBeVisible();
    await capture('画师用量');
    await usage.click();
    await expect(record.getByText('画师 待核',{exact:true})).toHaveCount(0);
    await usage.click();
    await expect(record.getByText('暂无画师用量记录')).toBeVisible();
    assert.equal(usageRequests,2);
    await usage.click();
    await record.getByRole('button',{name:'交付文件',exact:true}).click();
    const files = record.getByRole('region',{name:'交付版本记录'}).getByRole('listitem');
    await expect(files).toHaveCount(2);
    await expect(files.first().getByRole('heading')).toHaveText('第 1 次返稿 · 实底');
    await expect(files.last().getByRole('heading')).toHaveText('首次交付 · 镂空');
    await expect(files.first().getByRole('link',{name:'下载 PSD'})).toHaveAttribute('href',base+'/source?version=1');
    await expect(files.last().getByRole('link',{name:'下载效果图'})).toHaveAttribute('href',base+'/delivery-image?version=0&download=1');
    const firstThumb = files.first().getByRole('button',{name:'放大第 1 次返稿效果图'});
    await expect.poll(() => firstThumb.locator('img').evaluate(img => img.naturalWidth)).toBeGreaterThan(0);
    assert.ok(await firstThumb.evaluate(el => {
      const image = el.querySelector('img').getBoundingClientRect();
      const bounds = el.getBoundingClientRect();
      return image.top >= bounds.top && image.left >= bounds.left && image.bottom <= bounds.bottom && image.right <= bounds.right;
    }), 'complete thumbnail within its frame');
    await capture('交付版本');
    await files.first().getByRole('button',{name:'PSD 图层',exact:true}).click();
    await expect(record.getByText('整图预览',{exact:true}).last()).toBeVisible();
    await capture('PSD图层');
    await firstThumb.click();
    const zoom = page.getByRole('dialog',{name:'第 1 次返稿效果图预览'});
    await zoom.getByRole('button',{name:'放大',exact:true}).click();
    await expect(zoom.getByRole('button',{name:'适应窗口'})).toHaveText('150%');
    await page.screenshot({path:output+'/'+width+'-效果图放大.png'});
    await page.keyboard.press('Escape');
    await expect(record.getByRole('button',{name:'交付文件',exact:true})).toHaveAttribute('aria-pressed','true');
    await record.getByRole('button',{name:'审核记录',exact:true}).click();
    await expect(record.getByText('复核透明边缘。')).toBeVisible();
    await expect(record.getByRole('link',{name:'下载 PSD'})).toHaveAttribute('href','/fixture/draft.psd');
    await capture('审核记录');
    const drafts = record.getByRole('list',{name:'审稿时间线'}).getByRole('listitem');
    await drafts.getByRole('button',{name:'内部对比图'}).click();
    const oldSheet = page.getByRole('dialog',{name:'已退回 · V1 · 初稿 · 内部对比图预览'});
    await expect(oldSheet.getByRole('alert')).toContainText('加载失败');
    currentReview.drafts[0].comparisonUrl = '/fixture/history.jpg?Expires=2&Signature=new';
    currentReview.drafts[1].comparisonUrl = '/fixture/newer.jpg?Expires=2&Signature=new';
    await oldSheet.getByRole('button',{name:'重新加载'}).click();
    await expect(oldSheet.locator('img')).toHaveAttribute('src',currentReview.drafts[0].comparisonUrl);
    await expect(oldSheet.getByRole('button',{name:'放大',exact:true})).toBeEnabled();
    await page.keyboard.press('Escape');
    for (const [label, finish] of [['初稿','镂空'],['第 1 次修改','实底']]) {
      const draft = drafts.filter({hasText:label+' · '+finish});
      await draft.getByRole('button',{name:'查看大图'}).click();
      const preview = page.getByRole('dialog',{name:(label==='初稿'?'已退回 · V1 · ':'已交付 · V2 · ')+label+'预览'});
      await expect(preview).toBeVisible();
      await expect(preview.getByRole('group',{name:'预览底色'})).toHaveCount(finish === '镂空' ? 1 : 0);
      await page.keyboard.press('Escape');
    }
    await record.getByRole('button',{name:'买家工单',exact:true}).click();
    await expect(record.getByRole('log')).toContainText('已确认收货');
    await expect(record.getByText('请把右侧边缘再收窄一点。',{exact:true})).toBeVisible();
    await expect(record.getByRole('textbox')).toHaveCount(0);
    const log = record.getByRole('log');
    assert.equal(await log.evaluate(el => getComputedStyle(el).backgroundColor),'rgba(0, 0, 0, 0)');
    const buyerRow = log.locator('[data-message-id="fixture-message"]');
    const artistRow = log.locator('[data-message-id="fixture-reply"]');
    const bubble = (row, content) => row.getByText(content,{exact:true})
      .evaluate(p => getComputedStyle(p.parentElement).backgroundColor);
    assert.equal(await buyerRow.evaluate(el => getComputedStyle(el).flexDirection),'row');
    assert.equal(await artistRow.evaluate(el => getComputedStyle(el).flexDirection),'row-reverse');
    const buyerColor = await bubble(buyerRow,message.text);
    const artistColor = await bubble(artistRow,reply.text);
    assert.notEqual(buyerColor, 'rgba(0, 0, 0, 0)');
    assert.notEqual(artistColor, 'rgba(0, 0, 0, 0)');
    assert.notEqual(buyerColor, artistColor);
    await record.locator('summary').filter({hasText:'工单记录'}).click();
    await record.locator('details[open]').getByRole('button',{name:/^#1/}).click();
    await expect(buyerRow).toBeFocused();
    await capture('买家工单');
    for (const [orderStatus,label,files] of [['completed','自动派修已撤回','上次交付文件'],
      ['cancelled','订单已取消','历史制作文件'],['pending_assignment','画师已退单，待重新指派','历史制作文件']]) {
      currentReview = {...review,status:'closed',orderStatus,version:4,currentDraftVersion:null,effectUrl:photo,
        workHistory:orderStatus==='completed' ? [{kind:'automatic',withdrawn:true,version:3,ticketNo:2,
          reviewerName:'小禾',createdAt:at,attachments:[],note:'补全遮挡'}] : []};
      await record.getByRole('button',{name:'审核记录',exact:true}).click();
      await expect(record.locator('[aria-label="画师状态"]')).toContainText(label);
      await expect(record.getByRole('heading',{name:files})).toBeVisible();
      await expect(record).not.toContainText('工单已解决');
      await record.getByRole('button',{name:'买家工单',exact:true}).click();
      if (orderStatus === 'completed') {
        currentReview = {...currentReview,resolvedTicketNo:2};
        await record.getByRole('button',{name:'审核记录',exact:true}).click();
        await expect(record.locator('[aria-label="画师状态"]')).toContainText('工单已解决');
        await expect(record.locator('[aria-label="画师状态"]')).not.toContainText('已撤回');
        await record.getByRole('button',{name:'买家工单',exact:true}).click();
      }
    }
    currentReview = review;
    await record.getByRole('button',{name:'关闭订单档案'}).click();
    await expect(list.getByLabel('派单状态')).toHaveValue('completed');
    await expect(search).toHaveValue('打样');
    currentOrder = {...order, deliveryAccess:'preview', deliveryVersions:[
      {...versions[0], hasSourceFile:false, comparisonImageUrl:null}, versions[1],
    ]};
    failEffect = true;
    await page.reload();
    await list.getByRole('button',{name:'查看订单档案'}).click();
    await record.getByRole('button',{name:'交付文件',exact:true}).click();
    await expect(files.last()).toHaveText(/此版本未记录交付文件/);
    await expect(record.getByRole('link',{name:/^下载/})).toHaveCount(0);
    const retry = files.first().getByRole('button',{name:'重新加载第 1 次返稿效果图'});
    await expect(retry).toContainText('图片未载入');
    await retry.click();
    await expect(firstThumb).toBeEnabled();
    await firstThumb.click();
    await expect(zoom.locator('img')).toHaveAttribute('src',base+'/delivery-image?version=1');
    await expect.poll(() => zoom.locator('img').evaluate(img => img.naturalWidth)).toBeGreaterThan(0);
    await page.keyboard.press('Escape');
    await expect(files.first().getByRole('button',{name:'PSD 图层',exact:true})).toBeVisible();
    currentOrder = {...order,payment:{...order.payment,ordinaryCents:141,vipCents:300},deliveryVersions:[]};
    await page.reload();
    await list.getByRole('button',{name:'查看订单档案'}).click();
    await record.getByRole('button',{name:'交付文件',exact:true}).click();
    await expect(record.getByText('暂无交付版本')).toBeVisible();
    await record.getByRole('button',{name:'订单详情',exact:true}).click();
    const split = record.locator('details').filter({hasText:'查看分账户扣款'});
    await expect(split).not.toHaveAttribute('open','');
    await split.locator('summary').click();
    await expect(split).toContainText('普通余额 1.41钻石');
    await expect(split).toContainText('VIP 余额 3钻石');
    await split.scrollIntoViewIfNeeded();
    await capture('分账户扣款');
    assert.deepEqual(errors,[]);
    await context.close();
    console.log('PASS '+width+'px order archive and return to filtered queue');
  }
} finally {
  await browser.close();
}
