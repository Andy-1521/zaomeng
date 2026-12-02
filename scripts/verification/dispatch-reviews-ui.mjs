// Browser interaction checks only. Dispatch, reviewer, upload and layer API responses are fixtures.
import { chromium, expect } from '@playwright/test';
import assert from 'node:assert/strict';
import { mkdir, readFile } from 'node:fs/promises';

const origin = new URL(process.env.PREVIEW_ORIGIN || 'http://127.0.0.1:5001');
assert.ok(['127.0.0.1', 'localhost'].includes(origin.hostname));
const output = '.cache/dispatch-reviews-ui';
await mkdir(output, { recursive: true });
const photo = 'public/assets/phone-case-demo.jpg';
const reviewer = { id: 'review-admin', username: '测试管理员', isAdmin: true };
const orderQuery = '/dispatch?view=hall&status=in_progress';

async function createFixtures(context, page) {
  const items = [
    { jobId: 'a', orderId: 'order-a', orderNumber: 'K2801', title: '足球小新手机壳', status: 'review' },
    { jobId: 'b', orderId: 'order-b', orderNumber: 'K2802', title: '银色彩绘', status: 'intervention', reason: '图层文件读取失败' },
  ].map(row => ({
    version: 1, sourceImageUrl: '/fixture/source.jpg', comparisonUrl: '/fixture/comparison.jpg',
    sourceDownloads:[{url:'/assets/phone-case-demo.jpg',name:'原照.jpg'}], effectDownload:{url:'/assets/phone-case-demo.jpg',name:'效果图.jpg'}, material: '透明壳', reviewHistory: [],
    notes: '保留漫画分格和底部英文字样。', deadline: new Date(Date.now() + 3600000).toISOString(),
    effectUrl: row.status === 'review' ? '/fixture/effect.jpg' : null,
    psdUrl: row.status === 'review' ? '/fixture/design.psd' : null,
    checks: { width: 1200, height: 2400, ppi: 300, layers: ['彩绘','底色'], visualReview: { summary: '边缘清晰' } },
    ...row,
  }));
  const sent = [];
  const errors = [];
  let settings = { enabled: false, startHour: 0, endHour: 0, capacity: 1, urgent9: false, urgent3: false };
  let failSave = true;
  page.on('pageerror', error => errors.push(error.message));
  await context.addInitScript(user => localStorage.setItem('user', JSON.stringify(user)), reviewer);
  await context.route('**/fixture/*.jpg', route => route.fulfill({ path: photo }));
  await context.route('**/api/**', async route => {
    const request = route.request();
    const { pathname: path, searchParams: params } = new URL(request.url());
    if (path === '/api/dispatch/orders') {
      const data = items.map(item => ({
        id: item.orderId, title: item.title, orderNumber: item.orderNumber, buyerName: '测试用户',
        userId: 'buyer', designerName: '彩绘制作端', material: item.material, deliveryHours: 24,
        createdAt: new Date().toISOString(), status: item.status === 'delivered' ? 'delivered' : 'in_progress',
        sourceImageUrl: item.sourceImageUrl, artworkReview: item.status === 'delivered' ? undefined : {
          id: item.jobId, status: item.status === 'intervention' ? 'failed' : item.status, isRevision: !!item.reviewHistory.length,
        },
      }));
      return route.fulfill({ json: { success: true, data, hasMore: false, serverTime: new Date().toISOString() } });
    }
    if (path === '/api/admin/dispatch-reviews/settings') {
      if (request.method() === 'POST') {
        if (failSave) { failSave = false; return route.fulfill({ status: 503, json: { message: '接单设置暂时无法保存' } }); }
        settings = request.postDataJSON();
      }
      return route.fulfill({ json: { settings } });
    }
    if (path === '/api/dispatch/reviews/psd-preview') {
      assert.equal(params.get('jobId'), 'a');
      assert.equal(params.get('version'), '1');
      if (params.has('layer')) return route.fulfill({ path: photo });
      const layers = ['彩绘', '底色'].map((name, i) => ({ id: i + 1, name, width: 1200, height: 2400, visible: true, canPreview: true, group: '' }));
      return route.fulfill({ json: { width: 1200, height: 2400, layers } });
    }
    if (path === '/api/admin/dispatch-reviews') {
      if (request.method() === 'GET') return route.fulfill({ json: { items: items.filter(row => row.jobId === params.get('job')) } });
      const headers = request.headers();
      if (headers['content-type'].includes('multipart/form-data')) {
        const data = await new Response(request.postDataBuffer(), { headers }).formData();
        const row = items.find(item => item.jobId === data.get('jobId'));
        assert.equal(Number(data.get('version')), row.version);
        const action = data.get('action');
        if (action === 'revise') {
          const files = data.getAll('files');
          const note = data.get('note');
          sent.push({ action, jobId: row.jobId, version: row.version, note, files: files.map(file => file.name) });
          row.reviewHistory.push({ version: row.version, note, createdAt: new Date().toISOString(), reviewerName: reviewer.username,
            attachments: files.map(file => ({ name: file.name, size: file.size, url: '/fixture/annotation.jpg' })) });
          row.status = 'queued';
        } else {
          assert.equal(action, 'replace');
          for (const name of ['effect','psd']) assert.ok(data.get(name)?.size > 0);
          sent.push({ action });
          Object.assign(row, { status: 'review', effectUrl: '/fixture/effect.jpg', psdUrl: '/fixture/design.psd' });
        }
        row.version++;
      } else {
        const body = request.postDataJSON();
        sent.push(body);
        const row = items.find(item => item.jobId === body.jobId);
        if (row.jobId === 'a' && body.action === 'approve' && row.version === 1) {
          row.version++;
          return route.fulfill({ status: 409, json: { message: '版本已更新，请重新审稿' } });
        }
        assert.equal(body.version, row.version);
        row.status = body.action === 'approve' ? 'delivered' : 'queued';
        row.version++;
      }
      return route.fulfill({ json: { success: true } });
    }
    if (path === '/api/notifications') return route.fulfill({ json: { success: true, data: { userId: reviewer.id, items: [] } } });
    const data = ['/api/user/profile','/api/auth/refresh'].includes(path) ? reviewer : [];
    return route.fulfill({ json: { success: true, data } });
  });
  return { items, sent, errors };
}

const browser = await chromium.launch();
try {
  for (const width of [1360, 390]) {
    const context = await browser.newContext({ viewport: { width, height: 900 }, serviceWorkers: 'block' });
    const page = await context.newPage();
    const { items: [item, failed], sent, errors } = await createFixtures(context, page);
    await page.goto(new URL(orderQuery, origin).href);
    const open = page.getByRole('button', { name: '去审稿', exact: true });
    const panel = page.getByRole('dialog', { name: '彩绘审稿' });
    await open.focus();
    await open.click();
    await expect(panel.getByRole('heading', { name: item.title })).toBeVisible();
    await expect(panel.getByText(item.notes)).toBeVisible();
    await expect(panel.getByRole('button', { name: '接单设置' })).toHaveCount(0);
    await expect(panel.getByRole('link', { name: '下载完整 PSD' })).toHaveAttribute('href', item.psdUrl);
    await expect.poll(() => panel.locator('figure img').evaluateAll(images => images.length === 2 && images.every(image => image.complete && image.naturalWidth > 0))).toBeTruthy();
    assert.ok(await panel.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
    await page.screenshot({ path: output + '/review-' + width + '.png' });
    const labels = [['订单原照','原照.jpg'], ['独立效果图','效果图.jpg']];
    for (const [label,name] of labels) {
      const preview = panel.getByRole('button',{name:'查看'+label,exact:true});
      const download = panel.getByRole('link',{name:'下载'+label,exact:true});
      await preview.focus();
      await expect(preview).toBeFocused();
      const group = panel.getByRole('group',{name:label+'操作'});
      await expect(group).toHaveCSS('opacity','1');
      const box = await group.boundingBox();
      const picture = await panel.getByRole('img',{name:label,exact:true}).boundingBox();
      assert.ok(Math.abs(box.x + box.width / 2 - picture.x - picture.width / 2) < 2);
      assert.ok(Math.abs(box.y + box.height / 2 - picture.y - picture.height / 2) < 2);
      await page.keyboard.press('Enter');
      const viewer = page.getByRole('dialog',{name:label+'预览',exact:true});
      await expect(viewer).toBeVisible();
      await viewer.getByRole('button',{name:'关闭截图预览'}).click();
      const [file] = await Promise.all([page.waitForEvent('download'),download.click()]);
      assert.equal(file.suggestedFilename(),name);
      assert.deepEqual(await readFile(await file.path()),await readFile(photo));
    }
    await panel.getByRole('button',{name:'内部对比图',exact:true}).click();
    const comparison = page.getByRole('dialog',{name:'内部对比图预览'});
    const comparisonImage = comparison.getByRole('img',{name:'内部对比图'});
    await expect.poll(() => comparisonImage.evaluate(image => image.complete && image.naturalWidth>0)).toBeTruthy();
    const fitted = await comparisonImage.boundingBox();
    await comparison.getByRole('button',{name:'放大', exact:true}).click();
    await expect.poll(async () => (await comparisonImage.boundingBox()).width).toBeGreaterThan(fitted.width * 1.4);
    await comparison.getByRole('button',{name:'适应窗口'}).click();
    await expect(comparison.getByRole('button',{name:'缩小',exact:true})).toBeDisabled();
    assert.equal(context.pages().length,1);
    await page.keyboard.press('Escape');
    await expect(comparison).toHaveCount(0);
    await expect(panel).toBeVisible();

    await panel.getByRole('button', { name: '查看 PSD 图层' }).click();
    const layers = panel.getByRole('group', { name: '选择 PSD 图层' });
    const layer = layers.getByRole('button', { name: /底色/ });
    await layer.click();
    await expect(layer).toHaveAttribute('aria-pressed','true');
    await expect(panel.getByRole('img', { name: '底色预览图' })).toHaveAttribute('src', /[?&]layer=2(?:&|$)/);
    await panel.getByRole('button', { name: '关闭审稿' }).click();
    await expect(panel).toHaveCount(0);
    await expect(page).toHaveURL(new URL(orderQuery, origin).href);
    await expect(open).toBeFocused();

    const toggle = page.getByRole('button', { name: '接单设置' });
    await toggle.click();
    const form = page.getByRole('form', { name: '接单设置' });
    await expect(form.getByLabel('接 9 小时单')).not.toBeChecked();
    await form.getByLabel('启用自动接单').check();
    await form.getByLabel('接 9 小时单').check();
    await form.getByLabel('开始时间').selectOption('21');
    await form.getByLabel('结束时间').selectOption('8');
    await form.getByLabel('未完成订单上限').selectOption('4');
    await form.getByRole('button', { name: '保存设置' }).click();
    await expect(form.getByRole('alert')).toHaveText('接单设置暂时无法保存');
    await form.getByRole('button', { name: '保存设置' }).click();
    await expect(form.getByRole('status')).toContainText('已保存');
    await page.screenshot({ path: output + '/settings-' + width + '.png' });
    await toggle.click();

    await page.goto(new URL('/admin/generations?tab=dispatch-reviews&job=a', origin).href);
    await expect(page).toHaveURL(new URL('/dispatch?view=hall&panel=reviews&job=a', origin).href);
    await panel.getByText('文件核验详情', { exact: true }).click();
    await expect(panel.getByText(/边缘清晰/)).toBeVisible();
    const approve = panel.getByRole('button', { name: '通过并交付', exact:true });
    await approve.click();
    await expect(panel.getByRole('alert')).toContainText('版本');
    await expect(approve).toBeDisabled();
    await panel.getByRole('button', { name: '重新加载' }).click();
    await expect(panel.getByRole('button', { name: '通过并交付', exact:true })).toBeEnabled();
    await panel.getByRole('button', { name: '退回修改' }).click();
    const ticket = panel.getByRole('form', { name: '退回修改工单' });
    await ticket.getByLabel('修改要求').fill('恢复足球轮廓');
    await ticket.getByLabel('选择截图文件').setInputFiles(photo);
    await ticket.getByRole('img', { name: 'phone-case-demo.jpg' }).locator('..').click();
    const editor = page.getByRole('dialog', { name: '标注截图' });
    const canvas = editor.locator('canvas');
    await expect.poll(() => canvas.evaluate(el => el.width > 300 && el.height > 150)).toBeTruthy();
    await canvas.click();
    await editor.getByRole('button', { name: '使用标注图' }).click();
    await expect(editor).toHaveCount(0);
    await ticket.getByRole('button', { name: '提交工单并重新制作' }).click();
    const history = panel.getByRole('region', { name: '内部退回工单' });
    await expect(history.getByText('恢复足球轮廓')).toBeVisible();
    await expect(history.getByRole('img', { name: /标注.webp/ })).toHaveCount(1);
    assert.deepEqual(sent.at(-1), { action:'revise', jobId:'a', version:2, note:'恢复足球轮廓', files:['phone-case-demo-标注.webp'] });
    await page.keyboard.press('Escape');
    await expect(panel).toHaveCount(0);
    await expect(page.getByRole('button',{name:'等待返修',exact:true})).toBeVisible();
    item.status = 'processing';
    await page.reload();
    await page.getByRole('button',{name:'正在返修',exact:true}).click();
    Object.assign(item, { status: 'intervention', reason: '返修生成出错' });
    await page.keyboard.press('Escape');
    await page.reload();
    await page.getByRole('button',{name:'返修异常',exact:true}).click();
    await expect(panel.getByText('返修异常',{exact:true})).toBeVisible();
    Object.assign(item, { status: 'review', version: 4 });
    await page.keyboard.press('Escape');
    await page.reload();
    await open.click();
    await expect(panel.getByRole('button', { name: '通过并交付', exact:true })).toBeEnabled();
    await expect(history.getByText('退回 V2')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(panel).toHaveCount(0);

    const intervene = page.getByRole('button', { name:'处理制作异常', exact:true });
    await intervene.click();
    await expect(panel.getByText(/图层文件读取失败/)).toBeVisible();
    await panel.getByRole('button', { name:'退回修改' }).click();
    await expect(panel.getByRole('form', { name: '退回修改工单' })).toBeVisible();
    await panel.getByRole('button', { name:'收起工单' }).click();
    await panel.getByRole('button', { name:'手工替换文件' }).click();
    await panel.getByLabel('效果图文件').setInputFiles({ name:'effect.jpg', mimeType:'image/jpeg', buffer:await readFile(photo) });
    await panel.getByLabel('PSD 文件').setInputFiles({ name:'source.psd', mimeType:'application/octet-stream', buffer:Buffer.from('8BPS') });
    await panel.getByRole('button', { name:'保存为新版本' }).click();
    await panel.getByRole('button', { name:'通过并交付', exact:true }).click();
    await expect(panel.getByRole('status')).toContainText('稿件已交付');
    assert.equal(sent.at(-1).action, 'approve');
    Object.assign(failed, { status: 'intervention', reason: '图片加载失败' });
    await page.reload();
    await panel.getByRole('button', { name:'直接重试' }).click();
    await expect(panel.getByRole('status')).toContainText('已重新加入制作队列');
    assert.equal(sent.at(-1).action, 'retry');
    await page.goto(new URL('/dispatch?view=hall&panel=reviews&job=expired', origin).href);
    await expect(panel.getByText('找不到这张稿件。')).toBeVisible();
    await expect(panel.getByRole('article', { name:'审稿详情' })).toHaveCount(0);
    assert.deepEqual(errors, []);
    await context.close();
  }
  console.log('PASS desktop and mobile hall review dialog, settings, deep links, layer selection, annotated ticket, re-review, replacement and retry (mock APIs)');
} finally { await browser.close(); }
