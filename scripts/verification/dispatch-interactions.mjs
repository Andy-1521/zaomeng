// Exercise list changes and repeated detail views with a fixed local API latency.
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium, expect } from '@playwright/test';

const origin = new URL(process.env.PREVIEW_ORIGIN || 'http://127.0.0.1:5001');
assert.ok(['127.0.0.1', 'localhost'].includes(origin.hostname));
const out = process.env.SCREENSHOT_DIR || '.cache/dispatch-interactions';
const baseline = process.env.LIST_BASELINE === '1';
await mkdir(out, { recursive: true });
const browser = await chromium.launch();
try {
  for (const width of [1061, 862, 640, 390, 320]) {
    const page = await browser.newPage({viewport: {width, height: 746}, serviceWorkers: 'block'});
    const user = {id: 'buyer', username: '预览用户', isAdmin: false};
    const errors = [], reads = [], times = [];
    const photo = '/assets/market-hero/thumbs/dev-market-01.webp';
    const counts = {all: 125, pending_assignment: 19, in_progress: 22, processing: 41, producing: 0, artwork: 22, reply: 1, intervention: 2, delivered: 0, review: 0, aftersale: 0, completed: 84, cancelled: 0};
    page.on('pageerror', error => errors.push(error.message));
    await page.route('**/api/**', async route => {
      const {pathname, searchParams: q} = new URL(route.request().url());
      const reply = (data, extra) => route.fulfill({json: {success: true, data, ...extra}});
      if (pathname === '/api/user/profile' || pathname === '/api/auth/refresh') return reply(user);
      if (pathname === '/api/notifications') return reply({items: [], userId: user.id});
      if (pathname === '/api/admin/dispatch-orders/auto-claim') return route.fulfill({json:{enabled:false}});
      if (pathname === '/api/admin/dispatch-reviews') return route.fulfill({json:{items:[]}});
      if (pathname !== '/api/dispatch/orders') return reply([]);
      const view = q.get('view'), group = q.get('group') || q.get('status') || 'all';
      const start = (Number(q.get('page')) - 1) * 20;
      const rows = Array.from({length: Math.min(20, counts[group] - start)}, (_, i) => {
        const n = start + i + 1;
        const status = group === 'in_progress' || n <= 22 ? 'in_progress' : n <= 41 ? 'pending_assignment' : 'completed';
        return {id: String(n), userId: user.id, orderNumber: `DP${n}`, title: `图案 ${n}`, status, material: '通用',
          sourceImageUrl: photo, sourceThumbnailUrl: photo, deliveryHours: 24, createdAt: '2026-12-01T04:00:00Z',
          ...(view === 'mine' && status === 'in_progress' && {productionProgress: ['效果图审核中','画师修稿中','PSD 复核中'][i % 3]}),
          ...(view === 'hall' && status === 'in_progress' && {artworkReview: {id: `j${n}`, status: 'review'},
            buyerAccount:{name:'晴晴'},designerUserId:'artist',designerName:'阿川',
            reviewOwnership: {canWrite:user.isAdmin,canReassign:user.isAdmin, canClaim:user.isReviewer}})};
      });
      reads.push({group, start, order:q.get('order')});
      await delay(120);
      return reply(rows, {counts, hasMore: counts[group] > start + 20});
    });
    await page.goto(new URL('/dispatch?view=mine', origin).href);
    const cards = page.locator('main article');
    const nav = page.getByRole('navigation', {name: '订单分页'});
    const checkFilters = async name => {
      await expect(page.getByRole('tablist',{name:'派单视图'})).toHaveCount(0);
      const workspace = page.getByRole('navigation',{name:'工作区'});
      await expect(workspace).toBeInViewport();
      const dispatch = workspace.getByRole('link',{name:'临摹画图'});
      if (user.isAdmin) {
        await expect(dispatch).toHaveAttribute('href','/dispatch?view=mine');
        await expect(page.getByRole('heading',{name:'审核工作台'})).toBeVisible();
      } else await expect(dispatch).toHaveAttribute('aria-current','page');
      await expect(page.locator('nav nav[aria-label="工作区"]')).toHaveCount(0);
      const area = await workspace.boundingBox();
      const first = await cards.first().boundingBox();
      assert.ok(width >= 640 ? area.x + area.width <= first.x : area.y > first.y + first.height, `导航与订单重叠: ${width}px`);
      assert.ok(first.x + first.width <= width, `订单超出页面: ${width}px`);
      const group = page.getByRole('group', {name, exact:true});
      const clipped = await group.evaluate(root => {
        const bounds = root.getBoundingClientRect();
        return Array.from(root.querySelectorAll('button,select,button span')).filter(control => {
          const rect = control.getBoundingClientRect();
          return rect.left < bounds.left - 1 || rect.right > bounds.right + 1 || control.scrollWidth > control.clientWidth + 1;
        }).map(control => control.getAttribute('aria-label') || control.textContent);
      });
      assert.deepEqual(clipped,[],`${width} ${name}: ${clipped.join(', ')}`);
      if (width < 640) assert.ok((await group.boundingBox()).height <= 83, `${width} ${name} 超过两行`);
    };
    await expect(cards).toHaveCount(20);
    if (!baseline) {
      await checkFilters('订单状态');
      await expect(cards.first().getByText('处理中', {exact: true})).toBeVisible();
      await expect(cards.getByText(/效果图审核中|画师修稿中|PSD 复核中/)).toHaveCount(0);
      await expect(nav).toContainText('1 / 7');
    }
    await page.screenshot({path: `${out}/mine-${width}.png`});
    const startReads = reads.length;
    for (let i = 0; i < 3; i++) {
      const dialog = page.getByRole('dialog', {name: '图案 1', exact: true});
      const start = performance.now();
      await cards.first().getByText('图案 1', {exact: true}).click();
      await dialog.waitFor({state: 'visible'});
      times.push(Math.round(performance.now() - start));
      if (!baseline) await expect(dialog.getByText('处理中', {exact: true})).toBeVisible();
      await delay(240);
      await dialog.getByRole('button',{name:'关闭订单详情'}).click();
      await dialog.waitFor({state:'hidden'});
      await delay(240);
    }
    console.log({width, detailReads: reads.length - startReads, clickToDialogMs: times});
    if (!baseline) assert.ok(reads.length - startReads <= 1);
    if (!baseline) {
      // Return to the last good list while another filter is loading and the refresh fails.
      const filters = page.getByRole('group',{name:'订单状态',exact:true});
      const slowGroup = '**/api/dispatch/orders?view=mine&group=completed*';
      await page.route(slowGroup, async route => { await delay(1500); await route.abort(); });
      const groupRequest = page.waitForRequest(slowGroup);
      await filters.getByRole('button',{name:/^已完成/}).click();
      await groupRequest;
      await page.evaluate(() => window.dispatchEvent(new Event('dispatchOrdersChanged')));
      const mine = '**/api/dispatch/orders?view=mine&group=all*';
      await page.route(mine, route => route.fulfill({status:503, json:{success:false}}), {times:1});
      const failed = page.waitForResponse(mine);
      await filters.getByRole('button',{name:/^全部/}).click();
      await failed;
      await page.unroute(slowGroup);
      await expect(cards).toHaveCount(20);
      await expect(nav).toContainText('1 / 7');
    }
    await page.getByRole('group', {name: '订单状态'}).getByRole('button', {name: /^处理中/}).click();
    await expect.poll(() => reads.at(-1).group).toBe('processing');
    await expect(nav).toBeVisible();
    if (!baseline) await expect(nav).toContainText('1 / 3');
    await nav.getByText('下一页').click();
    await expect(cards.first()).toContainText('图案 21');
    await expect(cards.first()).toBeInViewport();
    if (!baseline) await expect(nav).toContainText('2 / 3');
    await nav.getByText('下一页').click();
    await expect(cards).toHaveCount(1);
    await expect(nav.getByText('下一页')).toBeDisabled();
    user.isAdmin = true;
    await page.goto(new URL('/dispatch?view=hall', origin).href);
    await expect(page).toHaveURL(new URL('/dispatch?view=hall', origin).href);
    await expect(cards).toHaveCount(20);
    if (!baseline) await checkFilters('大厅订单状态');
    const statuses = page.getByRole('group',{name:'大厅订单状态'});
    await expect(statuses.getByRole('button')).toHaveText(['全部订单125','待接单19','制作中','待审稿22','待确认','售后']);
    await expect(statuses.getByRole('button',{name:/全部订单/})).toHaveAttribute('aria-pressed','true');
    await expect(page.getByRole('group',{name:'订单提醒'}).getByRole('button')).toHaveText(['待回复 1','异常 2']);
    await statuses.getByRole('button',{name:/待审稿/}).click();
    await expect.poll(() => reads.at(-1).group).toBe('artwork');
    if (!baseline) {
      await expect(nav).toContainText('1 / 2');
      const target = cards.nth(12).getByText(/下单 /);
      await target.evaluate(el => el.scrollIntoView({block:'center',behavior:'instant'}));
      const oldY = await page.evaluate(() => window.scrollY);
      assert.ok(oldY > 0, `${width}px 列表未滚动`);
      const oldUrl = page.url();
      await target.click();
      const panel = page.getByRole('dialog',{name:'彩绘审稿'});
      await expect(panel.locator('header').first()).toContainText('图案 13');
      await panel.getByRole('button',{name:'关闭审稿'}).click();
      await expect(panel).toHaveCount(0);
      await expect(page).toHaveURL(oldUrl);
      await expect(statuses.getByRole('button',{name:/待审稿/})).toHaveAttribute('aria-pressed','true');
      await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(oldY);
    }
    await nav.getByText('下一页').click();
    await expect(cards).toHaveCount(2);
    await expect(nav.getByText('下一页')).toBeDisabled();
    await expect(cards.first()).toContainText(/审/);
    await page.screenshot({path: `${out}/hall-${width}.png`});
    if (!baseline) {
      await checkFilters('大厅订单状态');
      await expect(nav).toContainText('2 / 2');
      await cards.first().getByText(/下单 /).click();
      const panel = page.getByRole('dialog',{name:'彩绘审稿'});
      const queue = panel.getByRole('navigation',{name:'本页待审稿件'});
      await expect(queue).toContainText('1 / 2');
      await expect(queue.getByRole('button',{name:'上一张'})).toBeDisabled();
      await queue.getByRole('button',{name:'下一张'}).click();
      await expect(queue).toContainText('2 / 2');
      await expect(panel.locator('header').first()).toContainText('图案 22');
      await expect(queue.getByRole('button',{name:'下一张'})).toBeDisabled();
      await panel.getByRole('button',{name:'关闭审稿'}).click();
      await expect(panel).toHaveCount(0);
      await expect(nav).toContainText('2 / 2');
      counts.artwork = 20;
      await page.evaluate(() => window.dispatchEvent(new Event('dispatchOrdersChanged')));
      await expect(cards).toHaveCount(20);
      await expect(nav).toHaveCount(0);
      await expect(page.getByRole('button',{name:'上一页'})).toHaveCount(0);
      await expect(page.getByRole('button',{name:'下一页'})).toHaveCount(0);
      const assign = cards.getByRole('button', {name:/^指派审核员/});
      await expect(assign).toHaveCount(0);
      user.isAdmin = false;
      user.isReviewer = true;
      await page.evaluate(() => window.dispatchEvent(new Event('focus')));
      await expect(page.getByRole('switch',{name:'自动接单'})).toHaveCount(0);
      await expect(assign).toHaveCount(0);
      await expect(page.getByRole('region',{name:'临摹画图'})).toBeVisible();
      await expect(cards.getByText('接手审核')).toHaveCount(0);
    }
    assert.deepEqual(errors, []);
    await page.close();
  }
} finally { await browser.close(); }
