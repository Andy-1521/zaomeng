// Exercise actual notification links on a local build. Serve all API data in memory.
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { chromium, expect } from '@playwright/test';

const origin = new URL(process.env.PREVIEW_ORIGIN || 'http://127.0.0.1:5001');
assert.ok(['localhost', '127.0.0.1'].includes(origin.hostname));
const out = '.cache/notification-navigation';
await mkdir(out, {recursive:true});
const now = new Date().toISOString();
const photo = '/assets/phone-case-demo.jpg';
const admin = {id:'staff',username:'验收管理员',isAdmin:true,points:1};
const buyer = {id:'buyer',username:'验收买家',points:1};
const artist = {id:'artist',username:'验收画师',isDesigner:true,points:1};
const order = { id:'sample', userId:'buyer', title:'测试款式', orderNumber:'DP1024', material:'通用',
  status:'delivered', sourceImageUrl:photo, deliveryHours:24, createdAt:now, hasAfterSale:true };
const chat = {orderId:order.id, messageId:'reply'};
const thread = {canHandle:true, canSend:true, messages:[{id:'reply', role:'buyer', isOwn:false,
  sender:{name:'买家'}, text:'边框需要加粗', attachments:[], createdAt:now, ticketNo:1, ticketState:'open'}],
  timeline:[{kind:'message', id:'reply', version:0}]};
const review = { ...order, orderId:order.id, orderStatus:order.status, jobId:'sample-job', title:order.title,
  status:'review', version:1, round:0, currentDraftVersion:1, activeTicketNo:1,
  drafts:[{version:1,round:0,fileVersion:1,label:'首次交付',source:'worker',createdAt:now,status:'review',decidedAt:null,effectUrl:photo,psdUrl:photo}],
  reviewHistory:[], checks:{}, effectUrl:photo,
  artist:{name:'测试画师'}, reviewOwnership:{reviewer:null,canWrite:false,canClaim:true,canReassign:false} };
const listing = {id:'print', title:'图市测试素材', category:'彩绘', sellerId:buyer.id, sellerName:buyer.username,
  priceCents:100, thumbnailUrl:photo, previewImageUrl:'/api/market/preview?id=print&kind=image', status:'approved', createdAt:now};
const inquiry = {id:'question',title:'客服待处理咨询',type:'other',priority:'normal',status:'pending',createdAt:now};
function event(key, kind, title, href, extra = {}) {
  return {id:key,key,kind,title,href,description:'通知跳转验收',createdAt:now,tone:'info',read:false,...extra};
}
const detail = view => `/dispatch?view=${view}&order=${order.id}`;
const reviewHref = `/dispatch?view=hall&panel=reviews&job=${review.jobId}`;
const work = (type,title,href,extra) => event(type, href===reviewHref ? 'admin-artwork' : 'dispatch',title,href,
  {orderId:order.id,orderTitle:order.title,actionable:true,alertType:type,...extra});
const delivery = work('delivery-ready','画师已提交交付',detail('mine'),{reviewDelivery:true});
const message = event('chat','dispatch','订单售后新消息',detail('mine')+'&chat=1&message=reply',{alertType:'chat',chat});
const intake = event('after-sale-reply-sample','dispatch','售后工单待处理',detail('hall')+'&chat=1',
  {actionable:true,orderId:order.id,actionLabel:'接待买家'});
const alerts = [work('new-claim','待指派',detail('hall')), work('design-due','即将交付',detail('accepted'),
  {deadline:new Date(Date.now()+600000).toISOString()}),work('revision-assigned','收到修稿要求',detail('accepted')),
  delivery, message, ...['review-ready','revision-ready','review-failed','artist-question'].map(type => work(type,type,reviewHref))];
const channels = [
  ['订单',event('progress','dispatch','画师已接单',detail('mine'),{orderId:order.id})],
  ['售后',message], ['售后',intake], ['订单',{...message,key:'before-delivery',chat:{...chat,beforeDelivery:true},orderTitle:order.title,title:'订单沟通新消息',href:detail('hall')+'&chat=1&message=reply'}],
  ['订单',event('revision','dispatch','画师已交付修改稿',detail('mine')+'&message=reply',{orderId:order.id,deliveryVersion:1})],
  ['客服',event('support','support','客服回复了你的咨询','/support?ticket=question',{id:'support-question-staff-reply'})],
  ['客服',event('admin-support','admin-support','客服会话待回复','/admin/generations?tab=support-tickets&queue=pending',{actionable:true})],
  ['账户',event('wallet','wallet','图市收益到账','/profile/transactions')],
  ['图市',event('market','market','素材已上架','/market?tab=mine&item=print')],
  ['图市',event('admin-market','admin-market','图市待审核','/market?tab=pending',{actionable:true})],
];

const browser = await chromium.launch();
try {
  for (const width of [1061,390]) {
    const mobile = width === 390;
    const page = await browser.newPage({viewport:{width,height:mobile?844:746},hasTouch:mobile,isMobile:mobile,serviceWorkers:'block'});
    page.setDefaultTimeout(5000);
    const click = control => mobile ? control.tap() : control.click();
    const errors = [], receipts = [], completed = [];
    let items = [], documents = 0, user = admin;
    page.on('pageerror', error => errors.push(error.message));
    await page.context().route('**/*',route => {
      const request = route.request();
      const {origin:host, pathname:path, searchParams:q} = new URL(request.url());
      if (host !== origin.origin) return route.abort();
      if (request.resourceType() === 'document') documents++;
      if (!path.startsWith('/api/')) return request.method()==='GET' ? route.continue() : route.abort();
      const send = (data,extra) => route.fulfill({json:{success:true,data,...extra}});
      if (path === '/api/user/profile' || path === '/api/auth/refresh') return send(user);
      if (path === '/api/notifications') {
        if (request.method() !== 'PATCH') return send({userId:user.id,items});
        const {keys,orderId,messageIds} = request.postDataJSON();
        const saved = keys ?? items.filter(i=>i.chat?.orderId===orderId && messageIds.includes(i.chat.messageId)).map(i=>i.key);
        receipts.push(...saved);
        return send(null,{keys:saved});
      }
      const beforeDelivery = items[0]?.key==='before-delivery';
      const effectPath = `/api/dispatch/orders/${order.id}/approved-effect`;
      if (path === effectPath) return route.fulfill({path:'public'+photo,contentType:'image/jpeg',
        headers:q.get('download')==='1'?{'Content-Disposition':`attachment; filename="revision-${q.get('version')}.jpg"`}:{}});
      if (path === '/api/dispatch/orders') {
        const row = {...order, designerUserId:artist.id,hasOrderConversation:beforeDelivery,
          status:user===artist||beforeDelivery?'in_progress':items[0]?.key==='new-claim'?'pending_assignment':order.status};
        if (items[0]?.href === reviewHref) row.artworkReview = {id:review.jobId,status:['artist-question','review-failed'].includes(items[0]?.key) ? 'failed' : 'review'};
        if (items[0]?.key==='revision') Object.assign(row,{status:'completed',revisionCount:2,comparisonImageUrl:effectPath+'?version=2'});
        return send([row],{counts:{all:1},hasMore:false});
      }
      if (path === `/api/dispatch/orders/${order.id}/revision`) return send({...thread,canHandle:user.isAdmin,
        messages:thread.messages.map(message=>({...message,beforeDelivery,role:user===buyer?'admin':'buyer'}))});
      if (path === '/api/admin/dispatch-reviews') {
        const failed = ['artist-question','review-failed'].includes(items[0]?.key);
        const issue = items[0]?.key==='artist-question'?{images:[],nextStep:'请确认颜色'}:undefined;
        const row = {...review,status:failed?'intervention':'review',issue,round:items[0]?.key==='revision-ready'?1:0};
        return send([],{items:q.get('job')===review.jobId?[row]:[]});
      }
      if (path === '/api/market/listings') {
        const pending = q.get('mode')==='pending';
        return send([{...listing,isMine:user===buyer,title:pending?'图市待审素材':listing.title,
          status:pending?'pending':'approved'}],{page:1,pageSize:36,total:1});
      }
      if (path === '/api/market/preview' && q.get('kind')==='info') return route.fulfill({json:{width:800,height:800,color:'RGB',ppi:null}});
      if (path === '/api/market/preview' && q.get('kind')==='image' && q.get('id')===listing.id) {
        return route.fulfill({path:'public'+photo,contentType:'image/jpeg'});
      }
      if (path === '/api/market/stats') return send({pendingCount:1});
      if (path === '/api/admin/support-tickets') {
        const page = Number(q.get('page'));
        const pending = q.get('status')==='pending';
        const clear = page===1 && q.get('priority')==='all' && q.get('type')==='all' && !q.get('keyword');
        const archived = {...inquiry,id:'resolved-'+page,status:'resolved',priority:'urgent',type:'payment',
          title:`已解决的旧支付咨询 ${page} ${q.get('keyword') || ''}`};
        return send(pending ? (clear?[inquiry]:[]) : [archived],
          {counts:{all:22,pending:1,resolved:21},total:pending?1:21,page,pageSize:20});
      }
      if (path === '/api/support/tickets') return send([{id:'other',title:'另一项咨询',status:'processing'}]);
      if (path === '/api/support/chat' && !items.length) return send([],{cursor:1,messages:[{id:'previous',role:'staff',
        body:`会话 ${q.get('ticket')} 的旧消息`,createdAt:now,attachments:[]}]});
      if (path === '/api/support/chat') return send([],{cursor:2,messages:[{id:'staff-reply',role:'staff',
        body:`会话 ${q.get('ticket')} 的回复`,createdAt:now,attachments:[]}]});
      return send([]);
    });
    const center = page.getByRole('region',{name:'通知中心'});
    const bell = page.getByRole('button',{name:/^通知(?:，|$)/});
    const alert = page.getByRole('complementary',{name:'订单提醒'});
    const reviewPanel = page.getByRole('dialog',{name:'彩绘审稿'});
    const ticket = page.getByRole('dialog',{name:'售后工单'});
    async function start(events,source,deferNotice=false) {
      const {href,kind} = events[0];
      user = href.includes('view=accepted')?artist:href.includes('view=hall') || kind.startsWith('admin-')?admin:buyer;
      items = deferNotice ? [] : events;
      receipts.length = 0;
      await page.goto(new URL(source,origin).href,{waitUntil:'domcontentloaded'});
      await expect(bell).toHaveAccessibleName(!items.length ? '通知' : items.some(item=>item.actionable)
        ? /需我处理/ : items.some(item=>item.chat) ? /条对话未读/ : /条未读动态/);
    }
    async function follow(link,item,label) {
      const before = documents;
      await expect(link).toHaveAttribute('href',item.href);
      await click(link);
      const target = new URL(item.href,origin);
      if (target.searchParams.get('view')==='accepted') target.searchParams.set('view','hall');
      if (item.kind==='admin-support') target.searchParams.delete('queue');
      await expect(page).toHaveURL(target.href);
      await expect(center).toBeHidden();
      if (item.href === reviewHref) await expect(reviewPanel.getByRole('heading',{name:review.title})).toBeVisible();
      else if (item.href.includes('chat=1')) {
        const chatDialog = item.key==='before-delivery'?page.getByRole('dialog',{name:'订单沟通'}):ticket;
        await expect(chatDialog.getByText('边框需要加粗',{exact:true})).toBeInViewport();
        if (item.href.includes('message=')) await expect(chatDialog.locator('[data-message-id="reply"]')).toBeFocused();
      } else if (item.kind==='dispatch') await expect(page.getByRole('dialog',{name:order.title})).toBeVisible();
      else if (item.kind==='wallet') await expect(page.getByRole('heading',{name:'账户明细'})).toBeVisible();
      else if (item.kind==='support') await expect(page.getByText('会话 question 的回复')).toBeVisible();
      else if (item.kind==='admin-support') {
        await expect(page.getByRole('group',{name:'反馈状态'}).getByRole('button',{name:/待客服回复/})).toHaveAttribute('aria-pressed','true');
        await expect(page.getByRole('searchbox',{name:'搜索反馈'})).toHaveValue('');
        await expect(page.getByRole('combobox',{name:'反馈优先级'})).toHaveValue('all');
        await expect(page.getByRole('combobox',{name:'反馈类型'})).toHaveValue('all');
        await expect(page.getByRole('region',{name:'会话列表'}).getByText(inquiry.title)).toBeVisible();
      } else if (item.kind==='admin-market') {
        await expect(page.getByRole('button',{name:/^待审核/})).toHaveAttribute('aria-pressed','true');
        await expect(page.getByText('图市待审素材',{exact:true})).toBeVisible();
      } else if (item.kind==='market') {
        const preview = page.getByRole('dialog',{name:listing.title});
        await expect(preview.getByText('800 × 800 px')).toBeVisible();
        await expect.poll(()=>preview.getByRole('img',{name:'整图预览'}).evaluate(image=>image.naturalWidth)).toBeGreaterThan(0);
      } else assert.fail(item.kind);
      if (item.key) await expect.poll(()=>receipts).toContain(item.key);
      assert.equal(documents,before,`${label} reloaded the document`);
      assert.deepEqual(errors,[]);
      completed.push(label);
    }
    try {
      for (const item of alerts) {
        await start([item],'/market');
        await follow(alert.getByRole('link'),item,'alert '+item.key);
        if (item.alertType==='review-ready') {
          await click(reviewPanel.getByRole('button',{name:'查看买家工单'}));
          await follow(page.getByRole('link',{name:'处理工单'}),{href:`/dispatch?view=hall&chat=1&order=${order.id}`},'handle ticket');
          await expect(ticket.getByRole('button',{name:'安排修稿'})).toBeVisible();
        }
      }
      for (const [channel,item] of channels) {
        await start([item],item.kind.includes('market')?'/market':item.href.includes('view=hall')?'/dispatch?view=hall':'/dispatch');
        if (item.key==='before-delivery') {
          await expect(alert).toContainText('订单沟通');
          await expect(alert).not.toContainText(/工单|售后/);
        }
        await click(bell);
        await click(center.getByRole('button',{name:`${channel} 1`,exact:true}));
        if (item.key==='before-delivery') {
          await expect(center.getByRole('button',{name:'售后 0',exact:true})).toBeVisible();
          await expect(center.getByRole('link')).toContainText('查看订单沟通');
          await expect(center.getByRole('link')).not.toContainText(/工单|售后/);
        }
        await follow(center.getByRole('link'),item,'inbox '+item.key);
        if (item.key==='revision') {
          // A prior delivery notice should show the newest artwork but retain its original ticket anchor.
          const dialog = page.getByRole('dialog',{name:order.title});
          const effect = dialog.getByRole('figure',{name:'第 2 次修改效果图'});
          await expect(ticket).toBeHidden();
          await expect(effect).toBeInViewport();
          await expect.poll(()=>effect.getByRole('img').evaluate(img=>img.naturalWidth)).toBeGreaterThan(0);
          if (!mobile) await effect.hover();
          const download = effect.getByRole('button',{name:'下载效果图'});
          await expect(download).toBeInViewport();
          if (mobile) {
            const image = await effect.getByRole('img').boundingBox();
            const actions = await effect.getByRole('group').boundingBox();
            assert.ok(actions.y >= image.y + image.height - 1, 'order actions must leave the revised image unobstructed');
          }
          await page.screenshot({path:`${out}/revision-${width}.png`});
          const [file] = await Promise.all([page.waitForEvent('download'),click(download)]);
          assert.equal(file.suggestedFilename(),'revision-2.jpg');
          assert.equal(await file.failure(),null);
          await click(dialog.getByRole('button',{name:'售后工单'}));
          await expect(ticket.locator('[data-message-id="reply"]')).toBeFocused();
          await click(ticket.getByRole('button',{name:'关闭工单窗口'}));
          await expect(page).toHaveURL(new URL(item.href,origin).href);
          await expect(effect).toBeVisible();
          await click(dialog.getByRole('button',{name:'关闭订单详情'}));
          await expect(page).toHaveURL(new URL('/dispatch?view=mine',origin).href);
          await expect(dialog).toBeHidden();
        }
      }
      for (const [label,item] of [['primary',delivery],['shortcut',message],['detail',delivery],['detail',message]]) {
        await start([delivery,message],'/dispatch?view=mine');
        await click(bell);
        const article = center.getByRole('article');
        if (label==='detail') await click(article.getByText('查看 2 条记录'));
        const link = label==='detail'?article.getByRole('list').getByRole('link').filter({hasText:item.title})
          : article.getByRole('link').filter({hasText:label==='shortcut'?'工单新消息':order.title});
        await follow(link,item,`group ${label} ${item.key}`);
      }
      // Re-enter from the same route after switching tabs or closing a deep-linked dialog.
      for (const [,item] of channels.filter(([,i])=>['admin-support','admin-market','support','market'].includes(i.kind))) {
        await start([item],item.kind==='admin-support'?'/admin/generations?tab=dispatch':item.href,item.kind==='support');
        if (item.kind==='admin-support') await expect(page.getByRole('heading',{name:'临摹画图'})).toBeVisible();
        if (item.kind==='admin-market') {
          await expect(page.getByRole('button',{name:/^待审核/})).toHaveAttribute('aria-pressed','true');
          await click(page.getByRole('button',{name:'市场',exact:true}));
          await expect(page.getByText(listing.title,{exact:true})).toBeVisible();
        }
        if (item.kind==='support') await expect(page.getByText('会话 question 的旧消息')).toBeVisible();
        if (item.kind==='support' || item.kind==='market') {
          await click(page.getByRole('button',{name:item.kind==='support'?'关闭在线客服':'关闭详情'}));
          await expect(page.getByRole('dialog')).toHaveCount(0);
        }
        if (item.kind==='support') {
          await expect(page).toHaveURL(new URL('/support',origin).href);
          await click(page.getByRole('button',{name:'打开客服会话'}));
          await expect(page.getByText('会话 question 的旧消息')).toBeVisible();
          await page.keyboard.press('Escape');
          await expect(page.getByRole('dialog')).toHaveCount(0);
          items = [item];
          await page.evaluate(()=>window.dispatchEvent(new Event('supportTicketsChanged')));
          await expect(bell).toHaveAccessibleName(/1 条未读/);
        }
        await click(bell);
        await follow(center.getByRole('link'),item,'reopen '+item.kind);
        await page.screenshot({path:`${out}/${item.kind}-${width}.png`});
        if (item.kind==='admin-support') {
          await click(page.getByRole('group',{name:'反馈状态'}).getByRole('button',{name:/已解决/}));
          await page.getByRole('combobox',{name:'反馈优先级'}).selectOption('urgent');
          await page.getByRole('combobox',{name:'反馈类型'}).selectOption('payment');
          await page.getByRole('searchbox',{name:'搜索反馈'}).fill('支付');
          const list = page.getByRole('region',{name:'会话列表'});
          await expect(list.getByText('已解决的旧支付咨询 1 支付')).toBeVisible();
          await click(list.getByRole('button',{name:'下一页'}));
          await click(list.getByRole('button',{name:/已解决的旧支付咨询 2 支付/}));
          await expect(page.getByText('会话 resolved-2 的回复')).toBeVisible();
          await click(bell);
          await follow(center.getByRole('link'),item,'reset filtered support queue');
        }
      }
      const support = channels.find(([,item])=>item.kind==='support')[1];
      await start([support],support.href+'&from=inbox#support',true);
      await click(page.getByRole('button',{name:'会话记录'}));
      await click(page.getByRole('button',{name:/另一项咨询/}));
      await expect(page.getByText('会话 other 的旧消息')).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(page).toHaveURL(new URL('/support?from=inbox#support',origin).href);
      await click(page.getByRole('button',{name:'打开客服会话'}));
      await expect(page.getByText('会话 other 的旧消息')).toBeVisible();
      assert.deepEqual(errors,[]);
      console.log(`PASS ${width}px ${completed.length} notification links`,completed);
    } catch (error) {
      console.error({width,completed,errors,receipts,url:page.url()});
      await page.screenshot({path:`${out}/failure-${width}.png`});
      throw error;
    } finally { await page.close(); }
  }
} finally { await browser.close(); }
