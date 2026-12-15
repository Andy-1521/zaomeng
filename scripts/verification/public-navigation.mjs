// Local build only. Mock sessions and downloads, including navigations in new tabs.
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { chromium, expect } from '@playwright/test';

const origin = new URL(process.env.PREVIEW_ORIGIN || 'http://127.0.0.1:5001').origin;
assert.ok(['localhost','127.0.0.1'].includes(new URL(origin).hostname));
const out = process.env.SCREENSHOT_DIR || '.cache/public-navigation';
await mkdir(out,{recursive:true});
const services = [
  ['extraction','手机壳彩绘提取','进入图库提取彩绘','/home'],
  ['tracing','手机壳图案人工临摹','进入临摹图需','/dispatch'],
  ['psd','手机壳分层 PSD 素材','去图市以图搜图','/market'],
];
const policies = [['terms','用户服务协议',7],['privacy','隐私政策',8]];

async function run(browser, width, role) {
  const mobile = width < 600, guest = role === 'guest';
  const context = await browser.newContext({viewport:{width,height:844},hasTouch:mobile,isMobile:mobile,serviceWorkers:'block'});
  context.setDefaultTimeout(8000);
  const errors = [], external = [];
  let clicks = 0, downloads = 0;
  context.on('page', p => p.on('pageerror', e => errors.push(e.message)));
  await context.route('**/*', route => {
    const request = route.request(), url = new URL(request.url()), path = url.pathname;
    if (url.origin !== origin) {
      if (!request.isNavigationRequest()) return route.abort();
      external.push(url.href);
      return route.fulfill({contentType:'text/plain',body:'offline'});
    }
    if (!path.startsWith('/api/')) return request.method() === 'GET' ? route.continue() : route.abort();
    const reply = (data,extra) => route.fulfill({json:{success:true,data,...extra}});
    if (path === '/api/user/profile' || path === '/api/auth/refresh') return guest ? route.fulfill({status:401,json:{success:false}})
      : reply({id:role,username:'测试账号',isAdmin:role === 'admin'});
    if (request.method() !== 'GET') { errors.push(`unexpected write ${path}`); return route.abort(); }
    if (guest && !['/api/plugin/version','/api/plugin/download','/api/market/listings'].includes(path)) errors.push(`guest read ${path}`);
    if (path === '/api/plugin/download' && url.searchParams.get('browser') === 'chromium') {
      downloads++;
      return route.fulfill({headers:{'content-disposition':'attachment; filename=fixture.zip'},body:'local fixture'});
    }
    if (path === '/api/notifications') return reply({items:[],userId:role});
    return reply([],{total:0,hasMore:false});
  });
  const page = await context.newPage();
  const visit = path => page.goto(origin+path);
  const click = async control => { await (mobile ? control.tap() : control.click()); clicks++; };
  const button = name => page.getByRole('button',{name,exact:true});
  const link = name => page.getByRole('link',{name,exact:true});
  const shot = name => page.screenshot({path:`${out}/${name}-${width}.png`});
  async function landed(path,title) {
    await expect(page).toHaveURL(origin+path);
    if (title) await expect(page.getByRole('heading',{name:title,exact:true,level:1})).toBeVisible();
  }
  async function login(next) {
    await page.waitForURL(url => url.pathname === '/login' && url.searchParams.get('next') === next);
    await expect(page.getByPlaceholder('请输入邮箱')).toBeVisible();
  }
  async function service(index) {
    const [slug,name] = services[index];
    await click(link(name));
    await landed('/services/'+slug,name);
  }
  try {
    if (role === 'admin') {
      await visit('/admin/dispatch-orders');
      await landed('/admin/generations?tab=dispatch','临摹图需');
      await expect(page.getByLabel('搜索派单')).toBeVisible();
      await visit('/admin/generations?tab=dispatch-reviews');
      await landed('/dispatch?view=hall','接单大厅');
      await visit('/admin/generations?tab=dispatch-reviews&job=test-1');
      await landed('/dispatch?view=hall&panel=reviews&job=test-1');
      await expect(page.getByRole('dialog')).toBeVisible();
      console.log(width,'legacy dispatch redirects passed');
      return;
    }

    await visit('/');
    await landed('/market','图市');
    for (const [index,[, ,action,target]] of services.entries()) {
      // Cover each ordered pair of neighboring services from the market footer.
      await service(index);
      await service((index+1)%3);
      await service(index);
      await click(link('浏览图市'));
      await landed('/market','图市');
      await service(index);
      await click(link(action));
      if (target === '/market') await landed('/market','图市');
      else {
        if (guest) await login(target);
        else if (target === '/home') {
          await landed(target);
          await expect(page.getByTitle('新建文件夹')).toBeVisible();
        } else await landed(target,'手机壳彩绘派单');
        await visit('/market');
      }
    }
    console.log(width,role,'service links passed');
    if (guest) {
      await click(link('登录/注册'));
      await login('/market');
      for (const [to,back,field] of [['注册','登录','username'],['立即注册','立即登录','username'],['找回密码','立即登录','newPassword']]) {
        await click(button(to).first());
        await expect(page.locator(`input[name="${field}"]`)).toBeVisible();
        await click(button(back).first());
        await expect(button('找回密码')).toBeVisible();
      }
      for (const [i,[slug,name,count]] of policies.entries()) {
        await click(link(name));
        await landed('/'+slug,name);
        const anchors = page.locator('aside nav a');
        await expect(anchors).toHaveCount(count);
        if (mobile) await expect(anchors.first()).toBeHidden();
        else for (let j=0; j<count; j++) {
          const hash = `#${slug}-section-${j+1}`;
          await click(anchors.nth(j));
          await landed('/'+slug+hash);
          await expect(page.locator(hash+' h2')).toBeInViewport({ratio:1});
        }
        await shot(slug);
        const [other,label] = policies[1-i];
        await click(link(label));
        await landed('/'+other,label);
        await click(link('返回登录'));
        await login(null);
      }
      console.log(width,'guest modes and legal links passed');
      await visit('/market');
    }

    await click(page.getByRole('link',{name:/浏览器插件/}));
    await landed('/plugin','安装造梦AI采图插件');
    const contact = link('联系在线客服');
    for (const expanded of [false,true]) {
      if (expanded) await click(button('展开安装步骤'));
      await expect(contact).toHaveCount(expanded ? 2 : 1);
      await click(contact.first());
      await landed('/support');
      const dialog = page.getByRole('dialog',{name:'在线客服'});
      await expect(dialog).toBeVisible();
      if (guest) {
        await click(dialog.getByText('联系管理员',{exact:true}));
        await expect(dialog.getByText('微信',{exact:true})).toBeVisible();
        await click(dialog.getByRole('link',{name:'登录/注册'}));
        await login('/support');
      } else await expect(dialog.getByRole('log')).toBeVisible();
      await visit('/plugin');
    }
    if (guest) {
      for (const name of [/安装插件：下载并展开指引/,'重新下载',...(mobile?['下载插件包']:[])]) {
        const download = page.waitForEvent('download');
        await click(button(name));
        assert.equal((await download).suggestedFilename(),'fixture.zip');
        await expect(button('收起安装步骤')).toBeVisible();
        await expect(page.getByText(/插件包已开始下载/)).toHaveCount(1);
      }
      assert.equal(downloads,mobile?3:2);
      await click(button('收起安装步骤'));
      await expect(contact).toHaveCount(1);
      for (const entry of await page.locator('main a[href^="https://"]').all()) {
        const href = await entry.getAttribute('href');
        const popup = page.waitForEvent('popup');
        await click(entry);
        const tab = await popup;
        await expect(tab).toHaveURL(href);
        assert.equal(external.at(-1),href);
        await tab.close();
      }
      await shot('plugin');
    }
    console.log({width,role,clicks,downloads,external:external.length});
  } finally {
    await context.close();
    assert.deepEqual(errors,[]);
  }
}

const browser = await chromium.launch();
try {
  for (const width of [1280,390]) for (const role of ['guest','member','admin']) await run(browser,width,role);
} finally { await browser.close(); }
