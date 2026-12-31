// Browser-only fixtures. Only the local page and static assets may reach the server.
import { chromium, expect } from '@playwright/test';
import assert from 'node:assert/strict';
import { mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';

const origin = new URL(process.env.PREVIEW_ORIGIN || 'http://127.0.0.1:5001').origin;
assert.match(origin, /^http:\/\/(127\.0\.0\.1|localhost):5001$/);
const output = process.env.QA_OUTPUT || '.cache/dispatch-aftersale-ui';
const photo = '/assets/phone-case-demo.jpg';
const effect = {name:'updated.jpg',mimeType:'image/jpeg',buffer:await readFile('public' + photo)};
const psd = {name:'updated.psd',mimeType:'image/vnd.adobe.photoshop',buffer:Buffer.from('PSD form fixture')};
const admin = {id:'reviewer',username:'审核小林',isAdmin:true,points:0,ordinaryCents:0,vipCents:0};
const jobId = 'job-aftersale-ui';
const base = '/api/dispatch/orders/qa-aftersale';
const work = base + '/after-sale-work';
const conflict = '修稿任务已更新，请刷新后重试';
const button = (scope,name) => scope.getByRole('button',{name,exact:true});

async function run(browser,width) {
  const context = await browser.newContext({viewport:{width,height:width === 390 ? 844 : 900},serviceWorkers:'block'});
  const page = await context.newPage();
  page.setDefaultTimeout(10000);
  const refresh = () => page.evaluate(()=>document.dispatchEvent(new Event('visibilitychange')));
  const errors = [], writes = [], pages = new Map();
  let progressReads = 0;
  let missReceipt = false;
  let readIds;
  async function visit(status) {
    // A keepalive receipt can arrive after the next full navigation. Keep each
    // document's history intact, including across dialogs and in-page navigation.
    const fixture = String(pages.size+1);
    readIds = new Set();
    pages.set(fixture,{readIds,deliveredIds:new Set()});
    await page.goto(`${origin}/dispatch?view=hall&status=${status}&fixture=${fixture}`);
  }
  function documentFor(req) {
    const referer = new URL(req.headers().referer);
    const fixture = referer.searchParams.get('fixture');
    const document = pages.get(fixture);
    assert.ok(document,`无法定位回执来源 ${referer.pathname}${referer.search}`);
    return document;
  }
  const now = new Date().toISOString();
  const order = {id:'qa-aftersale',orderNumber:'DP1222QA03',title:'花间彩绘手机壳',status:'completed',
    buyerName:'测试买家',userId:'buyer',designerName:'手绘小白',designerUserId:'artist',sourceImageUrl:photo,
    sourceImageUrls:[photo],material:'全屏图',materialTemplate:{imageOnly:true},deliveryHours:3,createdAt:now,deliveredAt:now,
    payment:{paidCents:490,savedCents:0},hasOpenTickets:true,hasAfterSale:true,revisionInProgress:false};
  const tickets = [1,2].map(ticketNo => ({id:`m${ticketNo}`,role:'buyer',sender:{name:order.buyerName},
    createdAt:now,ticketNo,attachments:[],text:ticketNo === 1 ? '补齐镜头区域。' : '左下角改实底，保留花纹。',
    ticketState:ticketNo === 1 ? 'resolved' : 'open',ticketDelivery:ticketNo === 1 ? 1 : null}));
  const current = tickets[1];
  const delivery = version => ({kind:'delivery',version,image:photo,designer:order.designerName,at:now});
  const timeline = tickets.flatMap(({id},index) => [delivery(index),{kind:'message',id,version:index}]);
  const thread = {workingTask:null,ticketProgress:null,canSend:true,canHandle:true,messages:tickets,timeline};
  let otherOrder;
  let ticketReviews = [];
  function followUp(id,quotedTicket,text,attachments=[]) {
    thread.messages.push({id,quotedTicket,role:'buyer',sender:current.sender,createdAt:now,attachments,text});
    timeline.push({kind:'message',id,version:1});
  }
  const progress = (mode,status,jobVersion,stage,staffDraft=false) => {
    order.revisionInProgress = true;
    current.ticketState = 'working';
    thread.workingTask = {ticketNo:2,jobId,jobVersion,mode,status,staffDraft,
      artistName:mode === 'manual' ? order.designerName : '清墨制图'};
    thread.ticketProgress = {ticketNo:2,stage,reviewCount:stage === 'review' ? (order.materialTemplate?.imageOnly ? 1 : 2) : 1};
  };
  let rejectNext = false, approvedPlate = false;
  const transferBrief = '补齐花纹，去掉边缘的白线。';
  const transferExtra = '保留右下角的文字。';
  const attempts = [], dispatches = [];
  page.on('pageerror',e => errors.push(e.message));
  page.on('console',msg => {
    if (msg.type() === 'error' && !([origin + work,origin + base + '/revision'].includes(msg.location().url) && msg.text().includes('409'))) errors.push(msg.text());
  });
  await context.addInitScript(user => localStorage.setItem('user',JSON.stringify(user)),admin);
  await context.route('**/*',async route => {
    const req = route.request(), url = new URL(req.url()), p = url.pathname, method = req.method();
    const json = (json,status=200) => route.fulfill({json,status});
    if (url.origin !== origin) return route.abort();
    if (method === 'GET' && (p === '/dispatch' || /^\/(?:_next\/static\/|assets\/|images\/|favicon\.)/.test(p))) return route.continue();
    if (p === '/api/user/profile' || p === '/api/auth/refresh') return json({success:true,data:admin});
    if (method === 'GET') {
      if (p === '/api/notifications') return json({success:true,data:{userId:admin.id,items:[]}});
      if (p === '/api/admin/dispatch-orders/auto-claim') return json({enabled:false});
      if (p === '/api/dispatch/orders' || p === '/api/admin/dispatch-orders') return json({success:true,data:[
        url.searchParams.get('status') === 'resolved' ? {...order,resolvedTicketNo:1,
          resolvedTicketCount:thread.messages.filter(m=>m.ticketNo && m.ticketState === 'resolved').length,
          deliveryVersions:[{version:1,submittedBy:{name:'手改交稿人'},handEdited:true}]} : order,...(otherOrder ? [otherOrder] : [])],
        counts:{all:otherOrder ? 2 : 1,aftersale:Number(order.hasAfterSale),resolved:Number(order.hasAfterSale),intervention:Number(!!order.intervention)+Number(!!otherOrder)},hasMore:false,serverTime:now});
      if (p === base + '/revision') {
        const {deliveredIds}=documentFor(req);
        if (url.searchParams.get('progress') === '1') progressReads++;
        for (const m of thread.messages) if (m.role==='buyer') deliveredIds.add(m.id);
        return json({success:true,data:url.searchParams.get('progress') === '1' ? {...thread,ticketReviews} : thread});
      }
      if (p === work) {
        const task = thread.workingTask;
        const canTransfer = !task || (task.mode === 'manual' && ['queued','processing'].includes(task.status));
        return json({success:true,data:{jobId,deliveryVersion:1,route:task?.mode ?? 'manual',eligible:!task,imageOnly:!!order.materialTemplate?.imageOnly,hollow:false,
          automationHandoff:canTransfer ? {queued:!!task,ticketNo:task?.ticketNo ?? null,jobVersion:task?.jobVersion ?? null,
            ...(task && {note:transferBrief,attachmentCount:1,plate:approvedPlate})} : null}});
      }
      if (p === '/api/admin/dispatch-reviews') {
        assert.equal(url.searchParams.get('job'),jobId);
        const imageOnly = !!order.materialTemplate?.imageOnly;
        const files = {effectUrl:photo,psdUrl:imageOnly ? null : '/fixture/updated.psd',checks:{width:800,height:800}};
        const draft = {version:8,round:2,fileVersion:1,label:'第 2 次修改',source:'replacement',createdAt:now,status:'review',...files};
        const previous = {...draft,version:6,source:'artist',status:'returned',effectUrl:photo+'?v=6'};
        const workHistory = [{version:imageOnly ? 8 : 5,ticketNo:2,deliveryVersion:1,note:current.text,
          attachments:[],createdAt:now,reviewerName:admin.username}];
        return json({items:[{jobId,orderId:order.id,orderNumber:order.orderNumber,title:order.title,orderStatus:order.status,
          reviewOwnership:{reviewer:null,claimedAt:null,canWrite:true,canClaim:false,canReassign:true},
          sourceImageUrl:photo,material:order.material,deliveryHours:order.deliveryHours,notes:'保留原图布局。',mode:'manual',
          version:8,status:'review',currentDraftVersion:8,drafts:imageOnly ? [draft] : [previous,draft],reviewHistory:[],round:2,
          activeTicketNo:2,latestBuyerMessageId:current.id,imageOnly,workHistory,...files}]});
      }
      if (!p.startsWith('/api/')) return route.fulfill({status:204});
      return json({success:true,data:[]});
    }
    if (method === 'PATCH' && p === '/api/notifications') {
      assert.equal(url.search,'?scope=dispatch-chat');
      const body = req.postDataJSON();
      const {readIds,deliveredIds}=documentFor(req);
      if (otherOrder && body.orderId === otherOrder.id) {
        assert.deepEqual(body,{orderId:otherOrder.id,messageIds:['other-hold']});
        assert.ok(!readIds.has('other-hold'));
        readIds.add('other-hold');
        return json({success:true,keys:[]});
      }
      assert.deepEqual(body,{orderId:order.id,messageIds:body.messageIds});
      assert.ok(Array.isArray(body.messageIds) && body.messageIds.length > 0);
      if (missReceipt && body.messageIds.includes('m2')) {
        missReceipt = false;
        return json({success:false});
      }
      for (const id of body.messageIds) {
        assert.ok(deliveredIds.has(id),`回执指向未加载的买家消息 ${id}`);
        assert.ok(!readIds.has(id),`${width}px 重复回执 ${id}，来源 ${req.headers().referer}`);
        readIds.add(id);
      }
      return json({success:true,keys:[]});
    }
    writes.push(method + ' ' + p);
    if (method === 'POST' && p === base + '/revision') {
      const body = req.postDataJSON();
      attempts.push(body);
      if (attempts.length === 1) {
        followUp('m3',2,'边缘再补一点');
        followUp('m4',2,'文字要保留');
        followUp('m5',1,'上一张已确认');
        return json({success:false,message:'买家留言已更新'},409);
      }
      current.ticketState = 'resolved';
      Object.assign(thread,{workingTask:null,ticketProgress:null});
      return json({success:true,data:thread});
    }
    if (p === work && method === 'POST') {
      const data = await new Response(req.postDataBuffer(),{headers:req.headers()}).formData();
      assert.equal(data.get('ticketNo'),'2');
      assert.equal(data.get('deliveryVersion'),'1');
      assert.equal(data.get('target'),null);
      assert.match(data.get('clientId'),/^[0-9a-f-]{36}$/);
      dispatches.push({id:data.get('clientId'),last:data.get('buyerMessageId'),note:data.get('note')});
      if (dispatches.length === 1) {
        followUp('m6',2,'字体要保留手绘感');
        followUp('m7',2,'不要镂空');
        followUp('m8',1,'另一张不用改');
        return json({success:false,code:'BUYER_MESSAGE_CHANGED',message:'买家有新留言，请核对本工单最新要求后再提交'},409);
      }
      progress('manual','queued',14,'assigned');
      return json({success:true,jobId,status:'queued',route:'manual'});
    }
    if (p === work && method === 'PATCH') {
      assert.deepEqual(req.postDataJSON(),{deliveryVersion:1,jobVersion:thread.workingTask.jobVersion,ticketNo:2,
        ...(rejectNext ? {buyerMessageId:'m2'} : {buyerMessageId:'extra-handoff',additionalNote:transferExtra})});
      if (rejectNext) {
        rejectNext = false;
        progress('manual','processing',10,'working');
        return json({success:false,message:conflict},409);
      }
      progress('automation','queued',11,'assigned');
      return json({success:true,jobId,status:'queued',route:'automation'});
    }
    if (method === 'POST' && [work + '/staff-draft',work + '/manual-draft'].includes(p)) {
      const data = await new Response(req.postDataBuffer(),{headers:req.headers()}).formData();
      const manual = !!thread.workingTask;
      assert.equal(p,work + (manual ? '/manual-draft' : '/staff-draft'));
      assert.equal(data.get('version'),manual ? String(thread.workingTask.jobVersion) : null);
      assert.equal(data.get('deliveryVersion'),'1');
      assert.equal(data.get('ticketNo'),'2');
      assert.equal(data.get('buyerMessageId'),'m2');
      assert.match(data.get('clientId'),/^[0-9a-f-]{36}$/);
      assert.equal(data.get('effect').name,effect.name);
      assert.equal(data.get('psd')?.name,manual ? psd.name : undefined);
      progress('manual','review',8,'review',true);
      return json({success:true,status:'review',jobId});
    }
    throw new Error(`Unexpected write: ${method} ${p}`);
  });

  const ticket = page.getByRole('dialog',{name:'售后工单',exact:true});
  const panel = ticket.getByRole('region',{name:'工单 #2 进度'});
  const editor = page.getByRole('dialog',{name:'提交内部修稿'});
  const capture = async (label,dialog=ticket) => {
    await expect(dialog).toBeVisible();
    assert.ok(await dialog.evaluate(el => {
      const box = el.getBoundingClientRect();
      return box.left >= 0 && box.right <= innerWidth && box.top >= 0 && box.bottom <= innerHeight && el.scrollWidth <= el.clientWidth + 1;
    }),`${width}px ${label} 弹窗越界`);
    await page.screenshot({path:path.join(output,`${width}-${label}.png`),animations:'disabled'});
  };
  async function open() {
    await visit('aftersale');
    await button(page,'处理工单').click();
    const request = ticket.locator('[data-message-id="m2"]');
    await expect(button(ticket,'沟通记录')).toHaveAttribute('aria-pressed','true');
    await expect(button(request,'引用工单')).toBeInViewport();
    if (!order.revisionInProgress) {
      await expect(button(request,'安排修稿')).toBeInViewport();
      await expect(button(request,'解决工单')).toBeInViewport();
    }
  }
  async function openProgressOnly() {
    await visit('resolved');
    await button(page,'查看工单').click();
    await ticket.getByRole('combobox',{name:'切换售后工单'}).selectOption('2');
    await expect(button(ticket,'解决工单')).toHaveCount(0);
    await expect(panel).toContainText('针对第 1 次返稿');
    await expect(panel).toContainText(thread.messages.find(message=>message.ticketNo===2).text);
  }
  try {
    // A follow-up on a resolved ticket must not be answered on the only active repair.
    progress('manual','processing',3,'working');
    followUp('previous-question',1,'上次补的镜头区域是在哪一版？');
    thread.pendingReplyTickets=[1];
    const sent = [];
    const receiveReply = async route => {
      if (route.request().method() !== 'POST') return route.fallback();
      const body=route.request().postDataJSON();
      sent.push(body);
      thread.pendingReplyTickets=thread.pendingReplyTickets.filter(no=>no!==body.quotedTicket);
      const id='answer-'+sent.length;
      thread.messages.push({id,role:'admin',sender:{name:admin.username},text:body.description,quotedTicket:body.quotedTicket,isOwn:true,attachments:[],createdAt:now});
      timeline.push({kind:'message',id,version:1});
      await route.fulfill({json:{success:true,data:thread}});
    };
    await page.route(origin + base + '/revision',receiveReply);
    await open();
    await button(ticket,'沟通记录').click();
    const input = ticket.getByRole('textbox',{name:'消息'});
    await expect(button(ticket,'待回复 #1')).toBeVisible();
    await input.fill('镜头区域在第一次返稿中。');
    const composer = ticket.locator('form').filter({has:page.getByRole('textbox',{name:'消息'})});
    await expect(composer).toContainText('引用 #1');
    followUp('next-question',2,'左下角呢？');
    thread.pendingReplyTickets=[1,2];
    await refresh();
    await expect(ticket.locator('[data-message-id="next-question"]')).toBeVisible();
    await ticket.getByRole('combobox',{name:'定位待回复工单'}).selectOption('2');
    await expect(ticket.locator('[data-message-id="next-question"]')).toBeFocused();
    await expect(input).toHaveValue('镜头区域在第一次返稿中。');
    await expect(composer).toContainText('引用 #1');
    await capture('回复旧工单时新消息到达');
    await button(composer,'发送').click();
    await expect(input).toHaveValue('');
    await button(ticket,'待回复 #2').click();
    await expect(ticket.locator('[data-message-id="next-question"]')).toBeFocused();
    await expect(composer).toContainText('引用 #2');
    await capture('定位未回工单');
    await input.fill('左下角还在修改。');
    await expect(composer).toContainText('引用 #2');
    await button(composer,'取消').click();
    await expect(button(composer,'发送')).toBeDisabled();
    await composer.getByRole('combobox',{name:'选择要回复的工单'}).selectOption('2');
    await expect(input).toHaveValue('左下角还在修改。');
    await button(composer,'发送').click();
    await expect(input).toHaveValue('');
    assert.deepEqual(sent.map(r=>r.quotedTicket),[1,2]);
    await expect(button(ticket,'待回复 #2')).toHaveCount(0);
    // Neither a new question nor another operator's handoff may retarget a draft.
    current.ticketState='resolved';
    Object.assign(thread,{workingTask:null,ticketProgress:null});
    await refresh();
    await expect(ticket.getByText('2 张已解决',{exact:true})).toBeVisible();
    await input.fill('补充一下之前的说明。');
    followUp('later-question',1,'上次的文件可以重新下载吗？');
    thread.pendingReplyTickets=[1];
    await refresh();
    await expect(button(ticket,'待回复 #1')).toBeVisible();
    await expect(button(composer,'发送')).toBeDisabled();
    await expect(input).toHaveValue('补充一下之前的说明。');
    await composer.getByRole('combobox',{name:'选择要回复的工单'}).selectOption('2');
    await button(composer,'发送').click();
    await expect(input).toHaveValue('');
    await expect(button(ticket,'待回复 #1')).toBeVisible();
    followUp('handled-question',2,'这个角落再调整一下');
    progress('manual','processing',4,'working');
    await refresh();
    await expect(ticket.locator('[data-message-id="handled-question"]')).toBeVisible();
    await input.fill('可以在交付记录里下载。');
    await expect(composer).toContainText('引用 #1');
    await button(composer,'发送').click();
    await expect(input).toHaveValue('');
    assert.deepEqual(sent.map(r=>r.quotedTicket),[1,2,2,1]);
    await page.unroute(origin + base + '/revision',receiveReply);
    await button(ticket,'关闭工单窗口').click();
    tickets.splice(2); timeline.splice(4);
    delete thread.pendingReplyTickets;
    order.revisionInProgress=false;
    current.ticketState='open';
    Object.assign(thread,{workingTask:null,ticketProgress:null});

    await visit('aftersale');
    await button(page,'已解决 1').click();
    await expect(page.getByText('工单 #1 已解决',{exact:true})).toBeVisible();
    await expect(page.getByText('另有工单处理中',{exact:true})).toBeVisible();
    await expect(page.getByRole('article')).toContainText('手改交稿人');
    await button(page,'查看工单').click();
    const solved = ticket.getByRole('region',{name:'工单 #1 进度'});
    await expect(solved).toContainText(tickets[0].text);
    await expect(button(solved,'已交付 · 第 1 次返稿')).toBeVisible();
    await expect(button(ticket,'安排修稿')).toHaveCount(0);
    await capture('已解决与新申请并存');
    await solved.getByRole('combobox',{name:'切换售后工单'}).selectOption('2');
    await expect(panel).toContainText(current.text);
    await button(panel,'查看沟通').click();
    await expect(button(ticket,'安排修稿')).toBeVisible();
    await button(ticket,'安排修稿').click();
    const brief = editor.getByRole('textbox',{name:'修改要求'});
    await expect(brief).toHaveValue('');
    await button(editor,'关闭内部修稿').click();
    // Ticket 1 was delivered after ticket 2 closed in chat. Ticket 3 is still open.
    const past = minutes => new Date(Date.parse(now)-minutes*60000).toISOString();
    thread.messages = [
      {...tickets[0],createdAt:past(5)}, {...current,ticketState:'resolved',createdAt:past(4)},
      {id:'close2',role:'admin',isOwn:true,sender:{name:admin.username},attachments:[],resolvesTicket:2,text:'工单二已说明',createdAt:past(3)},
      {...current,id:'m3-new',ticketNo:3,text:'请调整线条'},
    ];
    thread.timeline = [{...delivery(0),at:past(6)},...['m1','m2','close2'].map(id=>({kind:'message',id,version:0})),
      {...delivery(1),at:past(1)},{kind:'message',id:'m3-new',version:1}];
    await visit('resolved');
    await expect(page.getByRole('article')).toContainText('共 2 张已解决');
    await button(page,'查看工单').click();
    const switcher = solved.getByRole('combobox',{name:'切换售后工单'});
    await expect(switcher).toHaveValue('1');
    await expect(button(solved,'已交付 · 第 1 次返稿')).toBeVisible();
    await capture('先开后结默认工单');
    await switcher.selectOption('2');
    await expect(button(panel,'查看解决说明')).toBeVisible();
    await visit('aftersale');
    await button(page,'处理工单').click();
    await expect(ticket.locator('[data-message-id="m3-new"]')).toContainText('请调整线条');
    await expect(ticket.locator('[data-message-id="m3-new"]')).toBeInViewport();
    await button(ticket,'关闭工单窗口').click();
    Object.assign(thread,{messages:tickets,timeline});
    const originalRequest=current.text;
    current.text='整单改成实底，不要镂空。';
    await open();
    await button(ticket,'安排修稿').click();
    await expect(brief).toHaveValue('整单改为实底，不要镂空，其他不变。');
    await brief.fill('保留背景颜色，整单做实底。');
    await button(editor,'上传手改稿').click();
    await expect(brief).not.toBeVisible();
    await button(editor,'交给接单画师').click();
    await expect(brief).toHaveValue('保留背景颜色，整单做实底。');
    assert.equal(dispatches.length,0);
    await button(editor,'关闭内部修稿').click();
    current.text=originalRequest;
    await button(ticket,'关闭工单窗口').click();
    for (const state of ['open','processing','failed']) {
      const manual = state !== 'open';
      if (manual) {
        order.materialTemplate = null;
        progress('manual',state,7,state === 'failed' ? 'paused' : 'working');
      }
      if (state==='processing') missReceipt = true;
      await open();
      if (state==='processing') {
        await expect.poll(()=>missReceipt).toBe(false);
        await refresh();
        await expect.poll(()=>readIds.has('m2')).toBe(true);
      }
      if (manual) {
        const format = ticket.getByText('全屏图（菲林壳）',{exact:true});
        await expect(format).toBeVisible();
        assert.ok(await format.evaluate(el=>el.scrollWidth<=el.clientWidth+1),'工单模板名不应截断');
      }
      if (state === 'failed') {
        await button(ticket,'售后进度').click();
        await expect(panel).toContainText('待平台跟进');
        await button(panel,'查看沟通').click();
        await expect(button(ticket,'转交自动画师')).toHaveCount(0);
      }
      await button(ticket,manual ? '上传手改稿' : '安排修稿').click();
      if (!manual) await button(editor,'上传手改稿').click();
      const submit = button(editor,'提交审核');
      await expect(submit).toBeDisabled();
      await editor.getByLabel('效果图文件').setInputFiles(effect);
      const layer = editor.getByLabel('PSD 文件');
      if (manual) {
        if (state === 'processing') await expect(editor).toContainText('画师已接手');
        else await expect(button(editor,'转交自动画师')).toHaveCount(0);
        await expect(submit).toBeDisabled();
        await layer.setInputFiles(psd);
      } else await expect(layer).toHaveCount(0);
      await capture(state === 'failed' ? '中断后补交' : manual ? '双文件修稿' : '仅效果图修稿',editor);
      await submit.click();
      await expect(editor).toContainText('手改稿已上传，等待审核。');
      await expect(button(editor,'打开审稿')).toBeVisible();
      if (manual) {
        await button(editor,'关闭内部修稿').click();
        if (state === 'processing') {
          await ticket.getByRole('textbox').fill('正在核对左侧花纹。');
          await button(ticket,'售后进度').click();
        }
        await button(ticket,'去审核').click();
      } else await button(editor,'打开审稿').click();
      const review = page.getByRole('dialog',{name:'彩绘审稿'});
      const count = manual ? 2 : 1;
      await expect(review.getByRole('region',{name:'本轮买家要求'})).toContainText(current.text);
      await expect(review.getByText(`第 ${count} 次提审`,{exact:true})).toBeVisible();
      await expect(review.getByRole('region',{name:'原图与成稿对比'})).toContainText('最新待审 · V8');
      await expect(ticket).toHaveCount(0);
      if (state === 'processing') {
        const before = progressReads;
        const sync = page.waitForResponse(response=>response.url()===origin+base+'/revision?review=1');
        await refresh();
        await sync;
        followUp('other-ticket-question',1,'第一次的文件还在吗？');
        thread.pendingReplyTickets=[1];
        await button(review,'联系买家').click();
        await expect(ticket).toHaveCount(1);
        await expect(ticket.getByRole('textbox')).toHaveValue('');
        await expect(button(ticket,'待回复 #1')).toBeVisible();
        await expect(composer).toContainText('引用 #2');
        await button(ticket,'关闭工单窗口').click();
        await button(review,'退回修改').click();
        await button(review,'向买家要清晰图').click();
        await expect(input).toHaveValue(/清晰照片/);
        await expect(composer).toContainText('引用 #2');
        await capture('审稿补图不误回其他工单');
        await button(ticket,'关闭工单窗口').click();
        await expect(ticket).toHaveCount(0);
        await button(review,'收起修改').click();
        tickets.pop(); timeline.pop();
        delete thread.pendingReplyTickets;
        assert.equal(progressReads,before,'审稿期间不应重复加载底层工单');
      }
      await capture(manual ? '工单打开审稿' : '提审后打开审稿',review);
      await button(review,'关闭审稿').click();
      await expect(review).toBeHidden();
      await button(ticket,'售后进度').click();
      await expect(panel.getByRole('combobox',{name:'切换售后工单'}).locator('option:checked')).toHaveText('工单 #2 · 修改稿待审核');
      await expect(panel.getByRole('listitem').filter({hasText:'提审记录'})).toContainText(`已提审 ${count} 次 · 待审 V8 · 手改稿`);
      await expect(panel).not.toContainText('当前进度');
      await expect(button(ticket,'去审核')).toBeVisible();
      await expect(button(ticket,'上传手改稿')).toHaveCount(0);
      await capture(state === 'failed' ? '中断后待审' : manual ? '接手后待审' : '直接提审');
      if (state === 'processing') {
        await button(ticket,'沟通记录').click();
        await expect(ticket.getByRole('textbox')).toHaveValue('正在核对左侧花纹。');
        await ticket.getByRole('textbox').fill('');
      }
    }

    // Another reviewer acts between the ticket poll and the work dialog's GET.
    for (const transferred of [true,false]) {
      progress('manual','queued',9,'assigned');
      await open();
      if (transferred) progress('automation','queued',10,'assigned');
      else progress('manual','review',10,'review',true);
      await button(ticket,transferred ? '转交自动画师' : '上传手改稿').click();
      await expect(editor.getByRole('alert')).toContainText('修稿任务已更新');
      await expect(editor.getByLabel('效果图文件')).toHaveCount(0);
      await expect(button(editor,'确认转交')).toHaveCount(0);
      await capture(transferred ? '已由他人转交' : '已由他人提审',editor);
      await button(editor,'返回工单查看最新状态').click();
      await expect(button(ticket,transferred ? '查看画师进度' : '去审核')).toBeVisible({timeout:2500});
      await expect(button(ticket,'上传手改稿')).toHaveCount(0);
    }

    progress('manual','queued',9,'assigned');
    await open();
    rejectNext = true;
    approvedPlate = true;
    await button(ticket,'转交自动画师').click();
    await expect(editor).toContainText('按已确认平面制版');
    const extra = editor.getByRole('textbox',{name:'转交补充说明'});
    await expect(extra).toHaveCount(0);
    await button(editor,'确认转交').click();
    await expect(editor.getByRole('alert')).toContainText(conflict);
    await expect(button(editor,'确认转交')).toHaveCount(0);
    await capture('版本冲突',editor);
    await button(editor,'返回工单查看最新状态').click();
    await button(ticket,'售后进度').click();
    await expect(panel).toContainText('画师已接手');
    await button(panel,'查看沟通').click();
    approvedPlate = false;
    await button(ticket,'转交自动画师').click();
    await expect(editor).toContainText('原画师将无法再提交本轮稿件');
    await expect(editor).toContainText(transferBrief);
    await expect(editor).toContainText('原附件 1 份');
    await expect(extra).toHaveValue('');
    await extra.fill(transferExtra);
    await button(editor,'上传手改稿').click();
    await button(editor,'转交自动画师').click();
    await expect(extra).toHaveValue(transferExtra);
    followUp('extra-handoff',2,'保留右下角的字，稍后回我消息。');
    await refresh();
    await expect(button(editor,'确认转交')).toBeDisabled();
    await button(editor,'核对新留言').click();
    await expect(extra).toHaveValue(transferExtra);
    await expect(button(editor,'确认转交')).toBeInViewport();
    await capture('核对转交要求',editor);
    await button(editor,'确认转交').click();
    await expect(editor).toContainText('修稿任务已提交至制作队列');
    await button(editor,'关闭内部修稿').click();
    await button(ticket,'售后进度').click();
    await expect(panel).toContainText('待画师接手');
    await expect(button(ticket,'查看画师进度')).toBeVisible();
    await expect(button(ticket,'转交自动画师')).toHaveCount(0);
    await capture('已转交');
    await button(ticket,'稿件与交付').click();
    const history = ticket.getByRole('region',{name:'稿件与交付'});
    async function expectThumbnails(count) {
      const thumbnails = history.getByRole('button',{name:/^放大.*效果图$/,disabled:false}).locator('img');
      await expect(thumbnails).toHaveCount(count);
      await thumbnails.evaluateAll(images => Promise.all(images.map(image => image.decode())));
    }
    await expect(history).toContainText('新稿尚未交付');
    await expect(history).toContainText('上次交付 · 第 1 次返稿');
    await expectThumbnails(2);
    await capture('返稿处理中');
    assert.deepEqual(writes,['POST '+work+'/staff-draft','POST '+work+'/manual-draft','POST '+work+'/manual-draft','PATCH '+work,'PATCH '+work]);
    assert.deepEqual(errors,[]);
    assert.equal(tickets.pop().id,'extra-handoff');
    timeline.pop();

    // The thread polls faster than the order list; only the thread knows V2 is delivered.
    Object.assign(current,{ticketState:'resolved',ticketDelivery:2});
    Object.assign(thread,{workingTask:null,ticketProgress:null});
    timeline.push(delivery(2));
    await expect(history).toContainText('第 2 次返稿',{timeout:10000});
    await expectThumbnails(3);
    await capture('工单先于列表更新');
    await expect(history.getByRole('heading').first()).toHaveText('最新交付 · 第 2 次返稿');
    await expect(history).not.toContainText(/上次交付|新稿尚未交付/);
    await button(ticket,'售后进度').click();
    await expect(button(panel,'已交付 · 第 2 次返稿')).toBeVisible();
    // A buyer adds two requirements after the last poll but before text-only resolution.
    timeline.pop();
    current.ticketDelivery = null;
    progress('manual','processing',13,'working');
    await openProgressOnly();
    assert.equal(readIds.size,0,'仅查看售后进度和稿件不标记聊天已读');
    await button(panel,'查看沟通').click();
    await button(ticket,'解决工单').click();
    const reply = ticket.getByPlaceholder('填写解决说明给买家…');
    const close = button(ticket,'回复并解决 #2');
    await reply.fill('沿用上次交付稿。');
    await close.click();
    await expect(ticket.getByRole('alert')).toContainText('新增 2 条留言');
    await expect(reply).toHaveValue('沿用上次交付稿。');
    await expect(close).toBeDisabled();
    await capture('关闭工单前新留言');
    await button(ticket,'核对新留言').click();
    await expect(ticket.locator('[data-message-id="m3"]')).toBeInViewport();
    await expect.poll(()=>readIds.has('m3')).toBe(true);
    await expect(close).toBeEnabled();
    await reply.fill('已核对边缘和文字。');
    await close.click();
    await expect(reply).toHaveCount(0);
    assert.deepEqual(attempts.map(a=>[a.resolvesTicket,a.jobVersion,a.buyerMessageId]),[[2,13,'m2'],[2,13,'m4']]);
    assert.notEqual(attempts[0].clientId,attempts[1].clientId);

    // Replay the same conversation at dispatch time, with attachments on two different notes.
    current.ticketState = 'open';
    order.revisionInProgress = false;
    thread.messages.find(m=>m.id==='m3').attachments = [{url:photo,name:'边缘.jpg'}];
    thread.messages.find(m=>m.id==='m4').attachments = [{url:'/fixture/buyer.psd',name:'文字.psd',kind:'psd'}];
    await open();
    await button(ticket,'售后进度').click();
    await expect(panel).toContainText('文字要保留');
    await expect(panel).not.toContainText('上一张已确认');
    await expect(panel).not.toContainText('提审后新增');
    await capture('派修前最新补充');
    await button(panel,'买家补充 · 2 条').click();
    await expect(ticket.locator('summary').filter({hasText:'工单记录'})).toHaveText('工单记录 · 共 2 张 · 1 张未结');
    await expect(ticket.locator('[data-message-id="m4"]')).toBeFocused();
    await expect(ticket.locator('[data-message-id="m4"]')).toBeInViewport();
    await button(ticket,'安排修稿').click();
    const notes = editor.getByRole('region',{name:'本工单买家留言'});
    await expect(notes).toContainText(current.text);
    await expect(notes).toContainText('边缘再补一点');
    await expect(notes).toContainText('文字要保留');
    await expect(notes).not.toContainText(/补齐镜头区域|上一张已确认/);
    await expect(notes.getByRole('link',{name:'下载 PSD 文字.psd'})).toHaveAttribute('href','/fixture/buyer.psd');
    await button(notes,'放大查看边缘.jpg').click();
    await button(page,'关闭截图预览').click();
    const note = editor.getByRole('textbox',{name:'修改要求'});
    const send = button(editor,'提交修稿要求');
    const draft = '把左下角花纹补齐，文字保留。';
    await note.fill(draft);
    await send.click();
    await expect(editor.getByRole('alert')).toContainText('新增 2 条留言');
    await expect(button(editor,'上传附件')).toHaveText('上传附件');
    await expect(button(editor,'上传附件')).toBeDisabled();
    await expect(note).toHaveValue(draft);
    await expect(send).toBeDisabled();
    await expect(notes).toContainText('字体要保留手绘感');
    await expect(notes).toContainText('不要镂空');
    await expect(notes).not.toContainText('另一张不用改');
    await capture('派修前新留言',editor);
    await button(editor,'核对新留言').click();
    await expect(note).toHaveValue(draft);
    await expect(send).toBeEnabled();
    const edited = `${draft}保留手绘感，实底不镂空。`;
    await note.fill(edited);
    await send.click();
    await expect(editor).toContainText('修稿任务已发给接单画师。');
    assert.deepEqual(dispatches.map(d=>[d.last,d.note]),[['m4',draft],['m7',edited]]);
    assert.notEqual(dispatches[0].id,dispatches[1].id);
    await button(editor,'关闭内部修稿').click();
    await button(ticket,'售后进度').click();
    await expect(panel).toContainText('待画师接手');

    // Two tickets share one job. Only a later buyer note on the pending draft's ticket should prompt review.
    const ago = minutes => new Date(Date.parse(now) - minutes*60000).toISOString();
    const reviewer = {name:admin.username,id:admin.id};
    const buyerNote = (id,quotedTicket,text,minutes) => ({id,quotedTicket,text,createdAt:ago(minutes),role:'buyer',sender:current.sender,attachments:[]});
    order.materialTemplate = null;
    progress('manual','review',8,'review',true);
    const messages = [{...tickets[0],createdAt:ago(45)},{...current,createdAt:ago(30)},
      buyerNote('prior',2,'底色保留浅蓝。',12),buyerNote('other',1,'镜头区域已确认。',5),
      buyerNote('question',2,'修改稿画好了吗？',4)];
    thread.messages = messages;
    thread.timeline = [{...delivery(0),at:ago(50)},{kind:'message',id:'m1',version:0},
      {...delivery(1),at:ago(35)},...messages.slice(1).map(({id})=>({kind:'message',id,version:1}))];
    ticketReviews = [
      {ticketNo:1,kind:'assigned',version:2,at:ago(44),by:reviewer},
      {ticketNo:1,kind:'submitted',version:3,number:1,at:ago(38),by:{name:'首轮画师'},deliveryVersion:1},
      {ticketNo:2,kind:'assigned',version:5,at:ago(29),by:reviewer},
      {ticketNo:2,kind:'submitted',version:6,number:1,at:ago(20),by:{name:order.designerName}},
      {ticketNo:2,kind:'returned',version:6,at:ago(16),by:reviewer},
      {ticketNo:2,kind:'submitted',version:8,number:2,at:ago(9),by:reviewer,handEdited:true},
    ];
    async function checkProgress(region,labels) {
      for (const label of labels) {
        const item = region.getByText(label).first();
        await expect(item).toBeVisible();
        await item.scrollIntoViewIfNeeded();
        await expect(item).toBeInViewport();
      }
      assert.ok(await region.evaluate(el=>el.scrollWidth<=el.clientWidth+1 && document.documentElement.scrollWidth<=innerWidth+1),
        `${width}px 工单进度横向溢出`);
    }
    await openProgressOnly();
    await checkProgress(panel,['发起派修','第 1 次提审 · V6','退回修改 · V6','第 2 次提审 · V8','手改稿','待审 V8']);
    await expect(panel.locator('time').first()).toHaveText(/\d+:\d\d:\d\d$/);
    await expect(panel).toContainText('底色保留浅蓝。');
    await expect(button(panel,'买家补充 · 1 条')).toBeVisible();
    await expect(button(panel,'其他沟通 · 1 条')).toBeVisible();
    await expect(panel).not.toContainText(/采用 V3|镜头区域已确认|提审后新增/);
    await capture('第二次提审待审');
    messages.push(buyerNote('late',2,'补上右下角的金线。',3));
    thread.timeline.push({kind:'message',id:'late',version:1});
    const late = button(panel,'提审后新增 1 条补充');
    await expect(late).toBeVisible();
    await expect(button(panel,'买家补充 · 2 条')).toBeVisible();
    await panel.getByRole('combobox',{name:'切换售后工单'}).selectOption('1');
    await checkProgress(solved,['第 1 次提审 · V3','采用 V3']);
    await expect(button(solved,'已交付 · 第 1 次返稿')).toBeVisible();
    await expect(solved).toContainText('镜头区域已确认。');
    await expect(solved).not.toContainText(/V6|V8|提审后新增|补上右下角的金线/);
    await expect(button(ticket,'去审核')).toHaveCount(0);
    await capture('已解决采用稿');
    await solved.getByRole('combobox',{name:'切换售后工单'}).selectOption('2');
    await checkProgress(panel,['第 2 次提审 · V8','提审后新增 1 条补充']);
    await expect(panel).not.toContainText(/采用 V3|镜头区域已确认/);
    await expect(button(ticket,'去审核')).toBeVisible();
    assert.equal(readIds.size,0,'切换进度不得提前将补充标为已读');
    await capture('待审后新增补充');
    await late.click();
    const target = ticket.locator('[data-message-id="late"]');
    await expect(target).toBeFocused();
    await expect(target).toBeInViewport();
    await expect(target).toContainText('补上右下角的金线。');
    await expect.poll(()=>readIds.has('late')).toBe(true);
    await capture('定位待审后补充');
    await button(ticket,'售后进度').click();
    await button(panel,'其他沟通 · 1 条').click();
    await expect(ticket.locator('[data-message-id="question"]')).toBeFocused();
    await button(ticket,'售后进度').click();
    await panel.getByRole('combobox',{name:'切换售后工单'}).selectOption('1');
    await button(solved,'已交付 · 第 1 次返稿').click();
    const published = ticket.getByRole('article').filter({has:button(page,'查看工单 #1')});
    await expect(published).toBeFocused();
    await expect(published).toContainText('上次交付 · 第 1 次返稿');
    messages[1].text = '请完整保留原来的细节。'.repeat(180);
    ticketReviews[2].version = 4;
    ticketReviews.splice(3,0,
      {ticketNo:2,kind:'reassigned',version:4,at:ago(29),by:reviewer},
      {ticketNo:2,kind:'submitted',version:5,number:1,at:ago(28),by:{name:'早期画师'}},
      {ticketNo:2,kind:'returned',version:5,at:ago(22),by:reviewer});
    ticketReviews[6].number=2;
    ticketReviews[8].number=3;
    ticketReviews.splice(6,0,
      {ticketNo:2,kind:'started',version:5,at:ago(21),by:{name:'首位接手画师'}},
      {ticketNo:2,kind:'interrupted',version:5,at:ago(20)},
      {ticketNo:2,kind:'started',version:6,at:ago(20),by:{name:order.designerName},plate:true});
    thread.ticketProgress.reviewCount=3;
    await open();
    await button(ticket,'售后进度').click();
    await expect(panel.getByText('第 3 次提审 · V8')).toBeInViewport();
    await capture('长留言第三次提审');
    const earlier = panel.getByText('第 1 次提审 · V5');
    await expect(earlier).not.toBeVisible();
    await panel.getByText('更早的处理记录',{exact:false}).click();
    await checkProgress(panel,['第 1 次提审 · V5','早期画师','转交画师','发起派修','接手修稿','首位接手画师','制作中断','接手制版']);
    await capture('展开早期改稿');
    await button(panel,'查看沟通').click();
    await expect(ticket.locator('[data-message-id="m2"]')).toContainText(messages[1].text);
    await expect.poll(()=>readIds.has('m2')).toBe(true);
    await button(ticket,'关闭工单窗口').click();

    // Counts still invalidate a draft but must not be exposed in a customer reply.
    const beforeQuestions = {...thread};
    thread.messages = [messages[0],{...messages[1],text:'补齐花纹。'},buyerNote('how-many',2,'提审了几次？修改稿改好了吗？',0)];
    thread.timeline = [...thread.timeline.slice(0,4),{kind:'message',id:'how-many',version:1}];
    thread.replyFacts = {status:'completed',stage:'review',revision:'d'.repeat(64)};
    await open();
    await button(ticket,'沟通记录').click();
    const proposed = button(ticket,'采用拟答');
    await expect(proposed).toBeVisible();
    await expect(ticket).toContainText('您可以在订单里查看已收到的稿件');
    await capture('当前工单提审次数拟答');
    await proposed.click();
    const msg = ticket.getByRole('textbox',{name:'消息'});
    await expect(msg).toHaveValue(/已收到的稿件.*还在处理中/);
    thread.replyFacts.revision='e'.repeat(64);
    thread.ticketProgress={...thread.ticketProgress,reviewCount:4};
    await refresh();
    await expect(button(ticket,'发送')).toBeDisabled();
    await expect(msg).not.toHaveValue(/提审|审核/);
    await button(ticket,'核对后自行回复').click();
    await msg.fill('');
    await expect(ticket).toContainText('您可以在订单里查看已收到的稿件');
    await button(ticket,'关闭工单窗口').click();
    delete thread.replyFacts;
    Object.assign(thread,beforeQuestions);

    // A buyer can pause work while a reviewer is selecting a file. Preserve the unsent draft,
    // leave the chat usable and never submit or reopen the editor automatically on resume.
    const originalThread = {...thread};
    const writesBeforePause = writes.length;
    progress('manual','processing',17,'working');
    thread.messages = [messages[0],{...messages[1],text:'请补齐金色线条。'}];
    thread.timeline = [...thread.timeline.slice(0,4)];
    await open();
    await button(ticket,'上传手改稿').click();
    await editor.getByLabel('效果图文件').setInputFiles(effect);
    await editor.getByLabel('PSD 文件').setInputFiles(psd);
    await expect(button(editor,'提交审核')).toBeEnabled();
    thread.messages.push(buyerNote('pause-edit',2,'先暂停，右下角还要核实。',0));
    thread.timeline.push({kind:'message',id:'pause-edit',version:1});
    thread.intervention = {messageId:'pause-edit',buyerMessageId:'pause-edit',canResume:true,willQueue:false};
    await refresh();
    await expect(editor).toBeHidden();
    await expect(ticket).toContainText('修稿草稿已保留在此窗口');
    await expect(button(ticket,'继续修稿')).toHaveCount(0);
    await button(ticket,'查看原留言').click();
    await expect(ticket.locator('[data-message-id="pause-edit"]')).toBeInViewport();
    await expect.poll(()=>readIds.has('pause-edit') && readIds.has('m2')).toBe(true);
    await ticket.getByRole('textbox',{name:'消息'}).focus();
    await expect(ticket.getByRole('textbox',{name:'消息'})).toBeFocused();
    page.once('dialog',dialog=>dialog.dismiss());
    await button(ticket,'关闭工单窗口').click();
    await expect(ticket).toBeVisible();
    await capture('暂停保留手改稿');
    delete thread.intervention;
    await refresh();
    await expect(button(ticket,'继续修稿')).toBeEnabled();
    await expect(editor).toBeHidden();
    await button(ticket,'继续修稿').click();
    await expect(editor).toContainText(effect.name);
    await expect(editor).toContainText(psd.name);
    await expect(button(editor,'提交审核')).toBeDisabled();
    await capture('继续手改核对新留言',editor);
    await button(editor,'核对新留言').click();
    await expect(button(editor,'提交审核')).toBeEnabled();
    assert.equal(writes.length,writesBeforePause,'暂停与恢复不得自动提交手改文件或回复');
    await button(editor,'关闭内部修稿').click();
    await button(ticket,'关闭工单窗口').click();
    Object.assign(thread,originalThread);

    // An intervention takes precedence over the draft on a ticket, even if the chat was read.
    order.intervention = true;
    order.artworkReview = {id:jobId,status:'review'};
    thread.intervention = {messageId:'m2',buyerMessageId:'late',canResume:false,willQueue:false};
    messages[1].text = '请先暂停，我要找人工确认。';
    await visit('aftersale');
    const row = page.getByRole('article').filter({hasText:order.orderNumber});
    await expect(button(row,'处理留言')).toBeVisible();
    await row.locator('time').first().click();
    await expect(ticket.getByRole('log')).toBeVisible();
    await expect(ticket).toContainText('已暂停，等待处理');
    await expect(ticket.getByRole('checkbox',{name:/解除暂停/})).toHaveCount(0);
    await expect(ticket.getByRole('button',{name:/安排修稿|上传手改稿|解决工单|转交自动画师/})).toHaveCount(0);
    await capture('售后暂停优先沟通');
    await button(ticket,'关闭工单窗口').click();

    // The trigger and latest buyer response are separate locks. Keep both pinned until explicit review.
    Object.assign(order,{status:'in_progress',deliveredAt:null,hasOpenTickets:false,hasAfterSale:false,
      revisionInProgress:false,hasOrderConversation:true,artworkReview:{id:jobId,status:'queued'}});
    Object.assign(thread,{workingTask:null,ticketProgress:null,messages:[],timeline:[],productionWait:{version:15,until:null},
      intervention:{messageId:'hold',buyerMessageId:'details',canResume:true,willQueue:true}});
    function appendChat(id,text,role='buyer',attachments=[]) {
      thread.messages.push({id,text,role,attachments,beforeDelivery:true,createdAt:now,isOwn:role==='admin',
        sender:role==='buyer' ? current.sender : reviewer});
      thread.timeline.push({kind:'message',id,version:null});
    }
    appendChat('hold','先别做，我需要人工处理。');
    appendChat('details','想确认这张的底色。');
    const replies = [];
    await page.route(origin + '/api/upload/file',route => route.fulfill({json:{success:true,data:{url:photo}}}));
    await page.route(origin + base + '/revision',async route => {
      if (route.request().method() !== 'POST') return route.fallback();
      const body = route.request().postDataJSON();
      replies.push(body);
      if (replies.length === 2) {
        appendChat('color','底色调整成米白，不要镂空。');
        thread.intervention.buyerMessageId = 'color';
        return route.fulfill({status:409,json:{success:false,message:'买家留言已更新，请核对后再解除暂停'}});
      }
      if (body.replyToMessageId==='finish-race') {
        appendChat('finish-extra','还有右下角的小字也要留下。');
        return route.fulfill({status:409,json:{success:false,message:'买家留言已更新，请重新核对'}});
      }
      if (body.resumeIntervention) {
        order.intervention = false;
        thread.intervention = null;
      }
      appendChat('sent-'+replies.length,body.description,'admin',body.attachments);
      return route.fulfill({json:{success:true,data:thread}});
    });
    await visit('intervention');
    await expect(row).toContainText('待跟进');
    await button(row,'处理留言').click();
    const chat = page.getByRole('dialog',{name:'订单沟通',exact:true});
    const field = chat.getByRole('textbox',{name:'消息'});
    const resume = chat.getByRole('checkbox',{name:/解除暂停/});
    const confirm = button(chat,'回复并解除暂停');
    const acknowledge = button(chat,'核对新留言');
    await expect(chat).toContainText('已暂停，等待处理');
    await expect(chat.getByRole('combobox',{name:'等待买家回复'})).toHaveCount(0);
    await button(chat,'查看原留言').click();
    await expect(chat.locator('[data-message-id="hold"]')).toBeFocused();
    await expect(resume).not.toBeChecked();
    await field.fill('您想保留原来的底色吗？');
    await button(chat,'发送').click();
    await expect(chat.getByRole('log')).toContainText('您想保留原来的底色吗？');
    await expect(chat).toContainText('已暂停，等待处理');
    assert.equal(replies.length,1);
    assert.equal(replies[0].resumeIntervention,undefined);
    assert.equal(replies[0].buyerMessageId,undefined);
    await resume.check();
    await expect(chat).toContainText('解除后将重新排队');
    await chat.getByLabel('选择附件文件').setInputFiles(effect);
    const remove = button(chat,'移除'+effect.name);
    await expect(remove).toBeEnabled();
    await expect(confirm).toBeDisabled();
    const answer = '底色按原图处理，已标在附件里。';
    await field.fill(answer);
    await confirm.click();
    await expect(chat.getByRole('alert')).toContainText('买家留言已更新');
    await expect(chat.locator('[data-message-id="color"]')).toContainText('底色调整成米白，不要镂空。');
    await expect(resume).not.toBeChecked();
    await expect(button(chat,'发送')).toBeVisible();
    await expect(field).toHaveValue(answer);
    await expect(remove).toBeEnabled();
    await capture('解除暂停时买家追加',chat);
    await button(chat,'最新留言').click();
    await expect(chat.locator('[data-message-id="color"]')).toBeInViewport();
    await resume.check();
    thread.intervention.canResume = false;
    await refresh();
    await expect(acknowledge).toBeVisible();
    await expect(confirm).toBeDisabled();
    thread.intervention.canResume = true;
    thread.messages[1].text = '接待人重新接手后仍需核对底色。';
    await refresh();
    await expect(chat.getByRole('log')).toContainText(thread.messages[1].text);
    await expect(confirm).toBeDisabled();
    await acknowledge.click();
    await expect(resume).not.toBeChecked();
    await resume.check();
    appendChat('second-hold','还要人工核对文字，确认后再继续。');
    Object.assign(thread.intervention,{messageId:'second-hold',buyerMessageId:'second-hold'});
    await refresh();
    await expect(acknowledge).toBeVisible({timeout:10000});
    await expect(confirm).toBeDisabled();
    assert.equal(replies.length,2,'不能在刷新后自动重发旧回复');
    await acknowledge.click();
    await expect(resume).not.toBeChecked();
    await expect(field).toHaveValue(answer);
    await expect(remove).toBeEnabled();
    const revised = '文字已经核对，底色改为米白，不镂空。';
    await field.fill(revised);
    await resume.check();
    await capture('重新核对后解除暂停',chat);
    await confirm.click();
    await expect(chat.getByRole('log')).toContainText(revised);
    await expect(chat).not.toContainText('已暂停，等待处理');
    await expect(resume).toHaveCount(0);
    await expect(field).toHaveValue('');
    await expect(remove).toHaveCount(0);
    assert.deepEqual(replies.slice(1).map(r=>[r.resumeIntervention,r.buyerMessageId,r.description,r.attachments[0]?.name]),
      [['hold','details',answer,effect.name],['second-hold','second-hold',revised,effect.name]]);
    assert.notEqual(replies[1].clientId,replies[2].clientId);

    // A reply suggestion is only a draft. Poll and POST conflicts must preserve edits without resending.
    const adopt=button(chat,'采用拟答'), sendReply=button(chat,'发送');
    thread.replyFacts={status:'in_progress',hollow:false,stage:'working',delivery:'psd',revision:'a'.repeat(64)};
    appendChat('ask-progress','请问画到哪了？');
    appendChat('ask-files','请问，这单包含 PSD 吗？');
    await field.fill('已经在写的回复');
    await refresh();
    await expect(chat.locator('[data-message-id="ask-files"]')).toBeVisible();
    await expect(adopt).toHaveCount(0);
    await expect(field).toHaveValue('已经在写的回复');
    await field.fill('');
    await expect(adopt).toBeVisible();
    await expect(sendReply).toBeDisabled();
    const combinedReply='这张图正在制作中。这单选的是高清成稿和分层 PSD。';
    await expect(chat.getByText(combinedReply,{exact:true})).toBeVisible();
    await capture('连续咨询合并拟答',chat);
    await adopt.click();
    await expect(field).toHaveValue(combinedReply);
    await expect(adopt).toHaveCount(0);
    assert.equal(replies.length,3);
    await field.fill('已经在画了，这单包含分层 PSD 和高清图。');
    await sendReply.click();
    await expect(field).toHaveValue('');
    assert.equal(replies[3].replyToMessageId,'ask-files');
    assert.equal(replies[3].replyFactsRevision,thread.replyFacts.revision);
    assert.equal(replies[3].description,'已经在画了，这单包含分层 PSD 和高清图。');
    appendChat('ask-stage','进度怎么样？');
    await refresh();
    await adopt.click();
    await expect(field).toHaveValue(/正在制作/);
    const earlierDraft=await field.inputValue();
    Object.assign(thread.replyFacts,{stage:'review',revision:'b'.repeat(64)});
    await refresh();
    await expect(sendReply).toBeDisabled();
    await expect(field).toHaveValue(earlierDraft);
    await expect(chat.getByRole('alert')).toContainText('拟答草稿已保留');
    await field.fill('');
    await expect(chat).toContainText('还在处理中，完成后会发给您');
    await adopt.click();
    appendChat('more','画稿上的字还需要改。');
    await refresh();
    await expect(sendReply).toBeDisabled();
    await expect(field).toHaveValue(/还在处理中/);
    await button(chat,'核对后自行回复').click();
    await expect(chat.locator('[data-message-id="more"]')).toBeFocused();
    await field.fill('');
    await expect(adopt).toHaveCount(0);
    assert.equal(replies.length,4);
    appendChat('checked','请确认一下这单的印刷工艺。','admin');
    appendChat('finish-race','这单是镂空的吗？');
    await refresh();
    await adopt.click();
    await field.fill('这单选的是实底。');
    await sendReply.click();
    await expect(chat.locator('[data-message-id="finish-extra"]')).toBeVisible();
    await expect(sendReply).toBeDisabled();
    await expect(field).toHaveValue('这单选的是实底。');
    await capture('拟答提交时买家追加',chat);
    await field.fill('');
    assert.equal(replies.length,5);
    appendChat('ack-template','已记录右下角的小字。','admin');
    appendChat('ask-template','这单用的是哪个模板？');
    Object.assign(thread.replyFacts,{template:'全屏图',revision:'c'.repeat(64)});
    await refresh();
    const chatHeader=chat.locator('header');
    await expect(chatHeader).toContainText('全屏图（菲林壳）');
    await adopt.click();
    const presetAnswer='订单里选的是全屏图（菲林壳）通用 PSD 模板。';
    await expect(field).toHaveValue(presetAnswer);
    await expect(sendReply).toBeEnabled();
    Object.assign(thread.replyFacts,{template:'custom',revision:'d'.repeat(64)});
    await refresh();
    await expect(sendReply).toBeDisabled();
    await expect(field).toHaveValue(presetAnswer);
    await expect(chatHeader).toContainText('买家上传模板');
    await expect(chatHeader).not.toContainText('全屏图');
    await expect(chat.getByRole('alert')).toContainText('拟答草稿已保留');
    await field.fill('');
    const customAnswer='订单里选的是您上传的 PSD 模板。';
    await expect(chat.getByText(customAnswer,{exact:true})).toBeVisible();
    await expect(chat).not.toContainText(presetAnswer);
    await capture('换模板后重新拟答',chat);
    await adopt.click();
    await expect(field).toHaveValue(customAnswer);
    await expect(sendReply).toBeEnabled();
    await field.fill('');
    assert.equal(replies.length,5);
    delete thread.replyFacts;

    // Switching orders via an in-page link must not carry the previous confirmation, text or files.
    order.intervention = true;
    appendChat('final-hold','先暂停，再确认一个细节。');
    thread.intervention = {messageId:'final-hold',buyerMessageId:'final-hold',canResume:true,willQueue:true};
    otherOrder = {...order,id:'qa-other',orderNumber:'DP1222QA04',title:'另一张彩绘手机壳'};
    const otherMessage = {...thread.messages.at(-1),id:'other-hold',text:'这张也先暂停。'};
    await page.route(origin + '/api/dispatch/orders/qa-other/revision',route=>{
      assert.equal(route.request().method(),'GET');
      return route.fulfill({json:{success:true,data:{...thread,messages:[otherMessage],timeline:[{kind:'message',id:otherMessage.id,version:null}],
        intervention:{...thread.intervention,messageId:otherMessage.id,buyerMessageId:otherMessage.id}}}});
    });
    await refresh();
    await resume.check();
    await field.fill('只属于上一单的草稿。');
    await chat.getByLabel('选择附件文件').setInputFiles(effect);
    await expect(confirm).toBeEnabled();
    await page.evaluate(id=>{
      const url = new URL(location.href);
      url.searchParams.set('order',id);
      history.pushState(null,'',url);
    },otherOrder.id);
    await expect(chat).toContainText(otherOrder.title);
    await expect(chat.getByRole('log')).toContainText(otherMessage.text);
    await expect(resume).not.toBeChecked();
    await expect(field).toHaveValue('');
    await expect(remove).toHaveCount(0);
    await expect(confirm).toHaveCount(0);
    assert.equal(replies.length,5);
    assert.deepEqual(errors,[]);
    console.log(`${width}px passed: uploads, review, handoff, conflict, delivery, ticket history, post-review notes, intervention and suggested replies (fixtures).`);
  } finally { await context.close(); }
}

await mkdir(output,{recursive:true});
const browser = await chromium.launch({channel:process.env.BROWSER_CHANNEL || undefined});
try {
  const results = await Promise.allSettled([1280,390].map(width => run(browser,width)));
  for (const result of results) if (result.status === 'rejected') { console.error(result.reason); process.exitCode = 1; }
} finally { await browser.close(); }
