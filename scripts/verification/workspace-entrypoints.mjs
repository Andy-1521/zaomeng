// Local browser only. Route at context level so the order popup is isolated too.
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { chromium, expect } from '@playwright/test';

const origin = new URL(process.env.PREVIEW_ORIGIN || 'http://127.0.0.1:5001').origin;
assert.ok(['localhost','127.0.0.1'].includes(new URL(origin).hostname));
const out = process.env.SCREENSHOT_DIR || '.cache/workspace-entrypoints';
await mkdir(out, {recursive:true});
const images = [1,2].map(i => ({id:String(i), pageTitle:`素材 ${i} & 样图`, createdAt:new Date(Date.now()-i*1000).toISOString(),
  imageUrl:`/assets/market-hero/thumbs/dev-market-0${i}.webp?ref=${i}&test=1`}));
const item = {...images[0], title:'图案样本', status:'approved', thumbnailUrl:images[0].imageUrl, previewImageUrl:images[0].imageUrl, priceCents:490, hasPsd:true};
const counts = {all:1, processing:1, producing:1, artwork:0, in_progress:1, pending_assignment:0, review:0, delivered:0, aftersale:0, completed:0, cancelled:0};
const views = {hall:'画师与管理订单',mine:'买家订单'};
const button = (scope,name) => scope.getByRole('button',{name,exact:true});
const link = (scope,name) => scope.getByRole('link',{name,exact:true});

async function exercise(browser, width, guest) {
  const user = {id:'admin',username:'测试管理员',ordinaryCents:2000,vipCents:0,isAdmin:true};
  const mobile = width < 600;
  const context = await browser.newContext({viewport:{width,height:844},isMobile:mobile,hasTouch:mobile,serviceWorkers:'block'});
  context.setDefaultTimeout(9000);
  const errors = [], batches = [], searches = [];
  context.on('page', p => p.on('pageerror', e => errors.push(e.message)));
  await context.route('**/*', route => {
    const request = route.request();
    const {origin:host,pathname:path,searchParams:q} = new URL(request.url());
    if (host !== origin) return route.abort();
    if (!path.startsWith('/api/')) return request.method() === 'GET' ? route.continue() : route.abort();
    const reply = (data,extra) => route.fulfill({json:{success:true,data,...extra}});
    if (path === '/api/user/profile' || path === '/api/auth/refresh') return guest ? route.fulfill({status:401,json:{success:false}}) : reply(user);
    if (path === '/api/market/listings') return reply([item],{total:100});
    if (guest) errors.push(`guest read ${path}`);
    if (path === '/api/notifications') return reply({items:[],userId:user.id});
    if (path === '/api/dispatch/templates/library') return reply({version:0,items:[],defaultKey:null});
    if (path === '/api/plugin/captured-images') return reply(images,{pagination:{total:2,nextOffset:2,hasMore:false}});
    if (path === '/api/market/image-search') {
      searches.push(request.postData());
      return reply([item],{total:1});
    }
    if (path === '/api/dispatch/orders/batch') {
      const data = request.postDataJSON();
      if (data.action === 'check') return reply([],{duplicates:[-1,-1],previous:[false,false]});
      batches.push(data);
      return batches.length === 1 ? route.fulfill({status:503,json:{success:false}}) : reply([],{count:2});
    }
    if (path === '/api/dispatch/orders/1/after-sale-work') return reply({manualTask:{version:1,canSubmit:true,note:'',attachments:[]}});
    if (path === '/api/dispatch/orders') {
      const view = q.get('view'), filter = q.get(view === 'hall' ? 'status' : 'group');
      const row = {id:'1',userId:user.isDesigner?'other':user.id, orderNumber:'DP1', title:`${views[view]} ${filter}`, status:'in_progress',
        sourceImageUrl:item.imageUrl, sourceThumbnailUrl:item.imageUrl, deliveryHours:24, material:'通用', createdAt:item.createdAt};
      if (user.isDesigner) {
        const pending = {...row,id:'2',orderNumber:'DP2',title:'等待指派的订单',status:'pending_assignment'};
        const assigned = {...row,designerUserId:user.id,designerName:user.username,manualRevision:'queued',managedProduction:true};
        const rows = [pending,assigned].filter(order => filter === 'all' || order.status === filter);
        return reply(rows,{counts:{...counts,all:2,pending_assignment:1},hasMore:false});
      }
      return reply(counts[filter] ? [row] : [],{counts,hasMore:false});
    }
    return reply([]);
  });
  const page = await context.newPage();
  const activate = locator => mobile ? locator.tap() : locator.click();
  const shot = name => page.screenshot({path:`${out}/${name}-${width}.png`});
  async function checkImage(image) {
    await expect(image).toBeInViewport();
    await expect(image).toHaveAttribute('src',images[0].imageUrl);
    await image.evaluate(img => img.decode());
  }
  const card = page.getByRole('button',{name:/^查看图案样本/});
  if (guest) {
    const targets = [[link(page,'登录/注册'),'/market'],[link(page,'图库'),'/home'],[link(page,'临摹画图'),'/dispatch'],
      [button(page,'上架卖图'),'/market'],[button(page,'加载更多素材'),'/market'],[card,'/market?item=1']];
    for (const [entry,target] of targets) {
      await page.goto(origin+'/market');
      await expect(card).toBeVisible();
      await activate(entry);
      await page.waitForURL(url => url.pathname === '/login' && url.searchParams.get('next') === target);
      await expect(page.getByPlaceholder('请输入邮箱')).toBeVisible();
    }
    console.log(width, 'guest login targets',targets.map(([,target]) => target));
  } else {
    const cards = page.locator('[data-selection-card]');
    const bar = page.locator('[data-role="selection-action-bar"]');
    await page.goto(origin+'/home');
    const workspace = page.getByRole('navigation',{name:'工作区'});
    await expect(workspace.getByRole('link',{name:'临摹画图'})).toBeVisible();
    await expect(workspace.getByRole('link',{name:'批量下单'})).toHaveCount(0);
    await activate(cards.first());
    await activate(button(bar,'派单'));
    await expect(page.getByRole('dialog',{name:'发布临摹需求'})).toBeVisible();
    const url = new URL(page.url());
    assert.equal(url.pathname,'/dispatch');
    assert.equal(url.searchParams.get('image'),images[0].imageUrl);
    assert.equal(url.searchParams.get('name'),images[0].pageTitle);
    await checkImage(page.getByAltText(images[0].pageTitle));
    await shot('publish');
    await page.goBack();
    await expect(cards.first()).toBeVisible();
    if (!await bar.isVisible()) await activate(cards.first());
    await activate(button(bar,'更多工具'));
    await activate(button(page,'图市搜索'));
    await expect(card).toBeVisible();
    assert.equal(new URL(page.url()).pathname,'/market');
    assert.equal(searches.length,1);
    assert.ok(searches[0].includes(images[0].imageUrl));
    await checkImage(page.getByAltText('以图搜图参考图'));
    await shot('search');

    await page.goto(origin+'/home');
    for (const i of [0,1]) await activate(cards.nth(i));
    await activate(button(bar,'批量下单'));
    await activate(page.getByRole('button',{name:/确认下单 2 单/}));
    await expect(link(page,'查看我的订单')).toBeVisible();
    await shot('unknown');
    const popup = page.waitForEvent('popup');
    await activate(link(page,'查看我的订单'));
    const orders = await popup;
    await expect(orders).toHaveURL(origin+'/dispatch?view=mine');
    await expect(orders.locator('main article')).toContainText(`${views.mine} all`);
    await orders.close();
    await expect(page).toHaveURL(origin+'/home');
    await activate(page.getByRole('button',{name:/重试原批次/}));
    await activate(link(page,'查看我的订单'));
    await expect(page).toHaveURL(origin+'/dispatch?view=mine');
    assert.equal(batches.length,2);
    assert.deepEqual(batches[1],batches[0]);
    console.log(width, 'sidebar labels, single dispatch, gallery batch, market image search, retry and orders passed');

    const article = page.locator('main article');
    await expect(article).toContainText(`${views.mine} all`);
    await expect(button(page,'批量下单')).toHaveCount(0);
    await page.goto(origin+'/dispatch?view=hall&batch=1');
    await expect(page.getByRole('dialog',{name:'图库批量下单'})).toBeVisible();
    await activate(button(page,'关闭图库选图'));
    await expect(page).toHaveURL(origin+'/dispatch?view=mine');
    await activate(button(page,'发布需求'));
    await expect(page.getByRole('dialog',{name:'发布临摹需求'})).toBeVisible();
    assert.equal(new URL(page.url()).searchParams.get('compose'),'1');
    await activate(button(page,'关闭发布需求窗口'));
    await expect(page).toHaveURL(origin+'/dispatch?view=mine');
    await activate(page.getByRole('button',{name:/打开个人菜单/}));
    await activate(page.getByRole('menuitem',{name:'审核工作台'}));
    for (const role of ['admin','designer','buyer']) {
      const view = role === 'buyer' ? 'mine' : 'hall', name = views[view];
      const hall = view === 'hall', key = hall ? 'status' : 'group';
      const group = page.getByRole('group',{name:hall?'大厅订单状态':'订单状态',exact:true});
      const base = `${origin}/dispatch?view=${view}`;
      if (role !== 'admin') {
        Object.assign(user,{id:role,username:role==='designer'?'测试画师':'测试买家',isAdmin:false,isDesigner:role==='designer'});
        await page.goto(role === 'designer' ? origin+'/dispatch?view=accepted' : base);
      }
      await expect(page).toHaveURL(base);
      const title = user.isAdmin ? '审核工作台' : '临摹画图';
      await expect(page.getByRole('region',{name:title,exact:true})).toBeVisible();
      await expect(page.locator('main h1')).toHaveText(title);
      await expect(workspace.getByRole('link',{name:'临摹画图'})).toBeVisible();
      await expect(button(page,'批量下单')).toHaveCount(0);
      await expect(article.getByText(`${name} all`,{exact:true})).toBeVisible();
      if (user.isDesigner) {
        await expect(article.getByText('等待指派的订单',{exact:true})).toBeVisible();
        await expect(button(article,'查看需求')).toHaveCount(1);
        await expect(button(article,'查看制作任务')).toHaveCount(1);
      }
      const filters = user.isAdmin ? ['all','pending_assignment','producing','artwork','delivered','aftersale'] :
        user.isDesigner ? ['all','pending_assignment','in_progress','delivered','aftersale'] :
        ['all','processing','review','aftersale','completed','cancelled'];
      const more = hall ? ['completed','cancelled'] : [];
      const controls = group.getByRole('button');
      await expect(controls).toHaveCount(filters.length);
      for (const [index,filter] of [...filters,...more].entries()) {
        if (more.includes(filter)) {
          const picker = page.getByRole('combobox',{name:'更多订单状态'});
          await picker.selectOption(filter);
          await expect(picker).toHaveValue(filter);
        } else {
          const control = controls.nth(index);
          await activate(control);
          await expect(control).toHaveAttribute('aria-pressed','true');
        }
        const target = filter === 'all' ? base : `${base}&${key}=${filter}`;
        await expect(page).toHaveURL(target);
        if (user.isDesigner && filter === 'pending_assignment') {
          await expect(article).toHaveCount(1);
          await expect(article).toContainText('等待指派的订单');
          continue;
        }
        if (!counts[filter]) {
          await activate(button(page,'查看全部订单'));
          await expect(page).toHaveURL(base);
          await expect(article.getByText(`${name} all`,{exact:true})).toBeVisible();
          continue;
        }
        const title = `${name} ${filter}`;
        await activate(article.getByText(title,{exact:true}));
        const details = page.getByRole('dialog',{name:title,exact:true});
        await expect(details).toBeVisible();
        assert.equal(new URL(page.url()).searchParams.get('order'),'1');
        if (filter !== 'all') {
          await checkImage(details.getByAltText('需求原图'));
          await shot(role);
          await activate(button(details,'查看大图'));
          const preview = page.getByRole('dialog',{name:'需求原图预览'});
          await checkImage(preview.getByAltText('需求原图'));
          await activate(button(preview,'关闭图片预览'));
        }
        await activate(button(details,'关闭订单详情'));
        await expect(details).toBeHidden();
        await expect(page).toHaveURL(target);
      }
      console.log(width, name, filters);
    }
    await activate(page.getByRole('button',{name:/打开个人菜单/}));
    await activate(page.getByRole('menuitem',{name:'个人信息'}));
    await expect(page).toHaveURL(origin+'/profile');
    await expect(page.getByText('用户名',{exact:true})).toBeVisible();
    console.log(width,'profile passed');
  }
  assert.deepEqual(errors,[]);
  await context.close();
}

const browser = await chromium.launch();
try {
  for (const width of [1280,390]) for (const guest of [true,false]) await exercise(browser,width,guest);
} finally { await browser.close(); }
