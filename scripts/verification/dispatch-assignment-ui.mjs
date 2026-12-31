import { chromium, expect } from '@playwright/test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const origin = new URL(process.env.PREVIEW_ORIGIN || 'http://127.0.0.1:5001').origin;
assert.ok(['127.0.0.1', 'localhost'].includes(new URL(origin).hostname));
const output = process.env.QA_OUTPUT || '.cache/dispatch-assignment-ui';
const admin = {id:'self-admin', username:'管理小林', isAdmin:true, isDesigner:false, points:0, ordinaryCents:0, vipCents:0};
const candidates = [{id:admin.id,name:admin.username,isSelf:true,isAdmin:true,avatar:'/assets/32.png'},
  {id:'artist',name:'画师小白',isSelf:false,isDesigner:true,isVip:true,isAutomation:false,avatar:'/images/avatar.png'},
  {id:'studio',name:'清墨制图',isDesigner:true,isAutomation:true,avatar:'/images/avatar.png'}];

async function checkHallAccounts(page) {
  await expect(page.getByRole('button',{name:/指派审核员|接手审核/})).toHaveCount(0);
  const artist = page.getByRole('button',{name:/^更换画师/}).locator('[data-single-line]');
  await expect(artist).toBeVisible();
  const original = page.viewportSize();
  for (const width of [320,390,820,862,1001,1280]) {
    await page.setViewportSize({width,height:original.height});
    const stats = await artist.evaluate(name => {
      // A flex container can fit while its anonymous role text wraps or the name ellipsizes.
      const nodes = document.createTreeWalker(name.closest('article'),NodeFilter.SHOW_TEXT);
      const labels = [];
      while (nodes.nextNode()) {
        const node = nodes.currentNode;
        const label = node.textContent.trim();
        if (!['买家','画师','审核员'].includes(label)) continue;
        const range = document.createRange();
        range.setStart(node,node.textContent.indexOf(label));
        range.setEnd(node,range.startOffset+label.length);
        if (range.getClientRects().length===1) labels.push(label);
      }
      return {labels,clipped:name.scrollWidth>name.clientWidth+1,overflow:document.documentElement.scrollWidth>innerWidth};
    });
    await page.screenshot({path:path.join(output,`${width}-接单账号.png`),animations:'disabled'});
    assert.deepEqual(stats,{labels:[],clipped:false,overflow:false},`${width}px 账号名称完整且不展示审核员入口`);
  }
  await page.setViewportSize(original);
}

async function capture(browser, width) {
  const height = width < 600 ? 844 : 900;
  const context = await browser.newContext({viewport:{width,height},deviceScaleFactor:1,serviceWorkers:'block'});
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => {if(message.type()==='error') errors.push(message.text());});
  const order = {id:'self-qa-1',orderNumber:'DP1204QA052',title:'花间彩绘手机壳',status:'pending_assignment',
    userId:'buyer',buyerName:'彩绘买家',designerName:null,designerUserId:null,canAssign:true,assignmentVersion:null,
    sourceImageUrl:'/assets/phone-case-demo.jpg',sourceImageUrls:['/assets/phone-case-demo.jpg'],material:'菲林壳',deliveryHours:24,
    payment:{paidCents:490,savedCents:0},createdAt:new Date().toISOString(),note:'提取背面花卉图案，保持原图布局与颜色。'};
  const counts = {all:1, processing:1,pending_assignment:1,in_progress:0,delivered:0,aftersale:0,completed:0,cancelled:0,review:0,artwork:0,reply:0,intervention:0};
  let writes = 0;
  const plans = [];
  let autoClaim = true;
  let owner = 'legacy';
  let station = null;
  const handoffs = [];
  const actor = admin;
  let expectedArtist;
  await context.addInitScript(u => localStorage.setItem('user',JSON.stringify(u)),admin);
  await context.route('**/*',async route => {
    const req = route.request(), url = new URL(req.url()), p = url.pathname, method = req.method();
    const json = value => route.fulfill({json:value});
    if (url.origin !== origin) return route.abort();
    if (!p.startsWith('/api/')) return method === 'GET' ? route.continue() : route.abort();
    if (p === '/api/user/profile' || p === '/api/auth/refresh') return json({success:true,data:actor});
    if (p === '/api/notifications') return json({success:true,data:{userId:actor.id,items:[]}});
    if (p === '/api/admin/dispatch-orders/auto-claim' && ['GET','PATCH'].includes(method)) {
      if (method === 'PATCH') {
        const input = req.postDataJSON();
        if ('owner' in input) {
          assert.deepEqual(input,{owner:input.owner,previous:owner});
          assert.ok(owner === 'paused' ? ['windows','legacy'].includes(input.owner) : input.owner === 'paused');
          owner = input.owner;
          handoffs.push(owner);
          return json({owner});
        }
        assert.deepEqual(input,{enabled:!autoClaim});
        autoClaim = !autoClaim;
      }
      return json({enabled:autoClaim,activity:{owner,station,ordinaryPollAgeMs:1000,trialPollAgeMs:null,leaseRemainingMs:null}});
    }
    if (p === '/api/admin/dispatch-orders' && method === 'PATCH') {
      if (order.afterSaleOnly) {
        const input=req.postDataJSON();
        const artist=candidates.find(candidate=>candidate.id===input.designerId);
        assert.ok(artist);
        const plan=order.afterSaleAssignment;
        const action=typeof input.autoRepair==='boolean' ? {autoRepair:input.autoRepair} : {};
        assert.deepEqual(input,{orderId:order.id,designerId:artist.id,expectedDesignerId:order.designerUserId,
          expectedVersion:order.assignmentVersion,expectedStatus:'completed',afterSaleRevision:plan?.revision ?? null,...action});
        if ('autoRepair' in action) {
          if (action.autoRepair) assert.equal(order.canPlanRepair,true);
          assert.equal(artist.id,plan.artistId);
          assert.equal(action.autoRepair,!plan.autoRepair);
        }
        plans.push([artist.id,input.autoRepair]);
        order.afterSaleAssignment={artist,artistId:artist.id,revision:`plan-${plans.length}`,...(input.autoRepair && {autoRepair:true})};
        order.canPlanRepair=!!artist.isAutomation;
        return json({success:true});
      }
      const artist = expectedArtist ?? candidates[writes];
      assert.deepEqual(req.postDataJSON(),{orderId:order.id,designerId:artist.id,expectedDesignerId:order.designerUserId,
        ...(order.assignmentBuyerMessageId && {buyerMessageId:order.assignmentBuyerMessageId}),
        expectedVersion:order.assignmentVersion,expectedStatus:order.status});
      writes++;
      Object.assign(order,{status:order.hasOpenTickets ? order.status : 'in_progress',designerName:artist.name,designerUserId:artist.id,assignmentVersion:writes,
        designerAccount:artist,managedProduction:true,manualRevision:'queued'});
      if (order.artworkReview) order.artworkReview.status = 'queued';
      counts.pending_assignment=0;
      counts.in_progress=1;
      return json({success:true});
    }
    if (p === '/api/admin/dispatch-orders' && url.searchParams.get('view') === 'artists') return json({artists:candidates.filter(a=>actor.isAdmin || a.isDesigner)});
    if (p === '/api/admin/dispatch-reviews' && method === 'GET') {
      const {id:jobId,status} = order.artworkReview;
      assert.equal(url.searchParams.get('job'),jobId);
      const draft = {version:order.assignmentVersion,round:0,fileVersion:1,label:'初稿',source:'worker',createdAt:order.createdAt,
        status:'review',effectUrl:order.sourceImageUrl,checks:{width:1080,height:1920}};
      return json({items:[{jobId,status,orderId:order.id,title:order.title,orderNumber:order.orderNumber,
        artist:order.designerAccount,orderStatus:order.status,reviewOwnership:order.reviewOwnership,version:order.assignmentVersion,
        sourceImageUrl:order.sourceImageUrl,notes:order.note,material:order.material,imageOnly:true,reviewHistory:[],round:0,
        currentDraftVersion:status==='review' ? draft.version : null,drafts:status==='review' ? [draft] : []}]});
    }
    if (p === `/api/dispatch/orders/${order.id}/reviewer` && method === 'POST') {
      errors.push('停用的接手审核接口被调用');
      return route.fulfill({status:403,json:{success:false}});
    }
    if (p === `/api/dispatch/orders/${order.id}/revision` && method === 'GET') {
      const message = {id:'buyer-1',role:'buyer',ticketNo:1,ticketState:'working',sender:{name:order.buyerName},
        text:'请补全左侧花纹。',createdAt:order.createdAt,attachments:[]};
      const canWrite = order.reviewOwnership.canWrite;
      const staffDraft = order.artworkReview?.status === 'review';
      return json({success:true,data:{workingTask:{ticketNo:1,jobId:'job-self',jobVersion:order.assignmentVersion,
        status:staffDraft ? 'review' : 'queued',staffDraft,artistName:order.designerName,mode:order.designerUserId==='studio' ? 'automation' : 'manual'},
        ticketProgress:{ticketNo:1,stage:staffDraft ? 'review' : 'assigned',reviewCount:order.artworkReview ? 1 : 0},
        canSend:canWrite,canHandle:canWrite,messages:[message],timeline:[{kind:'message',id:message.id,version:0}]}});
    }
    if ((p === '/api/admin/dispatch-orders' || p === '/api/dispatch/orders') && method === 'GET') {
      if (p === '/api/dispatch/orders') assert.equal(url.searchParams.get('view'),'hall');
      return json({success:true,data:[{...order,assignmentPendingReview:order.artworkReview?.status==='review'}],counts,hasMore:false,serverTime:new Date().toISOString()});
    }
    if (p.endsWith('/after-sale-work')) return json({success:true,data:{manualTask:{jobId:'job-self',version:1,canSubmit:true,note:'',attachments:[]}}});
    if (method !== 'GET') throw new Error('unexpected test write ' + method + ' ' + p);
    return json({success:true,data:[]});
  });
  const screenshot = label => page.screenshot({path:path.join(output,width+'-'+label+'.png'),animations:'disabled'});
  try {
    await page.goto(origin+'/admin/generations?tab=dispatch');
    const picker = page.getByRole('button',{name:'指派画师 · '+order.title});
    await picker.click({timeout:25000});
    const menu = page.getByRole('menu',{name:'选择接单画师'});
    const self = menu.getByRole('menuitem',{name:/管理小林/});
    await expect(self).toBeVisible();
    assert.equal(await menu.getByText('指派给我').count(),0);
    await expect(self.getByRole('img',{name:'管理员'})).toBeVisible();
    await expect(self).toContainText('我 · 人工');
    await expect(menu.getByRole('menuitem',{name:/清墨制图/})).toContainText('自动');
    await expect(menu.getByRole('menuitem',{name:/画师小白/})).toContainText('人工');
    await expect(self.locator('img')).toHaveAttribute('src','/assets/32.png');
    await expect(menu.getByRole('menuitem',{name:/画师小白/}).getByRole('img',{name:'画师'})).toBeVisible();
    const geometry = await menu.evaluate(e => {
      const box = e.getBoundingClientRect();
      const labels = [...e.querySelectorAll('button span')].filter(s=>s.childElementCount===0 && s.textContent.trim());
      return {onScreen:box.left>=0&&box.right<=innerWidth&&box.top>=0&&box.bottom<=innerHeight,
        clipped:labels.filter(s=>s.clientWidth && s.scrollWidth>s.clientWidth+1).map(s=>s.textContent)};
    });
    assert.deepEqual(geometry,{onScreen:true,clipped:[]});
    await screenshot('管理员与画师候选');
    await self.click();
    const mine = page.getByRole('button',{name:/更换画师.*管理小林/});
    await expect(mine).toBeVisible();
    assert.equal(writes,1);
    await screenshot('指派后的账号');
    await mine.click();
    await expect(menu.getByRole('menuitem',{name:/画师小白/})).toBeVisible();
    await expect(menu.getByRole('menuitem',{name:/管理小林/})).toHaveCount(0);
    await page.goto(origin+'/dispatch?view=accepted');
    await expect(page).toHaveURL(origin+'/dispatch?view=hall');
    await page.getByRole('button',{name:'查看制作任务',exact:true}).click({timeout:25000});
    const form = page.getByRole('form',{name:'提交稿件审核'});
    await expect(form).toBeVisible();
    await expect(page.getByRole('dialog').getByText(order.note,{exact:true})).toBeHidden();
    await page.getByRole('dialog').getByText('需求与订单信息',{exact:true}).click();
    await expect(page.getByRole('dialog').getByText(order.note,{exact:true})).toBeVisible();
    const release = page.getByRole('button',{name:'放弃接单',exact:true});
    await expect(release).toHaveCount(1);
    await release.click();
    await page.getByRole('button',{name:'继续制作'}).click();
    await expect(form.getByLabel('效果图文件')).toHaveCount(1);
    await expect(form.getByLabel('PSD 文件')).toHaveCount(1);
    await form.scrollIntoViewIfNeeded();
    await screenshot('接单大厅手工制作');
    await page.getByRole('button',{name:'关闭订单详情'}).click();
    await expect(page.getByRole('tablist',{name:'派单视图'})).toHaveCount(0);
    const auto = page.getByRole('switch',{name:'自动接单'});
    await expect(auto).toBeChecked();
    await auto.click();
    await expect(auto).not.toBeChecked();
    await auto.click();
    await expect(auto).toBeChecked();
    const control = page.getByRole('group',{name:'取单端'});
    await expect(control).toHaveCount(0);
    const refreshStation = () => page.evaluate(()=>window.dispatchEvent(new Event('focus')));
    station = {platform:'windows',state:'review',capacity:10,active:0,ageMs:1000};
    await refreshStation();
    const details = page.getByRole('button',{name:'取单详情'});
    await expect(details).toHaveAttribute('title',/暂停取单：订单或费用待核对/);
    await expect(details).toHaveAttribute('aria-expanded','false');
    await expect(page.getByRole('button',{name:'停止取单'})).toHaveCount(0);
    await details.click();
    await expect(page.getByText('暂停取单：订单或费用待核对')).toBeVisible();
    await expect(control).toContainText('取单端：原画师');
    const stop = control.getByRole('button',{name:'停止取单'});
    const resume = control.getByRole('button',{name:'Windows 接管'});
    await expect(resume).toHaveCount(0);
    page.once('dialog',dialog=>dialog.accept());
    await stop.click();
    await expect(resume).toBeDisabled();
    station = {...station,state:'ready'};
    await refreshStation();
    await expect(resume).toBeEnabled();
    await expect(page.getByText(/Windows 画师在线 · 待命/)).toBeVisible();
    page.once('dialog',dialog=>dialog.dismiss());
    await resume.click();
    assert.deepEqual(handoffs,['paused']);
    page.once('dialog',dialog=>dialog.accept());
    await resume.click();
    await expect(control).toContainText('取单端：Windows 画师');
    await page.reload();
    await expect(details).toHaveAttribute('aria-expanded','false');
    await details.click();
    await expect(control).toContainText('取单端：Windows 画师');
    await details.click();
    await expect(auto).toBeChecked();
    assert.deepEqual(handoffs,['paused','windows']);
    await expect(page.locator('[data-toast-type]')).toHaveCount(0);
    await mine.click();
    const manualArtist = menu.getByRole('menuitem',{name:/画师小白/});
    await expect(manualArtist).toContainText('人工');
    await expect(manualArtist.getByRole('img',{name:'VIP'})).toBeVisible();
    await expect(menu.getByRole('menuitem',{name:/清墨制图/})).toContainText('自动');
    await expect(menu.getByRole('menuitem',{name:/管理小林/})).toHaveCount(0);
    await expect(menu).toBeInViewport({ratio:0.99});
    await screenshot('大厅画师下拉');
    await manualArtist.click();
    const reassigned = page.getByRole('button',{name:/更换画师.*画师小白/});
    await expect(reassigned).toBeVisible();
    await expect(reassigned.getByRole('img',{name:'画师'})).toBeVisible();
    await expect(reassigned.getByRole('img',{name:'VIP'})).toBeVisible();
    const row = page.locator('main article').filter({has:reassigned});
    const clock = row.locator('time[title^="截止"]');
    await expect(clock).toBeVisible();
    assert.ok(await clock.evaluate(el=>el.offsetHeight<25 && el.scrollWidth<=el.parentElement.clientWidth+1),`${width}px 截止时间应完整展示为单行`);
    const buyer = row.locator('[data-vip]').filter({hasText:order.buyerName});
    const artist = reassigned.locator('[data-vip]');
    await expect(buyer).toHaveText(order.buyerName);
    await expect(artist).toHaveText(/^(?:V)?画师小白$/);
    for (const chip of [buyer,artist]) {
      const badge = await chip.boundingBox();
      assert.ok(badge.height <= 26);
      assert.ok(await chip.locator('[data-single-line]').evaluate(e=>e.scrollWidth<=e.clientWidth+1));
    }
    await expect(row.locator('.people').getByText('买家',{exact:true})).toHaveCount(0);
    await expect(row.locator('.people').getByText('画师',{exact:true})).toHaveCount(0);
    if (width < 600) assert.ok((await reassigned.boundingBox()).height >= 36);
    assert.equal(writes,2);
    await expect(page.locator('[data-toast-type]')).toHaveCount(0);
    await screenshot('接单大厅改派画师');
    await page.getByRole('button',{name:/打开个人菜单/}).click();
    await expect(page.getByRole('menu',{name:'个人菜单'})).toBeVisible();
    await expect(page.getByRole('menuitem',{name:/我接的单|我的派单/})).toHaveCount(0);
    await page.keyboard.press('Escape');
    await page.reload();
    await expect(reassigned).toBeVisible();
    await expect(page.getByRole('button',{name:'查看制作任务'})).toHaveCount(0);
    await page.getByRole('button',{name:order.title,exact:true}).click();
    const detail = page.getByRole('dialog',{name:order.title,exact:true});
    await expect(detail).toBeVisible();
    await expect(form).toHaveCount(0);
    await expect(release).toHaveCount(0);
    Object.assign(order,{status:'completed',manualRevision:undefined,canAssign:false,hasOpenTickets:false,
      deliveredAt:order.createdAt,reviewOwnership:{canReassign:true,canWrite:true,canClaim:false,
        reviewer:{name:'旧单审核人',isReviewer:true,id:'prior-reviewer'}}});
    await page.goto(origin+'/dispatch?view=hall');
    await page.getByRole('button',{name:order.title,exact:true}).click();
    await detail.getByText('需求与订单信息',{exact:true}).click();
    await expect(detail.locator('[data-vip]').filter({hasText:'旧单审核人'})).toHaveCount(0);
    await expect(page.getByRole('button',{name:/^(?:指派|更换|接手)(?:画师|审核)/})).toHaveCount(0);

    // Choosing the next artist and granting one billable repair are separate writes.
    Object.assign(order,{canAssign:true,afterSaleOnly:true,confirmedAt:order.createdAt});
    await page.goto(origin+'/dispatch?view=hall&status=completed');
    const plannedArtist = name=>page.getByRole('article').getByRole('button',{name:'指定后续售后画师 · '+name,exact:true});
    const planning = page.getByRole('menu',{name:'选择后续售后画师'});
    const optIn = planning.getByRole('menuitemcheckbox',{name:'下次售后自动派修'});
    const studio = planning.getByRole('menuitem',{name:/清墨制图/});
    const manual = planning.getByRole('menuitem',{name:/画师小白/});
    await plannedArtist('画师小白').click();
    await expect(studio).toBeVisible();
    await expect(optIn).toHaveCount(0);
    await studio.click();
    await expect(plannedArtist('清墨制图')).toBeVisible();
    assert.deepEqual(plans,[['studio',undefined]]);
    const checkPlan = async checked=>{
      await page.reload();
      await plannedArtist('清墨制图').click();
      await expect(manual).toBeVisible();
      await expect(studio).toHaveCount(0);
      await expect(optIn).toHaveAttribute('aria-checked',String(checked));
      await expect(optIn).toContainText('由清墨制图处理，可能产生制作费用');
      await expect(planning).toContainText('更换画师后需重新授权');
      await expect(planning).toBeInViewport({ratio:0.99});
      await expect(optIn).toBeInViewport({ratio:0.99});
      assert.ok(await planning.evaluate(el=>el.scrollWidth<=el.clientWidth+1 &&
        document.documentElement.scrollWidth<=innerWidth+1),'售后授权菜单不应水平溢出');
      await page.keyboard.press('Home');
      await expect(optIn).toBeFocused();
    };
    await checkPlan(false);
    await screenshot('售后画师未授权');
    await page.keyboard.press('Enter');
    await expect(planning).toBeHidden();
    await checkPlan(true);
    await screenshot('仅下次售后自动派修');
    await optIn.click();
    await expect(planning).toBeHidden();
    await checkPlan(false);
    await screenshot('撤销售后自动派修');
    await optIn.click();
    await expect(planning).toBeHidden();
    await checkPlan(true);
    await page.keyboard.press('End');
    await expect(manual).toBeFocused();
    await expect(manual).toBeInViewport({ratio:0.99});
    await manual.click();
    await expect(plannedArtist('画师小白')).toBeVisible();
    await page.reload();
    await plannedArtist('画师小白').click();
    await expect(studio).toBeVisible();
    await expect(optIn).toHaveCount(0);
    await studio.click();
    await expect(plannedArtist('清墨制图')).toBeVisible();
    await checkPlan(false);
    await optIn.click();
    await expect(planning).toBeHidden();
    order.canPlanRepair=false;
    await page.reload();
    await plannedArtist('清墨制图').click();
    await expect(optIn).toHaveAttribute('aria-checked','true');
    await expect(optIn).toContainText('仍可撤销已保存的授权');
    await optIn.click();
    await expect(planning).toBeHidden();
    assert.deepEqual(plans,[['studio',undefined],['studio',true],['studio',false],['studio',true],['artist',undefined],['studio',undefined],['studio',true],['studio',false]]);
    assert.deepEqual([order.designerUserId,order.assignmentVersion,order.status,writes],['artist',2,'completed',2]);
    Object.assign(order,{afterSaleOnly:undefined,afterSaleAssignment:undefined,canPlanRepair:undefined,confirmedAt:undefined});

    const artistButton = scope => scope.getByRole('button',{name:`更换画师 · ${order.designerName}`,exact:true});
    async function reassign(panel,scope,next,label) {
      const trigger = artistButton(scope);
      const before = writes;
      expectedArtist = next;
      await expect(trigger).toBeVisible();
      await trigger.click();
      const target = menu.getByRole('menuitem',{name:new RegExp(next.name)});
      await expect(target).toBeVisible();
      await expect(menu.getByRole('menuitem',{name:new RegExp(order.designerName)})).toHaveCount(0);
      await expect(menu).toBeInViewport({ratio:0.99});
      await expect(menu.getByText(/改派将同时接手审核/)).toHaveCount(0);
      await expect(menu.getByText(/当前待审稿将转入历史记录/)).toHaveCount(order.artworkReview?.status==='review' ? 1 : 0);
      assert.ok(await menu.evaluate(el=>el.scrollWidth<=el.clientWidth+1),`${width}px 改派提醒不应超出菜单`);
      await screenshot(label);
      await page.keyboard.press('ArrowDown');
      await page.keyboard.press('Escape');
      await expect(menu).toBeHidden();
      await expect(panel).toBeVisible();
      await expect(trigger).toBeFocused();
      await expect(trigger).toHaveAttribute('aria-expanded','false');
      assert.equal(writes,before);
      await trigger.click();
      await target.click();
      await expect(menu).toBeHidden();
      await expect(panel).toBeVisible();
      assert.equal(writes,before+1);
      assert.equal(order.designerName,next.name);
    }
    const review = page.getByRole('dialog',{name:'彩绘审稿'});
    const info = review.getByRole('region',{name:'审稿订单信息'});
    const toggle = review.getByRole('button',{name:'订单详情',exact:true});
    const profileButton = page.getByRole('button',{name:/个人菜单/});
    const profileMenu = page.getByRole('menu',{name:'个人菜单',exact:true});
    async function expectProfileClosed() {
      await expect(profileButton).toHaveAttribute('aria-expanded','false');
      await expect(profileMenu).toBeHidden();
    }
    Object.assign(order,{status:'in_progress',deliveredAt:null,canAssign:true,reviewOwnership:{canReassign:true,canWrite:true,canClaim:false,reviewer:null}});
    // The narrow comparison hides the caption badge; its details picker stays available.
    for (const caption of width>=1000 ? [true,false] : [false]) {
      order.artworkReview = {id:'job-self',status:'review',round:0};
      await page.goto(origin+'/dispatch?view=hall');
      await page.getByRole('button',{name:'审核交付稿',exact:true}).click();
      await expect(toggle).toBeVisible();
      const text = review.locator('figcaption').last();
      if (!caption) await toggle.click();
      const next = order.designerUserId==='studio' ? candidates[1] : candidates[2];
      await reassign(review,caption ? text : info,next,caption ? '成稿旁改派' : '审稿详情改派');
      await expect(review.getByRole('button',{name:'选择交付版本'})).toHaveCount(0);
      if (!await info.isVisible()) await toggle.click();
      await expect(artistButton(info)).toBeVisible();
      await review.getByRole('button',{name:'关闭审稿'}).click();
      await expect(review).toBeHidden();
      await expect(artistButton(page)).toBeVisible();
      await expectProfileClosed();
    }
    await screenshot('关闭审稿回到大厅');
    if (width===1280) await checkHallAccounts(page);
    await profileButton.hover();
    await expectProfileClosed();
    for (const dismiss of ['toggle','escape','outside']) {
      await profileButton.click();
      await expect(profileButton).toHaveAttribute('aria-expanded','true');
      await expect(profileMenu).toBeVisible();
      if (dismiss==='toggle') await profileButton.click();
      if (dismiss==='escape') {
        await page.keyboard.press('Tab');
        await page.keyboard.press('Escape');
        await expect(profileButton).toBeFocused();
      }
      if (dismiss==='outside') await page.mouse.click(1,height-1);
      await expectProfileClosed();
    }

    const ticket = page.getByRole('dialog',{name:'售后工单',exact:true});
    const claimButton = ticket.getByRole('button',{name:'接手审核',exact:true});
    for (const historical of [true,false]) {
      Object.assign(order,{status:'completed',artworkReview:undefined,deliveredAt:order.createdAt,hasAfterSale:true,hasOpenTickets:true,
        assignmentBuyerMessageId:'buyer-1',
        canAssign:true,reviewOwnership:{canReassign:false,canWrite:true,canClaim:false,reviewer:historical ? {name:'旧单审核人'} : null}});
      await page.goto(origin+'/dispatch?view=hall&status=aftersale');
      await page.getByRole('button',{name:'处理工单',exact:true}).click();
      await expect(ticket.getByRole('button',{name:'沟通记录'})).toHaveAttribute('aria-pressed','true');
      await expect(ticket.locator('[data-message-id="buyer-1"]')).toBeInViewport();
      await ticket.getByRole('button',{name:'售后进度'}).click();
      await expect(ticket.getByRole('button',{name:'售后进度'})).toHaveAttribute('aria-pressed','true');
      await ticket.getByRole('button',{name:'沟通记录'}).click();
      await expect(claimButton).toHaveCount(0);
      await expect(ticket.getByRole('textbox')).toBeVisible();
      await reassign(ticket,ticket,order.designerUserId==='studio' ? candidates[1] : candidates[2],historical ? '历史售后直接改派' : '新售后直接改派');
      await expect(artistButton(ticket)).toBeVisible();
      await expect(claimButton).toHaveCount(0);
      await expect(ticket.getByText('我已接手')).toHaveCount(0);
      await expect(ticket.getByRole('textbox')).toBeVisible();
      await ticket.getByRole('button',{name:'关闭工单窗口'}).click();
      await expect(ticket).toBeHidden();
      await expect(artistButton(page)).toBeVisible();
    }
    order.artworkReview = {id:'job-self',status:'review',round:1};
    await page.goto(origin+'/dispatch?view=hall&status=aftersale');
    await page.getByRole('button',{name:'处理工单',exact:true}).click();
    await expect(ticket.locator('[data-message-id="buyer-1"]').getByRole('button',{name:'去审核'})).toBeInViewport();
    await ticket.getByRole('button',{name:'售后进度'}).click();
    const progress = ticket.getByRole('region',{name:'工单 #1 进度'});
    await expect(progress).toContainText('手改稿');
    await expect(artistButton(ticket)).toContainText('接单画师');
    await reassign(ticket,ticket,order.designerUserId==='studio' ? candidates[1] : candidates[2],'手改稿待审时转交');
    await expect(artistButton(ticket)).toBeVisible();
    await expect(progress).toContainText('待画师接手');
    await expect(progress).not.toContainText('手改稿');
    await page.reload();
    await expect(artistButton(page.getByRole('article'))).toBeVisible();
    assert.deepEqual(errors,[]);
    console.log(width+'x'+height+' passed: assignment, one-repair opt-in and revocation, manual task, auto-claim, review and ticket reassignment, Escape, profile menu, no reviewer claim and list refresh.');
  } finally { await context.close(); }
}
(async()=>{
  fs.mkdirSync(output,{recursive:true});
  const browser=await chromium.launch({channel:process.env.BROWSER_CHANNEL || undefined});
  try { for(const width of [1280,862,390]) await capture(browser,width); }
  finally { await browser.close(); }
})().catch(error=>{console.error(error);process.exitCode=1});
