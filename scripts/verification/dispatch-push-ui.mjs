// Run from a built project. Serve only the static shell; never contact an app server or a push provider.
import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import { chromium, expect } from '@playwright/test';

const out = await mkdtemp(join(tmpdir(), 'zaomeng-push-ui-'));
const html = await readFile('.next/server/app/dispatch.html');
const manifest = JSON.parse(await readFile('.next/server/app/manifest.webmanifest.body', 'utf8'));
assert.equal(manifest.display, 'standalone');
assert.equal(manifest.start_url, '/dispatch?view=hall');
const types = { '.js':'text/javascript', '.css':'text/css', '.png':'image/png', '.woff2':'font/woff2' };
const server = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  const image = url.searchParams.get('url');
  const path = url.pathname === '/_next/image' && ['/assets/32.png','/points-icon.png'].includes(image) ? image : url.pathname;
  if (req.method === 'GET' && path === '/dispatch') return res.writeHead(200, { 'Content-Type':'text/html; charset=utf-8' }).end(html);
  if (req.method === 'GET' && path === '/manifest.webmanifest') return res.writeHead(200, { 'Content-Type':'application/manifest+json' }).end(JSON.stringify(manifest));
  if (req.method === 'GET' && (/^\/(?:_next\/static|assets|images)\//.test(path) || path === '/points-icon.png') && types[extname(path)]) {
    const file = path.startsWith('/_next/') ? path.replace('/_next/', '.next/') : 'public' + path;
    const bytes = await readFile(file).catch(() => null);
    if (bytes) return res.writeHead(200, { 'Content-Type':types[extname(path)] }).end(bytes);
  }
  res.writeHead(404).end();
});

function mockPush(iphone) {
  const store = sessionStorage;
  if (iphone) Object.defineProperty(navigator, 'standalone', { get: () => store.installed === 'yes' });
  window.Notification = {
    get permission() { return store.permission || 'default'; },
    async requestPermission() {
      if (!navigator.userActivation.isActive) throw Error('Permission request outside the button handler');
      store.prompts = Number(store.prompts || 0) + 1;
      if (store.hang === 'permission') await new Promise(resolve => { window.finishPrompt = resolve; });
      return store.permission = store.answer || 'granted';
    },
  };
  const current = () => !store.pushKey ? null : {
    options: { applicationServerKey: Uint8Array.from(atob(store.pushKey), c => c.charCodeAt(0)).buffer },
    toJSON: () => ({ endpoint:'https://test.invalid/device', keys:{ p256dh:'test', auth:'test' } }),
    async unsubscribe() { delete store.pushKey; return true; },
  };
  const registration = {
    active: { scriptURL: location.origin + '/dispatch-push.js' },
    pushManager: {
      getSubscription: async () => current(),
      async subscribe(options) {
        if (!options.userVisibleOnly || store.permission !== 'granted') throw Error('Missing permission');
        if (store.hang === 'subscribe') await new Promise(resolve => { window.finishSubscribe = resolve; });
        store.pushKey = btoa(String.fromCharCode(...options.applicationServerKey));
        return current();
      },
    },
  };
  Object.defineProperty(navigator, 'serviceWorker', { value: {
    getRegistration: async () => store.registered ? registration : undefined,
    async register(path, options) {
      if (path !== '/dispatch-push.js' || options.scope !== '/') throw Error('Wrong worker');
      store.registered = 'yes';
      return registration;
    },
    ready: Promise.resolve(registration),
  } });
}

let browser;
try {
  await new Promise((resolve,reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  browser = await chromium.launch();
  for (const [device, width] of [['desktop',1280],['desktop',390],['ipad',768],['android',844],['iphone',390]]) {
    const iphone = device === 'iphone';
    const context = await browser.newContext({ viewport:{ width, height:844 }, serviceWorkers:'block',
      ...(device === 'android' && { userAgent:'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/131.0.0.0 Mobile Safari/537.36' }),
      ...(device === 'ipad' && { userAgent:'Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1' }),
      ...(iphone && { userAgent:'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1' }) });
    await context.addInitScript(mockPush, iphone);
    const page = await context.newPage();
    await page.clock.install();
    page.setDefaultTimeout(5000);
    const errors = [], calls = [];
    page.on('pageerror', error => errors.push(error.message));
    const user = { id:'admin', username:'管理员', isAdmin:true };
    const prefs = { admin:{topics:{}}, buyer:{topics:{}} };
    const pending = { id:'review', key:'review', actionable:true, read:false, kind:'admin-artwork',
      title:'麻将实底', actionLabel:'打开审稿', href:'/dispatch?view=hall', description:'初稿已就绪，等待审稿。' };
    let enabled = true, subscribed = false, refuse = false, taken = false;
    let publicKey = Buffer.alloc(65, 251).toString('base64url');
    await context.route('**/*', async route => {
      const request = route.request(), url = new URL(request.url());
      if (url.origin !== origin) return route.abort();
      if (!url.pathname.startsWith('/api/')) return route.continue();
      const ok = json => route.fulfill({ json:{success:true, ...json} });
      if (url.pathname === '/api/auth/logout') return route.fulfill({ headers: { 'X-Dispatch-Push-Detach':'unconfirmed' }, json:{success:true} });
      if (url.pathname === '/api/user/profile' || url.pathname === '/api/auth/refresh') return ok({ data:user });
      if (url.pathname === '/api/notifications') return ok({ data:{ userId:user.id, items:user.id === 'buyer' ? [] : [pending], partial:false } });
      if (url.pathname === '/api/admin/dispatch-orders/auto-claim') return ok({ enabled:false });
      if (url.pathname !== '/api/notifications/push') return ok({ data:[], items:[], records:[], stats:{} });
      if (url.searchParams.has('preferences')) {
        const preferences = prefs[user.id];
        if (request.method()==='PATCH') {
          const change = request.postDataJSON();
          assert.equal(change.accountId,user.id);
          if (change.quiet) preferences.quiet = change.quiet;
          else preferences.topics[change.topic] = change.enabled;
        }
        return ok({preferences, accountId:user.id, audience:user.isAdmin?'admin':'buyer'});
      }
      if (request.method() === 'GET') {
        const summary = url.searchParams.get('summary') === '1';
        calls.push(summary ? 'summary' : 'config');
        return ok(enabled ? { enabled, ...(summary ? {hasDevice:subscribed} : {publicKey}), accountId:user.id, audience:user.isAdmin?'admin':'buyer' } : { enabled });
      }
      const { action, accountId, subscription } = request.postDataJSON();
      if (request.method() !== 'POST' || accountId !== user.id || subscription?.endpoint !== 'https://test.invalid/device') errors.push('invalid push request');
      calls.push(action);
      if (taken || refuse) return route.fulfill({ status:taken ? 409 : 503, json:{success:false,message:'测试发送失败'} });
      if (action === 'subscribe') subscribed = true;
      if (action === 'unsubscribe') subscribed = false;
      return ok({ subscribed });
    });
    const center = page.getByRole('region',{name:'通知中心'});
    const toggle = center.getByRole('switch',{name:'手机通知'});
    const test = center.getByRole('button',{name:'10 秒后测试'});
    const snapshot = async name => {
      assert.ok(await center.evaluate(node => {
        const rect = node.getBoundingClientRect();
        return rect.left >= 0 && rect.right <= innerWidth + 1 && rect.bottom <= innerHeight && node.scrollWidth <= node.clientWidth + 1;
      }));
      await expect.poll(() => page.locator('nav img:visible').evaluateAll(images => images.filter(i => !i.complete || !i.naturalWidth).map(i => i.src))).toEqual([]);
      await page.screenshot({path:join(out,`${width}-${name}.png`)});
    };
    const open = async (reload = true) => {
      if (reload) await page.reload();
      await page.getByRole('button',{name:/^通知(?:，|$)/}).click();
      await expect(center).toBeVisible();
    };
    const preferences = async () => {
      const gear = center.getByRole('button',{name:'通知偏好'});
      await gear.click();
      const dialog = page.getByRole('dialog',{name:'通知偏好'});
      const option = name => dialog.getByRole('switch',{name,exact:true});
      await expect(option('客服回复')).toBeChecked();
      await expect(option('普通新订单')).toHaveCount(user.isAdmin ? 1 : 0);
      if (user.isAdmin) await expect(option('普通新订单')).not.toBeChecked();
      const label = user.isAdmin ? '画师提问' : '客服回复';
      await option(label).click();
      await expect(option(label)).not.toBeChecked();
      await option('勿扰时段').click();
      await expect(option('勿扰时段')).toBeChecked();
      await dialog.getByLabel('开始').fill('22:30');
      await expect.poll(()=>prefs[user.id].quiet.start).toBe('22:30');
      if (user.isAdmin) await option('特急和超时仍提醒').click();
      await expect(dialog).toBeInViewport({ratio:1});
      assert.ok(await dialog.evaluate(el=>el.scrollWidth<=el.clientWidth+1));
      await page.screenshot({path:join(out,`${width}-${user.id}-preferences.png`)});
      await page.keyboard.press('Escape');
      await expect(dialog).toHaveCount(0);
      await open();
      await gear.click();
      await expect(option('勿扰时段')).toBeChecked();
      await expect(dialog.getByLabel('开始')).toHaveValue('22:30');
      await expect(option(label)).not.toBeChecked();
      if (user.isAdmin) await expect(option('特急和超时仍提醒')).toBeChecked();
      await dialog.getByRole('button',{name:'关闭通知偏好'}).click();
      await expect(gear).toBeFocused();
    };
    await page.goto(origin + manifest.start_url);
    await expect(page.locator('link[rel="manifest"]')).toHaveAttribute('href', '/manifest.webmanifest');
    await open(false);
    if (device === 'desktop' || device === 'ipad') {
      await expect(center).toContainText('打开审稿');
      await expect(toggle).toHaveCount(0);
      await expect(test).toHaveCount(0);
      const entry = center.getByRole('button',{name:/手机通知/});
      if (device === 'ipad') {
        await expect(entry).toHaveCount(0);
        assert.deepEqual(calls, []);
        await snapshot(device);
      } else {
        await expect(entry).toContainText('去设置');
        await snapshot(device);
        await entry.click();
        const modal = page.getByRole('dialog',{name:'手机通知'});
        await expect(modal).toContainText('加急、临期和订单待办');
        await expect(modal).toBeInViewport({ratio:1});
        const code = modal.getByRole('img',{name:'手机通知设置二维码'});
        await expect.poll(()=>code.evaluate(c=>{
          const pixels = c.getContext('2d').getImageData(0,0,c.width,c.height).data;
          return pixels.filter((v,i)=>i%4===0 && v===255).length;
        })).toBeGreaterThan(15000);
        await page.screenshot({path:join(out,`${width}-qr.png`)});
        await page.keyboard.press('Escape');
        await expect(modal).toHaveCount(0);
        await expect(entry).toBeFocused();
        const loaded = page.waitForResponse(r=>r.url().endsWith('/push?summary=1'));
        await entry.click();
        await (await loaded).finished();
        await expect(modal).toBeVisible();
        subscribed = true;
        const beforeRefresh = calls.length;
        await expect.poll(async ()=>{
          await page.clock.fastForward(5100);
          return calls.length;
        }).toBeGreaterThan(beforeRefresh);
        await expect(modal).toContainText('手机通知已开启');
        await expect(code).toHaveCount(0);
        await modal.getByRole('button',{name:'关闭手机通知'}).click();
        await expect(entry).toContainText('已开启');
        await snapshot('enabled');
        await preferences();
        enabled = false;
        const previous = calls.length;
        await open();
        await expect.poll(()=>calls.length).toBeGreaterThan(previous);
        await expect(entry).toHaveCount(0);
        assert.ok(calls.every(action=>action==='summary'));
        assert.equal(await page.evaluate(()=>sessionStorage.prompts || sessionStorage.registered),undefined);
      }
      assert.deepEqual(errors, []);
      await context.close();
      continue;
    }
    await page.goto(origin+'/dispatch?view=mine&phoneNotify=1');
    await expect(page.getByRole('switch',{name:'手机通知'})).toBeVisible();
    if (iphone) await expect(page.getByText(/添加到主屏幕/)).toBeVisible();
    await page.screenshot({path:join(out,`${width}-setup.png`)});
    await page.getByRole('button',{name:'收起手机通知设置'}).click();
    await expect(page).toHaveURL(origin+'/dispatch?view=mine');
    await open(false);
    if (iphone) {
      await expect(center).toContainText('添加到主屏幕');
      await expect(toggle).toBeDisabled();
      await snapshot('safari');
      await page.evaluate(() => { sessionStorage.installed = 'yes'; });
      await open();
    }
    await expect(toggle).toBeEnabled();
    assert.equal(await page.evaluate(() => sessionStorage.prompts || sessionStorage.registered), undefined);
    await page.evaluate(() => { sessionStorage.hang = 'permission'; });
    await toggle.click();
    await expect(center).toContainText('等待通知授权');
    await expect(toggle).toHaveAttribute('aria-busy','true');
    await page.clock.fastForward(21000);
    await expect(center).toContainText('未收到授权结果');
    await page.evaluate(() => { window.finishPrompt(); });
    assert.equal(await page.evaluate(() => sessionStorage.registered), undefined);
    await page.evaluate(() => { delete sessionStorage.hang; delete sessionStorage.permission; });
    await center.getByRole('button',{name:'重新检查'}).click();
    await page.evaluate(() => { sessionStorage.answer = 'default'; });
    await toggle.click();
    await expect(center).toContainText('未允许通知');
    await page.evaluate(() => { sessionStorage.answer = 'denied'; });
    await center.getByRole('button',{name:'重新检查'}).click();
    await toggle.click();
    await expect(center).toContainText('通知权限已关闭');
    await open();
    await expect(toggle).toBeDisabled();
    assert.equal(await page.evaluate(() => sessionStorage.registered), undefined);
    assert.ok(calls.every(call => call === 'config'));
    await page.evaluate(() => { sessionStorage.answer = 'granted'; delete sessionStorage.permission; });
    await open();
    await page.evaluate(() => { sessionStorage.hang = 'subscribe'; });
    await toggle.click();
    await expect(center).toContainText('正在连接推送服务');
    await expect(toggle).toBeDisabled();
    await page.clock.fastForward(21000);
    await expect(center).toContainText('推送服务未响应');
    await expect(toggle).not.toBeChecked();
    await snapshot('timeout');
    await page.evaluate(() => { delete sessionStorage.hang; window.finishSubscribe(); });
    await center.getByRole('button',{name:'重新检查'}).click();
    await expect(toggle).toBeEnabled();
    assert.ok(!calls.includes('subscribe'), 'late browser completion must not enroll a device');
    await toggle.click();
    await expect(toggle).toBeChecked();
    await open();
    await expect(toggle).toBeChecked();
    assert.equal(calls.at(-1), 'status');
    refuse = true;
    await test.click();
    await expect(center).toContainText('测试发送失败');
    await expect(center).not.toContainText('已排队');
    refuse = false;
    await center.getByRole('button',{name:'重新检查'}).click();
    await test.click();
    await expect(center).toContainText('测试已排队');
    await expect(test).toBeDisabled();
    await snapshot('queued');
    await preferences();
    taken = true;
    await open();
    await expect(center).toContainText('账号或订阅已变化');
    await expect(toggle).toBeDisabled();
    taken = false;
    publicKey = Buffer.alloc(65, 4).toString('base64url');
    await open();
    await expect(center).toContainText('订阅已失效');
    await expect(test).toHaveCount(0);
    await toggle.click();
    await expect(toggle).not.toBeChecked();
    assert.equal(await page.evaluate(() => sessionStorage.pushKey), undefined);
    await toggle.click();
    await expect(toggle).toBeChecked();
    await toggle.click();
    await expect(toggle).not.toBeChecked();
    assert.deepEqual(calls.filter(c => !['status','config'].includes(c)), ['subscribe','test','test','unsubscribe','subscribe','unsubscribe']);
    enabled = false;
    await open();
    await expect.poll(() => calls.at(-1)).toBe('config');
    await expect(toggle).toHaveCount(0);
    const previous = calls.length;
    Object.assign(user, { id:'buyer', isReviewer:false, isAdmin:false });
    enabled = true;
    await page.goto(origin+'/dispatch?view=mine');
    await open(false);
    await expect(toggle).toBeEnabled();
    await expect(center).toContainText('作品和修改稿交付时通知本机');
    assert.ok(calls.length > previous);
    await toggle.click();
    await open();
    await expect(toggle).toBeChecked();
    await snapshot('buyer');
    await preferences();
    // A server-side detach error still stops this browser's own push subscription.
    await page.evaluate(() => { sessionStorage.pushKey = btoa('stale'.repeat(13)); });
    await page.getByRole('button',{name:/^通知(?:，|$)/}).click();
    await page.getByRole('button',{name:/打开个人菜单/}).click();
    await page.getByRole('menuitem',{name:'退出登录'}).click();
    await expect.poll(() => page.evaluate(() => sessionStorage.pushKey)).toBeUndefined();
    assert.deepEqual(errors, []);
    await context.close();
  }
  console.log('PASS desktop QR, narrow desktop, iPad hidden; Android landscape + iPhone setup and push UI (mock APIs, permission and subscription), screenshots:', out);
} finally {
  await browser?.close();
  server.close();
}
