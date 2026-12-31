// Local browser fixtures only. No credentials, account changes or payments.
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { chromium, expect } from '@playwright/test';

const origin = new URL(process.env.PREVIEW_ORIGIN || 'http://127.0.0.1:5001');
assert.ok(['127.0.0.1', 'localhost'].includes(origin.hostname));
const output = '.cache/profile-navigation';
await mkdir(output, { recursive: true });
const browser = await chromium.launch();
try {
  for (const width of [1360, 390]) {
    const page = await browser.newPage({ viewport: { width, height: 820 }, serviceWorkers: 'block' });
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    let user = { id: 'user-a', username: '本地测试', email: 'first@example.test', points: 3,
      isAdmin: true, isReviewer: true, isDesigner: true, inviteCode: 'fixture', vipCents: 80 };
    const otherUser = { id: 'user-b', username: '另一账号', points: 1 };
    let reads = 0;
    let pendingRefresh;
    function delayNextProfile() {
      let request, release;
      const waiting = new Promise(resolve => { release = resolve; });
      pendingRefresh = intercepted => { request = intercepted; return waiting; };
      return {
        started: () => expect.poll(() => Boolean(request)).toBe(true),
        async respond(data) {
          const response = page.waitForResponse(result => result.request() === request);
          release(data);
          await (await response).finished();
          await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        },
      };
    }
    await page.route('**/api/**', async route => {
      const { pathname } = new URL(route.request().url());
      const success = data => route.fulfill({ json: { success: true, data } });
      if (pathname === '/api/user/profile') {
        reads++;
        const pending = pendingRefresh;
        pendingRefresh = undefined;
        const result = pending ? await pending(route.request()) : user;
        return result ? success(result) : route.fulfill({ status: 401, json: { success: false } });
      }
      if (pathname === '/api/auth/login') {
        user = otherUser;
        return success(user);
      }
      if (pathname === '/api/auth/logout') {
        user = null;
        return success(null);
      }
      if (pathname === '/api/notifications') return success({ userId: user?.id, items: [] });
      return success([]);
    });
    const visit = path => page.goto(new URL(path, origin).href, { waitUntil: 'domcontentloaded' });
    const heading = name => page.locator('main').getByRole('heading', { name, exact: true });
    const accountMenu = page.getByRole('button', { name: '打开个人菜单' });
    const focus = () => page.evaluate(() => window.dispatchEvent(new Event('focus')));
    const cachedUser = () => page.evaluate(() => JSON.parse(localStorage.getItem('user')));
    // Keep cold route compilation time out of the one-second entry deduplication window.
    const start = Date.now();
    await page.clock.setFixedTime(start);
    for (const [path, title] of [['/profile', '个人资料'], ['/profile/transactions', '账户明细'],
      ['/profile?tab=recharge', '充值中心'], ['/profile/security', '安全中心']]) {
      const before = reads;
      await visit(path);
      await expect(heading(title)).toBeVisible({ timeout: 15000 });
      assert.equal(reads - before, 1, `${path} must reuse the initial session verification`);
    }

    // Enter after the provider's short deduplication window and hold the revalidation open.
    await page.clock.setFixedTime(start + 1100);
    const entry = delayNextProfile();
    await accountMenu.click();
    await expect(page.getByRole('menuitem', { name: '管理员后台' })).toBeVisible();
    await page.getByRole('menuitem', { name: '个人信息' }).click();
    await entry.started();
    await expect(heading('个人资料')).toBeVisible();
    const edit = page.getByRole('button', { name: '修改', exact: true });
    const input = page.locator('main').getByRole('textbox');
    await edit.click();
    await expect(input).toHaveValue(user.username);
    await input.fill('正在编辑');
    user = { ...user, username: '后台新昵称', email: 'updated@example.test' };
    await entry.respond(user);
    await expect(page.locator('main').getByText(user.email)).toBeVisible();
    await expect(input).toHaveValue('正在编辑');
    await expect(page.locator('main')).not.toContainText('Invalid Date');
    await page.screenshot({ path: `${output}/profile-${width}.png`, animations: 'disabled' });
    await page.getByRole('button', { name: '取消', exact: true }).click();
    await edit.click();
    await expect(input).toHaveValue(user.username);

    // A new, sparse account must not inherit optional fields or permissions from the old one.
    const oldUser = user;
    const stale = delayNextProfile();
    await focus();
    await stale.started();
    user = otherUser;
    await focus();
    await expect(page.locator('main').getByText(user.username)).toBeVisible();
    await expect(input).toHaveCount(0);
    assert.deepEqual(await cachedUser(), otherUser);
    await stale.respond(oldUser);
    assert.deepEqual(await cachedUser(), otherUser);
    await expect(page.locator('main')).not.toContainText(oldUser.email);
    await accountMenu.click();
    await expect(page.getByRole('menuitem', { name: '管理员后台' })).toHaveCount(0);

    // A delayed successful refresh cannot sign the user back in after logout.
    await visit('/market');
    await expect(accountMenu).toBeVisible({ timeout: 15000 });
    const beforeLogout = delayNextProfile();
    await focus();
    await beforeLogout.started();
    await accountMenu.click();
    await page.getByRole('menuitem', { name: '退出登录' }).click();
    const login = page.getByRole('link', { name: '登录/注册' });
    await expect(login).toBeVisible();
    await beforeLogout.respond(otherUser);
    assert.equal(await cachedUser(), null);
    await expect(login).toBeVisible();
    await expect(accountMenu).toHaveCount(0);

    await visit('/profile/security');
    await expect(page).toHaveURL(url => url.pathname === '/login' && url.searchParams.get('next') === '/profile/security');
    await expect(heading('安全中心')).toHaveCount(0);

    // Support shows the current account without triggering its own profile revalidation.
    const beforeLogin = reads;
    const initial = delayNextProfile();
    await visit('/login?next=/support');
    await initial.started();
    await page.locator('input[name="email"]').fill('fixture@example.test');
    await page.locator('input[name="password"]').fill('local-fixture');
    await page.locator('button[data-ui-button="primary"]').filter({ hasText: /^登录$/ }).click();
    await expect(page).toHaveURL(url => url.pathname === '/support', { timeout: 15000 });
    await page.getByRole('button',{name:'关闭在线客服'}).click();
    await expect(accountMenu).toBeVisible();
    assert.equal(reads - beforeLogin, 1);
    await initial.respond(null);
    assert.deepEqual(await cachedUser(), otherUser);
    await expect(accountMenu).toBeVisible();
    assert.deepEqual(errors, []);
    await page.close();
  }
  console.log('PASS single profile verification, editing during refresh, isolated account switch, stale login/logout responses and guest redirects');
} finally { await browser.close(); }
