// Use a local build and synthetic data. Check what actually renders after each logo press.
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { chromium, expect } from '@playwright/test';

const origin = new URL(process.env.PREVIEW_ORIGIN || 'http://127.0.0.1:5001').origin;
assert.ok(['localhost','127.0.0.1'].includes(new URL(origin).hostname));
const out = process.env.SCREENSHOT_DIR || '.cache/homepage-links';
await mkdir(out,{recursive:true});
const image = '/assets/market-hero/thumbs/dev-market-01.webp';
const admin = {id:'admin', username:'测试管理员', isAdmin:true, points:0, ordinaryCents:1000};
const pages = ['/home','/dispatch','/plugin','/profile','/profile/recharge','/profile/security',
  '/profile/transactions','/support','/admin/generations','/market'];
const publicPages = ['/login','/terms','/privacy','/services/extraction','/services/psd','/services/tracing'];
const item = {id:'print', title:'首页素材', status:'approved', thumbnailUrl:image, previewImageUrl:image,
  createdAt:new Date().toISOString(), priceCents:490};

async function run(browser,width) {
  const mobile = width < 600;
  const page = await browser.newPage({viewport:{width,height:844},hasTouch:mobile,isMobile:mobile,serviceWorkers:'block'});
  page.setDefaultTimeout(8000);
  const errors = [];
  let guest = false, documents = 0, landings = 0, searches = 0, lists = 0;
  let notices = [], delayedDetail;
  page.on('pageerror', error=>errors.push(error.message));
  await page.route('**/*', async route => {
    const request = route.request();
    const {origin:host,pathname,searchParams} = new URL(request.url());
    if (host !== origin) return route.abort();
    if (request.resourceType() === 'document') documents++;
    if (!pathname.startsWith('/api/')) return route.continue();
    const reply = (data,extra) => route.fulfill({json:{success:true,data,...extra}});
    if (pathname === '/api/user/profile' || pathname === '/api/auth/refresh') {
      return guest ? route.fulfill({status:401,json:{success:false}}) : reply(admin);
    }
    if (pathname === '/api/market/image-search') {
      searches++;
      return reply([{...item,title:'图搜结果'}],{total:1});
    }
    if (pathname === '/api/market/listings') {
      const id = searchParams.get('id');
      if (id) {
        if (id === item.id) await delayedDetail;
        return reply([{...item,id,title:'通知素材 '+id}]);
      }
      lists++;
      const filtered = searchParams.get('mode') !== 'approved' || searchParams.has('purchase') || searchParams.has('keyword');
      const title = filtered ? '筛选结果' : searchParams.get('page') === '2' ? '第二页素材' : item.title;
      return reply([{...item,title}],{total:50});
    }
    if (pathname === '/api/market/purchase') return reply({paidCents:490});
    if (pathname === '/api/notifications') {
      if (request.method() === 'PATCH') {
        const {keys} = request.postDataJSON();
        notices = notices.filter(n=>!keys.includes(n.key));
        return reply(null,{keys});
      }
      return reply({userId:admin.id,items:notices});
    }
    if (pathname === '/api/admin/generations') return reply({records:[], total:0});
    return reply([],{total:0,hasMore:false});
  });
  const click = locator => mobile ? locator.tap() : locator.click();
  const logo = page.getByRole('link',{name:'造梦AI，返回首页'});
  const group = name => page.getByRole('group',{name});
  const tab = name => group('素材分类').getByRole('button',{name,exact:true});
  const card = name => page.getByRole('button',{name:new RegExp('^查看'+name)});
  const search = page.getByLabel('搜索素材',{exact:true});
  const pagination = page.getByRole('navigation',{name:'素材分页'});
  const visit = path => page.goto(origin+path);
  const shot = name => page.screenshot({path:`${out}/${name}-${width}.png`,animations:'disabled'});
  async function openNotice(id) {
    const {href} = notices.find(n=>n.id===id);
    await click(page.getByRole('button',{name:/^通知，/}));
    await click(page.getByRole('region',{name:'通知中心'}).locator(`a[href="${href}"]`));
    await expect(page).toHaveURL(origin+href);
  }
  async function home(source) {
    const count = documents;
    await expect(logo).toHaveAttribute('href','/market');
    await click(logo);
    await expect(page).toHaveURL(origin+'/market');
    await expect(tab('市场')).toHaveAttribute('aria-pressed','true');
    await expect(search).toHaveValue('');
    await expect(page.getByAltText('以图搜图参考图')).toHaveCount(0);
    await expect(card(item.title)).toBeVisible();
    await expect(page.locator('main header h1')).toBeInViewport();
    await expect.poll(()=>page.evaluate(()=>window.scrollY)).toBe(0);
    if (!guest) await expect(pagination).toContainText('1 / 2');
    assert.equal(documents,count,`Unexpected document navigation from ${source}`);
    landings++;
  }
  try {
    for (const path of pages) {
      await visit(path);
      if (path === '/support') await click(page.getByRole('button',{name:'关闭在线客服'}));
      if (path === '/admin/generations') await expect(page.getByRole('navigation',{name:'后台栏目'})).toBeVisible();
      else await expect(page.getByRole('button',{name:/打开个人菜单/})).toBeVisible();
      if (path === '/market') await pagination.scrollIntoViewIfNeeded();
      await home(path);
    }
    await shot('member');
    for (const [name,query] of [['已购','purchased'],['我的上架','mine'],['待审核','pending']]) {
      await click(tab(name));
      await expect(page).toHaveURL(origin+'/market?tab='+query);
      await expect(tab(name)).toHaveAttribute('aria-pressed','true');
      if (query === 'mine') {
        await click(group('上架状态筛选').getByRole('button',{name:/^未通过/}));
        await search.fill('花朵');
      }
      await expect(card('筛选结果')).toBeVisible();
      await home(name);
    }
    await click(group('购买状态筛选').getByRole('button',{name:'未购'}));
    await expect(card('筛选结果')).toBeVisible();
    await home('未购');
    const next = pagination.getByRole('button',{name:'下一页'});
    await click(next);
    await expect(card('第二页素材')).toBeVisible();
    await home('第二页');
    let release;
    const gate = new Promise(resolve=>{ release = resolve; });
    await page.route('**/api/market/listings?*',async route => {
      if (new URL(route.request().url()).searchParams.get('page') === '2') await gate;
      await route.fallback();
    });
    const delayed = page.waitForRequest(r=>r.url().includes('listings?mode=approved&page=2'));
    await click(next);
    await delayed;
    try { await home('翻页中'); } finally { release(); }
    await expect(card(item.title)).toBeVisible();
    for (const suffix of ['?tab=mine','?tab=pending']) {
      await visit('/market'+suffix);
      await expect(card('筛选结果')).toBeVisible();
      await home(suffix);
    }
    await click(card(item.title));
    await click(page.getByRole('button',{name:/^购买素材，支付/}));
    await click(page.getByRole('button',{name:'查看已购'}));
    await expect(tab('已购')).toHaveAttribute('aria-pressed','true');
    await expect(card('筛选结果')).toBeVisible();
    await home('查看已购');
    const url = '/market?searchImage='+encodeURIComponent(image);
    const beforeSearch = lists;
    await visit(url);
    await expect(card('图搜结果')).toBeVisible();
    assert.equal(lists,beforeSearch,'A gallery search must not load the default market list');
    await home('图搜');
    const searchGate = new Promise(resolve=>{ release = resolve; });
    await page.route('**/api/market/image-search',async route=>{ await searchGate; await route.fallback(); });
    await visit(url);
    await expect(page.getByAltText('以图搜图参考图')).toBeVisible();
    try { await home('图搜中'); } finally { release(); }
    await expect.poll(()=>searches).toBe(2);
    await expect(card(item.title)).toBeVisible();
    notices = ['first','print','second','pending'].map(id=>({id,key:id,read:false,createdAt:item.createdAt,
      title:'素材通知 '+id,description:'测试',kind:id==='pending'?'admin-market':'market',
      href:id==='pending'?'/market?tab=pending':'/market?tab=mine&item='+id}));
    await visit('/market');
    const details = page.getByRole('dialog');
    await openNotice('first');
    await expect(details).toHaveAccessibleName('通知素材 first');
    await page.goBack();
    await expect(page).toHaveURL(origin+'/market');
    await expect(details).toHaveCount(0);
    await page.goForward();
    await expect(details).toHaveAccessibleName('通知素材 first');
    await click(details.getByRole('button',{name:'关闭详情'}));
    await expect(page).toHaveURL(origin+'/market?tab=mine');
    // A delayed link must not supersede a subsequent link, or a manual choice of the same card.
    delayedDetail = new Promise(resolve=>{ release = resolve; });
    const waitForPrint = () => page.waitForRequest(r=>r.url().includes('/market/listings?id=print&'));
    try {
      await Promise.all([waitForPrint(),openNotice('print')]);
      await openNotice('second');
      await expect(details).toHaveAccessibleName('通知素材 second');
      await Promise.all([waitForPrint(),page.goBack()]);
      await expect(details).toHaveCount(0);
      await click(card('筛选结果'));
      await expect(page).toHaveURL(origin+'/market?tab=mine');
    } finally { release(); }
    await expect(details).toHaveAccessibleName('筛选结果');
    await click(details.getByRole('button',{name:'关闭详情'}));
    await page.locator('[data-market-toolbar] input[type=file]').setInputFiles('public'+image);
    await expect(card('图搜结果')).toBeVisible();
    await openNotice('pending');
    await expect(tab('待审核')).toHaveAttribute('aria-pressed','true');
    await expect(page.getByAltText('以图搜图参考图')).toHaveCount(0);
    await expect(card('筛选结果')).toBeVisible();
    notices = [];
    guest = true;
    for (const path of [...publicPages,'/plugin','/market']) {
      await visit(path);
      await home(path);
      await expect(page.getByRole('link',{name:'登录/注册'})).toBeVisible();
    }
    await shot('guest');
    assert.deepEqual(errors,[]);
    console.log({width,distinctPages:pages.length+publicPages.length,landings,searches});
  } catch (error) {
    console.error({width,url:page.url(),landings,errors});
    await shot('failure');
    throw error;
  } finally { await page.close(); }
}

const browser = await chromium.launch();
try { for (const width of [1280,390]) await run(browser,width); }
finally { await browser.close(); }
