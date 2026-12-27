// Run with a local preview on port 5001: node scripts/verification/dispatch-ledger-ui.mjs
import assert from 'node:assert/strict';
import { mkdir, readFile } from 'node:fs/promises';
import { chromium, expect } from '@playwright/test';

const origin = new URL(process.env.PREVIEW_ORIGIN || 'http://127.0.0.1:5001');
assert.ok(['localhost', '127.0.0.1'].includes(origin.hostname));
const assets = [1, 2, 3, 4].map(n => '/assets/market-hero/thumbs/dev-market-0' + n + '.webp');
const snapshotDir = '.cache/dispatch-ledger-ui';
const order = {
  id: 'acceptance-order', orderNumber: 'DP-order-20261201', title: '时效与版本核对', userId: 'fixture-user',
  sourceImageUrl: assets[0], sourceImageUrls: assets.slice(0, 2), comparisonImageUrl: assets[3],
  deliveryVersions: [{ comparisonImageUrl: assets[2] }, { comparisonImageUrl: assets[3] }], revisionCount: 1,
  deliveryHours: 24, material: '自定义', materialTemplate: {key:'dispatch-templates/users/fixture-user/example.psd',name:'自选分层.psd'},
  status: 'completed', createdAt: '2026-12-01T01:00:00Z',
};
const points = [
  { id: 'paid', description: '钻石换积分', delta: 80, remainingPoints: 180, status: '已到账' },
  { id: 'spent', description: '彩绘提取', delta: -15, remainingPoints: 165, status: '任务处理中' },
  { id: 'pending', description: '在线充值', delta: 0, status: '待支付' },
].map(row => ({ ...row, wallet: 'points' }));
const diamond = { id: 'dispatch', wallet: 'diamonds', description: '派单支付', delta: -490, status: '成功',
  reference: order.orderNumber, orderHref: '/dispatch?view=mine&order=' + order.id };
const browser = await chromium.launch();
await mkdir(snapshotDir, { recursive: true });
try {
  for (const mobile of [false, true]) {
    const context = await browser.newContext({ viewport: { width: mobile ? 375 : 1100, height: 800 },
      isMobile: mobile, hasTouch: mobile, permissions: ['clipboard-read', 'clipboard-write'] });
    const page = await context.newPage();
    const errors = [];
    const downloads = [];
    let previews = 0;
    page.on('pageerror', error => errors.push(error.message));
    const user = { id: order.userId, username: '验收账号', points: 165, ordinaryCents: 0, vipCents: 0, isDesigner: 0 };
    await context.route('**/api/**', async route => {
      const url = new URL(route.request().url());
      const send = data => route.fulfill({json: {success: true, data}});
      if (['/api/user/profile', '/api/auth/refresh'].includes(url.pathname)) return send(user);
      if (url.pathname === '/api/notifications') return send({items: []});
      if (url.pathname === '/api/dispatch/templates') {
        assert.equal(route.request().method(),'GET');
        assert.equal(url.searchParams.get('order'),order.id);
        if (++previews === 1) return route.fulfill({status:503});
        return route.fulfill({path:'public'+assets[0],headers:{'X-Canvas-Width':'1200','X-Canvas-Height':'2400'}});
      }
      if (url.pathname === '/api/dispatch/orders') {
        const rows = url.searchParams.get('view') === 'hall'
          ? [24, 9, 3].map(hours => ({ ...order, id: 'hall-' + hours, userId: 'other', status: 'pending_assignment', deliveryHours: hours }))
          : [order];
        return send(rows);
      }
      if (url.pathname === '/api/user/ledger') {
        const filter = url.searchParams.get('filter');
        const data = url.searchParams.get('wallet') === 'points' ? points.filter(row =>
          filter === 'all' || (filter === 'income' ? row.delta > 0 : row.delta < 0)) : [diamond];
        return route.fulfill({ json: { data, nextCursor: null } });
      }
      if (url.pathname === '/api/image/download-url') return send(null);
      if (url.pathname === '/api/image/download') {
        const img = new URL(url.searchParams.get('url'));
        assert.ok(assets.includes(img.pathname));
        downloads.push(img.pathname);
        return route.fulfill({path: 'public' + img.pathname, contentType: 'image/webp'});
      }
      return send([]);
    });

    await page.goto(new URL('/profile/transactions', origin).href);
    const copy = page.getByRole('button', { name: '复制订单号 ' + order.orderNumber });
    await expect(copy.locator('svg')).toBeVisible();
    await copy.click();
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()), order.orderNumber);
    await page.getByRole('link', {name: order.orderNumber, exact: true}).click();
    const details = page.getByRole('dialog', {name: order.title});
    await expect(details).toBeVisible({timeout: 15000}).catch(async error => {
      console.error('Order link destination', page.url(), (await page.locator('main').allTextContents()).join(' ').slice(0, 500), errors);
      throw error;
    });
    const summary = details.getByText('需求与订单信息', {exact: true});
    await expect(details.getByRole('region',{name:'材质模板',includeHidden:true})).toHaveCount(0);
    assert.equal(previews,0);
    await summary.click();
    const position = details.getByRole('button',{name:'查看稿图对位',exact:true});
    await expect(position).toBeVisible();
    assert.equal(previews,2);
    await details.getByRole('button',{name:'放大材质模板'}).click();
    const raw=page.getByRole('dialog',{name:'自选分层.psd预览'});
    await expect(raw.getByRole('img')).toHaveCount(1);
    await raw.getByRole('button',{name:'关闭图片预览'}).click();
    await position.click();
    await expect(page.getByRole('dialog',{name:'稿图对位'})).toContainText('1200 × 2400');
    await page.getByRole('button',{name:'关闭稿图对位'}).click();
    await summary.click(); await summary.click();
    await expect(position).toBeVisible(); assert.equal(previews,2);
    const closeButton = details.getByRole('button',{name:'关闭订单详情'});
    const source = details.getByRole('combobox',{name:'左侧对照'});
    assert.ok((await source.boundingBox()).height <= 34);
    const top = (await closeButton.boundingBox()).y;
    await page.setViewportSize({width:mobile ? 375 : 1100,height:480});
    const pinned = (await closeButton.boundingBox()).y;
    await details.getByRole('navigation',{name:'本单操作与记录'}).scrollIntoViewIfNeeded();
    assert.ok(Math.abs((await closeButton.boundingBox()).y - pinned)<1);
    await expect(closeButton).toBeInViewport();
    await page.setViewportSize({width:mobile ? 375 : 1100,height:800});
    await expect.poll(async()=>Math.abs((await closeButton.boundingBox()).y - top)).toBeLessThan(1);
    await source.scrollIntoViewIfNeeded();
    await expect(details.getByRole('button', {name: '复制订单号 ' + order.orderNumber}).locator('svg')).toBeVisible();
    await details.getByRole('button', {name: '切换到需求原图 2'}).click();
    for (const [label, asset] of [['需求原图 2', assets[1]], ['第 1 次修改效果图', assets[3]], ['首版交付', assets[2]]]) {
      if (label === '首版交付') await details.getByRole('combobox').selectOption('0');
      const figure = details.getByRole('figure', {name: label, exact: true});
      const actions = figure.getByRole('group');
      const view = actions.getByRole('button', {name: '查看大图'});
      const panel = figure.locator('div').first();
      if (!mobile) {
        await panel.hover();
        await expect(actions).toHaveCSS('opacity', '1');
        await page.mouse.move(0, 0);
        await view.focus();
      }
      await expect(actions).toHaveCSS('opacity', '1');
      const image = await figure.getByRole('img').boundingBox();
      const box = await actions.boundingBox();
      assert.ok(Math.abs(box.x + box.width / 2 - image.x - image.width / 2) <= 1);
      if (mobile) {
        assert.ok(box.y >= image.y + image.height - 1, 'touch actions must not cover the artwork');
        const frame = await figure.boundingBox();
        assert.ok(box.x >= frame.x && box.x + box.width <= frame.x + frame.width);
        assert.ok(await actions.evaluate(el => el.scrollWidth <= el.clientWidth));
      } else {
        assert.ok(Math.abs(box.y + box.height / 2 - image.y - image.height / 2) <= 1);
      }
      if (label === '首版交付') {
        await expect(page.getByText('下载已开始', {exact: true})).toHaveCount(0);
        await details.screenshot({path: snapshotDir + '/versions-' + (mobile ? 'touch' : 'desktop') + '.png'});
      }
      if (mobile) await view.tap(); else await view.press('Enter');
      const preview = page.getByRole('dialog', {name: label + '预览'});
      await expect(preview.getByRole('img')).toHaveAttribute('src', asset);
      const fit = preview.getByRole('button',{name:'适应窗口'});
      await expect(fit).toHaveText('100%');
      await preview.getByRole('button',{name:'放大',exact:true}).click();
      await expect(fit).toHaveText('150%');
      await fit.click();
      await expect(fit).toHaveText('100%');
      if (mobile) await preview.getByRole('button', {name: '关闭图片预览'}).tap(); else await page.keyboard.press('Escape');
      await expect(details).toBeVisible();
      if (!mobile) await expect(view).toBeFocused();
      if (!mobile) await panel.hover();
      await expect(actions).toHaveCSS('opacity', '1');
      const download = actions.getByRole('button', {name: label.startsWith('需求原图') ? '下载原图' : '下载效果图'});
      const [downloaded] = await Promise.all([page.waitForEvent('download'), mobile ? download.tap() : download.click()]);
      assert.equal(downloads.at(-1), asset);
      assert.deepEqual(await readFile(await downloaded.path()), await readFile('public' + asset));
    }
    await page.goto(new URL('/profile/transactions', origin).href);
    await page.getByRole('button', {name: '积分明细', exact: true}).click();
    await expect(page.getByText('变动后余额 165 积分')).toBeVisible();
    await expect(page.getByText('积分无变动')).toBeVisible();
    const filter = page.getByRole('group', {name: '交易筛选'});
    assert.deepEqual(await filter.getByRole('button').allTextContents(), ['全部', '积分入账', '积分消耗']);
    await page.screenshot({path: snapshotDir + '/points-' + (mobile ? 'touch' : 'desktop') + '.png'});
    await filter.getByRole('button', {name: '积分入账'}).click();
    await expect(page.getByText('已到账', {exact: true})).toBeVisible();
    await expect(page.getByText('任务处理中')).toHaveCount(0);
    await filter.getByRole('button', {name: '积分消耗'}).click();
    await expect(page.getByText('任务处理中')).toBeVisible();
    await expect(page.getByText('已到账', {exact: true})).toHaveCount(0);
    user.isDesigner = 1;
    await page.goto(new URL('/dispatch?view=hall', origin).href);
    const colors = [];
    for (const label of ['标准 24 小时', '加急 9 小时', '特急 3 小时']) {
      const badge = page.getByText(label, {exact: true});
      await expect(badge).toBeVisible();
      colors.push(await badge.evaluate(el => getComputedStyle(el).backgroundColor));
    }
    assert.equal(new Set(colors).size, 3);
    for (const card of await page.locator('article').all()) {
      const copyBox = await card.getByRole('button', {name: /复制订单号/}).boundingBox();
      const statusBox = await card.getByText('待接单', {exact:true}).boundingBox();
      assert.ok(copyBox && statusBox && (copyBox.x + copyBox.width <= statusBox.x || copyBox.y + copyBox.height <= statusBox.y),
        'assignment status covers the order copy action');
      await expect(card.getByRole('button', {name:'我要接单'})).toHaveCount(0);
    }
    await page.screenshot({path: snapshotDir + '/hall-' + (mobile ? 'touch' : 'desktop') + '.png'});
    assert.deepEqual(errors, []);
    await context.close();
  }
  console.log('PASS desktop and touch: clipboard, linked order, centered tools, source selection, versions, keyboard preview, file downloads, points filters, urgency tiers');
} finally {
  await browser.close();
}
