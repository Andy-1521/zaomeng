// A real browser with deterministic API fixtures; no test order is changed.
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { chromium, expect } from '@playwright/test';

const origin = new URL(process.env.PREVIEW_ORIGIN || 'http://127.0.0.1:5001');
assert.ok(['127.0.0.1','localhost'].includes(origin.hostname));
const out = '.cache/dispatch-notifications-ui';
await mkdir(out, { recursive:true });

const launch = await chromium.launch();
try {
  for (const width of [1360,390,320]) {
    const context = await launch.newContext({ viewport:{width,height:820}, serviceWorkers:'block' });
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror',error=>errors.push(error.message));
    const user = { id:'owner', username:'验收管理员', isAdmin:true, isDesigner:false };
    let full = 0, chatPolls = 0, historyPolls = 0, active = [];
    function event(key, alertType, title, extra = {}) {
      return {
        key, id:key, alertType, title, orderTitle:title, orderId:key, description:'验收订单',
        actionLabel:alertType === 'chat' ? '打开工单' : '查看订单',
        kind: alertType.includes('review') || alertType.includes('revision') ? 'admin-artwork' : 'dispatch',
        tone:'warning', actionable:alertType !== 'chat', handled:false, read:false, createdAt:new Date().toISOString(),
        href:'/dispatch?view=hall&panel=reviews&job=' + key, ...extra,
      };
    }
    const initial = event('first','review-ready','第一张稿件');
    const second = event('claim','new-claim','第二张派单',{pendingClaim:true, href:'/dispatch?view=hall&order=claim'});
    const done = event('done','review-ready','已经交付的记录',{read:true,handled:true,actionable:false});
    const seen = event('seen','update','已经读过的动态',{read:true,actionable:false});
    const update = event('update','update','素材已上架',{kind:'market',actionable:false});
    active = width === 320 ? Array.from({length:135}, (_, i) => event(`order-${i}`,'update',`订单动态 ${i}`,{actionable:false}))
      : [initial,second,done,seen,update];
    await context.route('**/api/**', async route => {
      const {pathname,searchParams} = new URL(route.request().url());
      if (pathname === '/api/notifications') {
        if (route.request().method() === 'PATCH') {
          const keys = route.request().postDataJSON().keys || [];
          if (route.request().postDataJSON().action === 'ignore') active = active.filter(item => !keys.includes(item.key));
          for(const item of active) if(keys.includes(item.key)) item.read = true;
          return route.fulfill({json:{success:true,keys}});
        }
        const scope = searchParams.get('scope');
        if (scope === 'dispatch-chat') chatPolls++;
        else if (scope === 'active') full++;
        else historyPolls++;
        return route.fulfill({json:{success:true,data:{userId:user.id,items:active,partial:false}}});
      }
      if (pathname === '/api/user/profile' || pathname === '/api/auth/refresh') return route.fulfill({json:{success:true,data:user}});
      if (pathname === '/api/admin/generations') return route.fulfill({json:{success:true,data:{records:[],total:0}}});
      if (pathname === '/api/admin/dispatch-reviews') return route.fulfill({json:{items:[]}});
      if (pathname === '/api/admin/dispatch-reviews/settings') return route.fulfill({json:{settings:{enabled:true,startHour:0,endHour:0,capacity:1,urgent9:false,urgent3:false}}});
      return route.fulfill({json:{success:true,data:[],items:[],records:[],stats:{}}});
    });
    const signal = () => page.evaluate(() => window.dispatchEvent(new Event('dispatchOrdersChanged')));
    const go = path => page.goto(new URL(path,origin).href);
    const alert = page.getByRole('complementary',{name:'订单提醒'});
    const bell = page.getByRole('button',{name:/^通知(?:，|$)/});
    const center = page.getByRole('region',{name:'通知中心'});
    const close = () => alert.getByRole('button',{name:'收起这条提醒'}).click();
    await go('/dispatch?view=hall');
    if (width === 320) {
      await expect(bell).toHaveText('99+');
      await bell.click();
      await expect(center.getByRole('button',{name:'全部 135'})).toBeVisible();
      await expect(center.getByRole('button',{name:'订单 135'})).toBeVisible();
      const smallFilters = center.getByRole('group',{name:'通知来源'}).getByRole('button');
      assert.ok(await smallFilters.evaluateAll(nodes => nodes.every(node => node.scrollWidth <= node.clientWidth && node.scrollHeight <= node.clientHeight)));
      await page.screenshot({path:out+'/center-320.png'});
      await context.close();
      continue;
    }
    await expect(alert).toBeVisible();
    const firstText = await alert.getByRole('link').textContent();
    await close();
    await expect(alert.getByRole('link')).not.toHaveText(firstText);
    await close();
    await expect(alert).toHaveCount(0);
    await signal();
    await expect.poll(() => full).toBeGreaterThan(1);
    await expect(alert).toHaveCount(0);
    await bell.click();
    await expect(center.getByRole('button',{name:'全部 3'})).toHaveAttribute('aria-pressed','true');
    const filters = center.getByRole('group',{name:'通知来源'}).getByRole('button');
    await expect(filters).toHaveCount(6);
    assert.equal(await filters.evaluateAll(nodes => new Set(nodes.map(node => node.offsetTop)).size), 1);
    assert.ok(await filters.evaluateAll(nodes => nodes.every(node => node.scrollWidth <= node.clientWidth && node.scrollHeight <= node.clientHeight)));
    await expect(center.getByText(done.title)).toHaveCount(0);
    await expect(center.getByText(seen.title)).toHaveCount(0);
    await expect(center.getByRole('region',{name:'未读动态'}).getByText(update.title)).toBeVisible();
    await expect(bell).toHaveAccessibleName(/2 需我处理，1 条未读动态/);
    await expect(bell).toHaveText('3');
    await center.getByRole('button',{name:'客服 0'}).click();
    await expect(center.getByText('暂无客服通知')).toBeVisible();
    await center.getByRole('button',{name:'订单 2'}).click();
    await center.getByRole('button',{name:'标记订单通知为已读'}).click();
    await expect(center.getByRole('button',{name:'标记订单通知为已读'})).toBeDisabled();
    assert.equal(update.read,false);
    await center.getByRole('button',{name:'全部 3',exact:true}).click();
    await expect(center.getByRole('region',{name:'未读动态'}).getByText(update.title)).toBeVisible();
    await center.getByRole('button',{name:'全部已读'}).click();
    await expect(center.getByRole('button',{name:'全部已读'})).toBeDisabled();
    await expect(center.getByRole('button',{name:'订单 2'})).toBeVisible();
    await center.getByRole('button',{name:'全部 2',exact:true}).click();
    await expect(center.getByRole('button',{name:'图市 0'})).toBeVisible();
    await expect(center.getByRole('region',{name:'未读动态'})).toHaveCount(0);
    await expect(bell).toHaveAccessibleName('通知，2 需我处理');
    await expect(bell).toHaveText('2');
    await expect(bell).toHaveAttribute('title','通知中心，2 需我处理');
    await expect(center.getByRole('region',{name:'需要你处理'}).getByText(initial.title)).toBeVisible();
    await page.screenshot({path:out+'/read-pending-'+width+'.png'});
    await center.getByRole('button',{name:'忽略当前通知：' + initial.title}).click();
    await expect(center.getByRole('button',{name:'全部 1',exact:true})).toBeVisible();
    second.handled = true;
    await signal();
    await expect(center.getByText('暂无通知')).toBeVisible();
    await expect(center.getByRole('button',{name:'全部 0',exact:true})).toBeVisible();
    await expect(bell).toHaveAccessibleName('通知');
    await expect(bell).toHaveText('');
    const repair = event('repair','revision-ready','同一订单的售后和复审',{actionLabel:'复审修改稿',deadline:new Date(Date.now()+180000).toISOString()});
    const intake = event('after-sale-reply-repair','intake',repair.title,{orderId:'repair',actionLabel:'接待买家',href:'/dispatch?view=hall&order=repair&chat=1'});
    const extra = event('extra','new-claim','非临期的订单',{actionLabel:'指派画师'});
    active=[repair,intake,extra];
    await signal();
    await expect(center.getByRole('button',{name:'全部 2',exact:true})).toBeVisible();
    await expect(center.getByRole('article')).toHaveCount(2);
    await expect(bell).toHaveText('2');
    await expect(center.getByRole('button',{name:'订单 1',exact:true})).toBeVisible();
    await center.getByRole('button',{name:'售后 1',exact:true}).click();
    await expect(center.getByRole('article')).toHaveCount(1);
    await expect(center.getByRole('link',{name:/复审修改稿/})).toHaveAttribute('href',repair.href);
    await expect(center.getByRole('link',{name:/接待买家/})).toHaveAttribute('href',intake.href);
    await center.getByRole('button',{name:'全部 2',exact:true}).click();
    await center.getByRole('button',{name:'临期/超时 1'}).click();
    await expect(center.getByRole('article')).toHaveCount(1);
    await expect(center.getByText(extra.title)).toHaveCount(0);
    await page.screenshot({path:out+'/urgent-'+width+'.png'});
    await center.getByRole('button',{name:'临期/超时 1'}).click();
    await center.getByRole('button',{name:'忽略当前通知：'+repair.title}).click();
    await expect(center.getByRole('link',{name:/复审修改稿/})).toHaveCount(0);
    await expect(center.getByRole('link',{name:/接待买家/})).toBeVisible();
    active=[];
    await signal();
    await expect(center.getByText('暂无通知')).toBeVisible();
    await center.getByRole('button',{name:'关闭通知中心'}).click();
    await expect(bell).toBeFocused();
    const due = event('due','design-due','即将超时的制作单',{ read:true, deadline:new Date(Date.now()+10*60000).toISOString() });
    active = [due,...active];
    await signal();
    await expect(alert).toContainText(due.title);
    const box = await alert.boundingBox();
    assert.ok(box.x >= 0 && box.y >= 0 && box.x + box.width <= width + 1);
    await page.screenshot({path:out+'/deadline-'+width+'.png'});
    await close();
    await signal();
    await expect(alert).toHaveCount(0);
    due.deadline = new Date(Date.now()-120000).toISOString();
    await signal();
    await expect(alert).toContainText(due.title);
    await expect(alert).toContainText(/超时|逾期/);
    due.handled = true; due.actionable = false;
    await signal(); await expect(alert).toHaveCount(0);

    const revision = event('r2','revision-ready','已修订的稿件');
    active = [revision,...active];
    await signal();
    await expect(alert).toContainText('返修稿待你复审');
    await alert.getByRole('link').click();
    await expect(page).toHaveURL(new URL(revision.href,origin).href);
    await page.getByRole('button',{name:'关闭审稿'}).click();
    revision.handled = true; revision.actionable = false;
    for (const [key,type,title] of [['failed','review-failed','返修制作失败'],['delivery','delivery-ready','待验收订单'],['m','chat','刚收到的工单消息']]) {
      const item = event(key,type,title, type === 'chat' ? {chat:{orderId:key,messageId:key},href:'/dispatch?view=hall&order=m&chat=1'} : {});
      active = [item,...active]; await signal();
      await expect(alert).toContainText(title);
      await expect(alert.getByRole('link')).toHaveAttribute('href',item.href);
      await close();
    }
    const internal = event('internal','review-failed','仅限接单大厅');
    active = [internal];
    await go('/dispatch?view=mine');
    await expect(page.getByRole('heading',{name:'临摹画图'})).toBeVisible();
    await expect(bell).toHaveAccessibleName(/1 需我处理/);
    await expect(alert).toHaveCount(0);
    await expect(page.getByRole('navigation',{name:'工作区'}).getByText('审核工作台')).toHaveCount(0);
    await page.getByRole('button',{name:/打开个人菜单/}).click();
    await page.getByRole('menuitem',{name:'审核工作台',exact:true}).click();
    await expect(page).toHaveURL(new URL('/dispatch?view=hall',origin).href);
    await expect(alert).toContainText(internal.title);
    const statusTabs = page.getByRole('group',{name:'大厅订单状态'});
    for (const name of ['待接单','制作中','待审稿','售后']) {
      await statusTabs.getByRole('button',{name:new RegExp('^'+name)}).click();
      await expect(alert).toHaveCount(0);
      await expect(bell).toHaveAccessibleName(/1 需我处理/);
    }
    await statusTabs.getByRole('button',{name:/^全部订单/}).click();
    await expect(alert).toContainText(internal.title);
    await close();
    await go('/admin/generations?tab=dispatch');
    await expect(bell).toBeVisible();
    await expect(alert).toHaveCount(0);
    const next = event('r3','revision-ready','第三版回审稿件');
    active = [next,...active]; await signal();
    await expect(alert).toContainText(next.title);
    await bell.click(); await page.screenshot({path:out+'/center-'+width+'.png'});
    await page.keyboard.press('Escape');
    Object.assign(user,{id:'other',username:'另一个账号'});
    active = [event('first','review-ready','其他账号自己的稿件')];
    await signal();
    await expect(alert).toContainText('其他账号自己的稿件');
    await expect(alert).not.toContainText(next.title);
    await close();

    // Simulate a background tab and advance both foreground and background timers.
    await page.clock.install();
    const beforeRouteChange = full;
    const previousPath = new URL(page.url()).pathname + new URL(page.url()).search;
    for (const path of ['/home', previousPath]) {
      await page.evaluate(path => history.pushState(null, '', path), path);
      await page.clock.fastForward(100);
    }
    assert.equal(full, beforeRouteChange, 'switching pages must not restart inbox polling');
    assert.deepEqual(errors,[]);
    await page.evaluate(() => { Object.defineProperty(document,'hidden',{configurable:true,value:true}); document.dispatchEvent(new Event('visibilitychange')); });
    const before = full; await page.clock.fastForward(35000); assert.equal(full,before);
    await page.evaluate(() => { Object.defineProperty(document,'hidden',{configurable:true,value:false}); document.dispatchEvent(new Event('visibilitychange')); window.dispatchEvent(new Event('focus')); });
    await page.clock.fastForward(50); await expect.poll(() => full).toBe(before+1);
    await page.clock.fastForward(10050); await expect.poll(() => full).toBe(before+2);
    assert.equal(chatPolls,0);
    assert.equal(historyPolls,0);
    assert.deepEqual(errors,[]);
    await context.close();
  }
  console.log('PASS desktop/mobile active-only notifications, read/handled counts, dismissal, deadline re-alert, navigation, account isolation and shared foreground polling (mock APIs)');
} finally { await launch.close(); }
