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
  for (const width of [1061, 390]) {
    const page = await browser.newPage({viewport: {width, height: 746}, serviceWorkers: 'block'});
    const user = {id: 'buyer', username: '预览用户', isAdmin: true};
    const errors = [], reads = [], times = [];
    const photo = '/assets/market-hero/thumbs/dev-market-01.webp';
    const counts = {all: 125, pending_assignment: 19, in_progress: 22, processing: 41, delivered: 0, review: 0, aftersale: 0, completed: 84, cancelled: 0};
    page.on('pageerror', error => errors.push(error.message));
    await page.route('**/api/**', async route => {
      const {pathname, searchParams: q} = new URL(route.request().url());
      const reply = (data, extra) => route.fulfill({json: {success: true, data, ...extra}});
      if (pathname === '/api/user/profile' || pathname === '/api/auth/refresh') return reply(user);
      if (pathname === '/api/notifications') return reply({items: [], userId: user.id});
      if (pathname !== '/api/dispatch/orders') return reply([]);
      const view = q.get('view'), group = q.get('group') || q.get('status') || 'all';
      const start = (Number(q.get('page')) - 1) * 20;
      const rows = Array.from({length: Math.min(20, counts[group] - start)}, (_, i) => {
        const n = start + i + 1;
        const status = group === 'in_progress' || n <= 22 ? 'in_progress' : n <= 41 ? 'pending_assignment' : 'completed';
        return {id: String(n), userId: user.id, orderNumber: `DP${n}`, title: `图案 ${n}`, status, material: '通用',
          sourceImageUrl: photo, sourceThumbnailUrl: photo, deliveryHours: 24, createdAt: '2026-12-01T04:00:00Z',
          ...(view === 'mine' && status === 'in_progress' && {productionProgress: ['效果图审核中','画师修稿中','PSD 复核中'][i % 3]}),
          ...(view === 'hall' && status === 'in_progress' && {artworkReview: {id: `j${n}`, status: 'review', flatStage: 'preview'},
            reviewOwnership: {canReassign:user.isAdmin, canClaim:user.isReviewer}})};
      });
      reads.push({group, start, order:q.get('order')});
      await delay(120);
      return reply(rows, {counts, hasMore: counts[group] > start + 20});
    });
    await page.goto(new URL('/dispatch?view=mine', origin).href);
    const cards = page.locator('main article');
    const nav = page.getByRole('navigation', {name: '订单分页'});
    await expect(cards).toHaveCount(20);
    if (!baseline) {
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
      // Return to the last good list while the other tab is still loading and the refresh fails.
      const slowHall = '**/api/dispatch/orders?view=hall*';
      await page.route(slowHall, async route => { await delay(1500); await route.abort(); }, {times:1});
      const hallRequest = page.waitForRequest(slowHall);
      await page.getByRole('tab', {name:'接单大厅'}).click();
      await hallRequest;
      await page.evaluate(() => window.dispatchEvent(new Event('dispatchOrdersChanged')));
      const mine = '**/api/dispatch/orders?view=mine*';
      await page.route(mine, route => route.fulfill({status:503, json:{success:false}}), {times:1});
      const failed = page.waitForResponse(mine);
      await page.getByRole('tab', {name:'我的派单'}).click();
      await failed;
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
    await page.getByRole('tab', {name:'接单大厅'}).click();
    await expect(cards).toHaveCount(20);
    await page.getByRole('group', {name:'大厅订单状态'}).getByRole('button',{name:/^处理中/}).click();
    await expect.poll(() => reads.at(-1).group).toBe('in_progress');
    if (!baseline) await expect(nav).toContainText('1 / 2');
    await nav.getByText('下一页').click();
    await expect(cards).toHaveCount(2);
    await expect(nav.getByText('下一页')).toBeDisabled();
    await expect(cards.first()).toContainText(/审/);
    await page.screenshot({path: `${out}/hall-${width}.png`});
    if (!baseline) {
      await expect(nav).toContainText('2 / 2');
      counts.in_progress = 20;
      await page.evaluate(() => window.dispatchEvent(new Event('dispatchOrdersChanged')));
      await expect(cards).toHaveCount(20);
      await expect(nav).toContainText('1 / 1');
      await expect(nav.getByText('上一页')).toBeDisabled();
      await expect(nav.getByText('下一页')).toBeDisabled();
      const assign = cards.getByRole('button', {name:/^指派审核员/});
      await expect(assign.first()).toBeVisible();
      user.isAdmin = false;
      user.isReviewer = true;
      await page.evaluate(() => window.dispatchEvent(new Event('focus')));
      await expect(page.getByText('审核员 · 全部用户的订单')).toBeVisible();
      await expect(assign).toHaveCount(0);
      await expect(cards.first()).toContainText('接手审核');
    }
    assert.deepEqual(errors, []);
    await page.close();
  }
} finally { await browser.close(); }
