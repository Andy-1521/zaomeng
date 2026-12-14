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

function addDraft(row, source, fileVersion = 1) {
  const old = row.drafts.at(-1);
  if (old?.status === 'review') old.status = 'superseded';
  row.currentDraftVersion = row.version;
  const label = (row.round ? `第 ${row.round} 次修改` : '初稿') + (fileVersion > 1 ? ` · 文件版 ${fileVersion}` : '');
  row.drafts.push({version:row.version, round:row.round, fileVersion, label, source, createdAt:new Date().toISOString(),
    status:'review', effectUrl:row.effectUrl, effectDownload:row.effectDownload, psdUrl:row.psdUrl, comparisonUrl:row.comparisonUrl, checks:row.checks});
}
async function createFixtures(context, page, account = reviewer) {
  const items = [
    { jobId: 'a', orderId: 'order-a', orderNumber: 'K2801', title: '足球小新手机壳', status: 'review', hollow:true },
    { jobId: 'b', orderId: 'order-b', orderNumber: 'K2802', title: '银色彩绘', status: 'intervention', reason: '图层文件读取失败' },
  ].map(row => ({
    artist:{name:'山雀',avatar:'/images/avatar.png'}, drafts: [], currentDraftVersion:null, round:0, version: 1, sourceImageUrl: '/fixture/source.jpg', comparisonUrl: '/fixture/comparison.jpg',
    reviewOwnership:{reviewer:null,claimedAt:null,canWrite:true,canClaim:false,canReassign:true},
    sourceDownloads:[{url:'/assets/phone-case-demo.jpg',name:'原照.jpg'}], effectDownload:{url:'/assets/phone-case-demo.jpg',name:'效果图.jpg'}, material: '透明壳', reviewHistory: [],
    orderStatus:'delivered', deliveryHours:24, customMaterial:null, notes: '保留漫画分格和底部英文字样。', deadline: new Date(Date.now() + 3600000).toISOString(),
    effectUrl: row.status === 'review' ? '/fixture/effect.jpg' : null,
    psdUrl: row.status === 'review' ? '/fixture/design.psd' : null,
    checks: { width: 1200, height: 2400, ppi: 300, layers: ['彩绘','底色'], visualReview: { summary: '边缘清晰' } },
    ...row,
  }));
  addDraft(items[0], 'worker');
  const sent = [];
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await context.addInitScript(user => localStorage.setItem('user', JSON.stringify(user)), account);
  await context.route('**/fixture/*.jpg', route => route.fulfill({ path: photo }));
  await context.route('**/api/**', async route => {
    const request = route.request();
    const { pathname: path, searchParams: params } = new URL(request.url());
    if (path === '/api/admin/dispatch-orders/auto-claim') return route.fulfill({ json:{enabled:false} });
    if (path === '/api/dispatch/orders') {
      const data = items.map(item => ({
        id: item.orderId, title: item.title, orderNumber: item.orderNumber, buyerName: '测试用户',
        userId: 'buyer', designerUserId: 'art-user', designerName: '彩绘制作端', manualRevision:item.manualRevision,
        hasAfterSale:Boolean(item.hasOpenTickets), hasOpenTickets:Boolean(item.hasOpenTickets), material: item.material, deliveryHours: 24,
        createdAt: new Date().toISOString(), status: item.status === 'delivered' ? 'delivered' : 'in_progress',
        sourceImageUrl: item.sourceImageUrl, artworkReview: {
          failureLabel:item.reason === '图层文件读取失败' ? 'PSD 制作中断' : '生图未完成',
          id: item.jobId, awaitingReply:!!item.issue, status: item.workStatus ?? (item.status === 'delivered' ? 'approved' : item.status === 'intervention' ? 'failed' : item.status), stage:item.stage, progressAt:item.progressAt, flatStage:item.checks?.flatStage, round:item.round, isRevision: !!item.reviewHistory.length,
        },
      }));
      return route.fulfill({ json: { success: true, data, hasMore: false, serverTime: new Date().toISOString() } });
    }
    if (path === '/api/dispatch/orders/order-a/after-sale-work') {
      const row = items[0];
      return route.fulfill({json:{success:true,data:{manualTask:{version:row.version,canSubmit:row.manualRevision==='queued',note:'请恢复左侧蓝色边缘',attachments:[{url:'/fixture/annotation.jpg',name:'内部标注.jpg',size:5000}]}}}});
    }
    if (path === '/api/dispatch/orders/order-a/after-sale-work/manual-draft') {
      const data = await new Response(request.postDataBuffer(),{headers:request.headers()}).formData();
      assert.match(data.get('clientId'),/^[0-9a-f-]{36}$/);
      assert.equal(Number(data.get('version')),items[0].version);
      assert.equal(data.get('effect').name,'effect.jpg');
      assert.equal(data.get('psd').name,'design.psd');
      items[0].manualRevision='review';
      sent.push({action:'manualDraft'});
      return route.fulfill({json:{success:true,status:'review'}});
    }
    if (path === '/api/dispatch/orders/order-a/revision') {
      assert.equal(request.method(),'GET');
      return route.fulfill({json:{success:true,data:{canSend:true,canHandle:true,
        messages:[{id:'m',role:'buyer',isOwn:false,sender:{name:'买家'},text:'边框颜色需要调整',attachments:[],createdAt:new Date().toISOString()}],
        timeline:[{kind:'message',id:'m',version:0}]}}});
    }
    if (path === '/api/dispatch/reviews/psd-preview') {
      assert.equal(params.get('jobId'), 'a');
      assert.ok(items[0].drafts.some(draft => draft.version === Number(params.get('version'))));
      if (params.has('layer')) return route.fulfill({ path: photo });
      const layers = ['彩绘', '底色'].map((name, i) => ({ id: i + 1, name, width: 1200, height: 2400, visible: true, canPreview: true, group: '' }));
      return route.fulfill({ json: { width: 1200, height: 2400, layers } });
    }
    if (path === '/api/admin/dispatch-reviews') {
      if (request.method() === 'GET') {
        const rows = items.filter(row => row.jobId === params.get('job'));
        const row = rows[0];
        const revision = row?.status === 'processing' ? `fixture-${row.version}` : undefined;
        if (revision && request.headers()['x-review-revision'] === revision) {
          return route.fulfill({json:{revision, progress:{jobId:row.jobId,worker:row.worker}}});
        }
        return route.fulfill({json:{items:rows,revision}});
      }
      const headers = request.headers();
      if (headers['content-type'].includes('multipart/form-data')) {
        const data = await new Response(request.postDataBuffer(), { headers }).formData();
        const row = items.find(item => item.jobId === data.get('jobId'));
        assert.equal(Number(data.get('version')), row.version);
        const action = data.get('action');
        if (action==='supplement') {
          const note=data.get('note');
          row.reviewHistory.push({kind:'supplement',version:row.version,note,reviewerName:reviewer.username,createdAt:new Date().toISOString(),attachments:[]});
          sent.push({action,note});
        } else if (action === 'revise') {
          const files = data.getAll('files');
          const note = data.get('note');
          sent.push({ action, jobId: row.jobId, version: row.version, note, files: files.map(file => file.name) });
          row.reviewHistory.push({ version: row.version, draftVersion:row.currentDraftVersion, round:row.round, note, createdAt: new Date().toISOString(), reviewerName: reviewer.username,
            attachments: files.map(file => ({ name: file.name, size: file.size, url: file.name.endsWith('.psd') ? '/fixture/design.psd' : '/fixture/annotation.jpg' })) });
          if (row.currentDraftVersion != null) row.drafts.at(-1).status = 'returned';
          row.currentDraftVersion = null; row.round++;
          row.status = 'queued';
        } else {
          assert.equal(action, 'replace');
          for (const name of ['effect','psd']) assert.ok(data.get(name)?.size > 0);
          sent.push({ action });
          Object.assign(row, { status: 'review', effectUrl: '/fixture/effect.jpg', psdUrl: '/fixture/design.psd' });
        }
        row.version++;
        if(action === 'replace') addDraft(row, 'replacement', (row.drafts.filter(d => d.round === row.round).length || 0) + 1);
      } else {
        const body = request.postDataJSON();
        sent.push(body);
        const row = items.find(item => item.jobId === body.jobId);
        if (row.jobId === 'a' && body.action === 'approve' && row.version === 1) {
          row.version++;
          return route.fulfill({ status: 409, json: { message: '版本已更新，请重新审稿' } });
        }
        assert.equal(body.version, row.version);
        if(body.action === 'approve') row.drafts.at(-1).status = 'approved';
        row.status = body.action === 'approve' ? 'delivered' : 'queued';
        row.version++;
      }
      return route.fulfill({ json: { success: true } });
    }
    if (path === '/api/notifications') return route.fulfill({ json: { success: true, data: { userId: reviewer.id, items: [] } } });
    const data = ['/api/user/profile','/api/auth/refresh'].includes(path) ? account : [];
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
    const open = page.getByRole('button', { name: '待审核', exact: true });
    const panel = page.getByRole('dialog', { name: '彩绘审稿' });
    await open.focus();
    await open.click();
    await expect(panel.getByRole('heading', { name: item.title })).toBeVisible();
    await expect(panel.getByText(item.notes)).toBeVisible();
    await expect(panel.getByRole('button', { name: '接单设置' })).toHaveCount(0);
    await expect(panel.getByRole('link', { name: '下载 PSD' })).toHaveAttribute('href', item.psdUrl);
    await expect.poll(() => panel.locator('figure img').evaluateAll(images => images.length === 2 && images.every(image => image.complete && image.naturalWidth > 0))).toBeTruthy();
    assert.ok(await panel.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
    await page.screenshot({ path: output + '/review-' + width + '.png' });
    const labels = [['订单原照','原照.jpg'], ['独立效果图','效果图.jpg']];
    for (const [label,name] of labels) {
      const group = panel.getByRole('group',{name:label+'操作'});
      const preview = group.getByRole('button',{name:'查看大图',exact:true});
      const download = group.getByRole('link',{name:label==='订单原照'?'下载原图':'下载效果图',exact:true});
      await preview.focus();
      await expect(preview).toBeFocused();
      await expect(group).toHaveCSS('opacity','1');
      const box = await group.boundingBox();
      const picture = await panel.getByRole('img',{name:label,exact:true}).boundingBox();
      assert.ok(Math.abs(box.x + box.width / 2 - picture.x - picture.width / 2) < 2);
      assert.ok(Math.abs(box.y + box.height / 2 - picture.y - picture.height / 2) < 2);
      await page.keyboard.press('Enter');
      const viewer = page.getByRole('dialog',{name:label+'预览',exact:true});
      await expect(viewer).toBeVisible();
      const palette = viewer.getByRole('group',{name:'预览底色'});
      if (label==='独立效果图') {
        const image = viewer.getByRole('img');
        await viewer.getByRole('button',{name:'放大',exact:true}).click();
        for (const [name,colour] of [['白底','rgb(255, 255, 255)'],['蓝底','rgb(36, 119, 220)'],['深色底','rgb(24, 24, 36)'],['棋盘格','rgb(23, 28, 36)']]) {
          const swatch = palette.getByRole('button',{name});
          await swatch.click();
          await expect(swatch).toHaveAttribute('aria-pressed','true');
          await expect(image).toHaveCSS('background-color',colour);
          await expect(image).toHaveAttribute('src', item.effectUrl);
          await expect(viewer.getByRole('button',{name:'适应窗口'})).toHaveText('150%');
        }
        assert.ok(await viewer.evaluate(el=>el.scrollWidth<=el.clientWidth+1));
        await viewer.screenshot({path:output+'/background-'+width+'.png'});
      } else await expect(palette).toHaveCount(0);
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

    await panel.getByRole('button', { name: 'PSD 图层', exact:true }).click();
    const layers = panel.getByRole('group', { name: '选择 PSD 图层' });
    const layer = layers.getByRole('button', { name: /底色/ });
    await layer.click();
    await expect(layer).toHaveAttribute('aria-pressed','true');
    await expect(panel.getByRole('img', { name: '底色预览图' })).toHaveAttribute('src', /[?&]layer=2(?:&|$)/);
    await panel.getByRole('button', { name: '关闭审稿' }).click();
    await expect(panel).toHaveCount(0);
    await expect(page).toHaveURL(new URL(orderQuery, origin).href);
    await expect(open).toBeFocused();

    await expect(page.getByRole('button', { name: '接单设置' })).toHaveCount(0);

    await page.goto(new URL('/admin/generations?tab=dispatch-reviews&job=a', origin).href);
    await expect(page).toHaveURL(new URL('/dispatch?view=hall&panel=reviews&job=a', origin).href);
    await panel.getByText('文件核验详情', { exact: true }).click();
    await expect(panel.getByRole("region",{name:"文件核验"}).getByText(/边缘清晰/)).toBeVisible();
    const approve = panel.getByRole('button', { name: '选择交付版本', exact:true });
    await approve.click();
    await panel.getByRole('button',{name:/^确认交付/}).click();
    await expect(panel.getByRole('alert')).toContainText('版本');
    await expect(approve).toBeDisabled();
    await panel.getByRole('button', { name: '重新加载' }).click();
    await expect(panel.getByRole('button', { name: '选择交付版本', exact:true })).toBeEnabled();
    const ticket = panel.getByRole('form', { name: '画师对话' });
    await ticket.getByLabel('修改要求').fill('恢复足球轮廓');
    await expect(ticket.getByLabel('选择附件文件')).toHaveAttribute('accept', /\.psd/);
    await ticket.getByLabel('修改要求').evaluate(async el => {
      const screenshot = await (await fetch('/fixture/source.jpg')).blob();
      const clipboardData = new DataTransfer();
      clipboardData.items.add(new File([screenshot], 'phone-case-demo.jpg', {type:'image/jpeg'}));
      el.dispatchEvent(new ClipboardEvent('paste', {clipboardData, bubbles:true, cancelable:true}));
    });
    await ticket.getByLabel('修改要求').evaluate(el => {
      const dataTransfer = new DataTransfer();
      dataTransfer.items.add(new File(['8BPS fixture'], '原始稿.psd', {type:'application/octet-stream'}));
      el.dispatchEvent(new DragEvent('drop', {dataTransfer, bubbles:true, cancelable:true}));
    });
    await expect(ticket.getByRole('link', {name:'下载 PSD 原始稿.psd'})).toBeVisible();
    await ticket.getByRole('img', { name: 'phone-case-demo.jpg' }).locator('..').click();
    const editor = page.getByRole('dialog', { name: '标注截图' });
    const canvas = editor.locator('canvas');
    await expect.poll(() => canvas.evaluate(el => el.width > 300 && el.height > 150)).toBeTruthy();
    await canvas.click();
    await editor.getByRole('button', { name: '使用标注图' }).click();
    await expect(editor).toHaveCount(0);
    await ticket.getByRole('button', { name: '退回修改' }).click();
    const versions = panel.getByRole('list', {name:'审稿时间线'});
    const history = versions.getByRole('listitem').filter({hasText:'退回修改'});
    const disclosure = panel.locator('summary').filter({hasText:'审核记录'});
    await expect(versions).toBeVisible();
    await expect(history.getByText('恢复足球轮廓')).toBeVisible();
    await expect(history.getByRole('img', { name: /标注.webp/ })).toHaveCount(1);
    await expect(history.getByRole('link', {name:'下载 PSD 原始稿.psd'})).toHaveAttribute('href','/fixture/design.psd');
    assert.deepEqual(sent.at(-1), { action:'revise', jobId:'a', version:2, note:'恢复足球轮廓', files:['phone-case-demo-标注.webp','原始稿.psd'] });
    await page.keyboard.press('Escape');
    await expect(panel).toHaveCount(0);
    await expect(page.getByRole('button',{name:'第 1 次修改 · 等待返修',exact:true})).toBeVisible();
    item.status = 'processing';
    const now = new Date().toISOString();
    item.worker = {stage:'model',progressAt:now,contactAt:now,stale:false,quiet:false};
    await page.reload();
    await page.getByRole('button',{name:'第 1 次修改 · 正在返修',exact:true}).click();
    await expect(panel.getByText('正在等待画稿生成')).toBeVisible();
    await ticket.getByLabel('修改要求').fill('补齐边框');
    await ticket.getByRole('button',{name:'发送补充要求'}).click();
    await expect(versions.getByText('补齐边框')).toBeVisible();
    await expect(ticket.getByLabel('修改要求')).toHaveValue('');
    assert.deepEqual(sent.at(-1),{action:'supplement',note:'补齐边框'});
    await page.route('**/api/admin/dispatch-reviews?job=a', route => route.abort('internetdisconnected'), {times:1});
    await expect(panel.getByRole('alert')).toContainText('暂时无法连接网站', {timeout:10000});
    item.worker.stage = 'reconnecting';
    await expect(panel.getByText('制作端连接中断，正在重连')).toBeVisible({timeout:10000});
    await panel.getByRole('region',{name:'审稿与返修'}).screenshot({path:output + '/reconnecting-' + width + '.png'});
    item.worker.stage = 'capacity_wait';
    item.worker.quiet = true;
    await expect(panel.getByText('制作服务并发已满，正在自动重试')).toBeVisible({timeout:10000});
    await expect(panel.getByText(/最近重试/)).toBeVisible();
    await expect(panel.getByText(/已有两分钟/)).toHaveCount(0);
    await panel.getByRole('region',{name:'审稿与返修'}).screenshot({path:output + '/capacity-' + width + '.png'});
    item.worker.stage = 'codex';
    item.worker.quiet = false;
    await expect(panel.getByText('正在核对原图、制作画稿')).toBeVisible({timeout:10000});
    item.worker.stale = true;
    const lightPoll = page.waitForResponse(r => r.request().headers()['x-review-revision']?.startsWith('fixture-'));
    await expect(panel.getByText('画师联系中断 · 等待重新连接')).toBeVisible({timeout:10000});
    assert.ok((await (await lightPoll).json()).progress.worker.stale);
    await expect(versions.getByText('补齐边框')).toBeVisible();
    delete item.worker;
    Object.assign(item, { status: 'intervention', reason: '返修生成出错' });
    await page.keyboard.press('Escape');
    await page.reload();
    await page.getByRole('button',{name:'第 1 次修改 · 生图未完成',exact:true}).click();
    await expect(panel.getByText('返修中断',{exact:true})).toBeVisible();
    const feedback = panel.getByRole('region',{name:'审稿与返修'});
    await expect(panel.getByText('生图未完成',{exact:true})).toBeVisible();
    await disclosure.click();
    await expect(history.getByText('恢复足球轮廓')).toBeVisible();
    await disclosure.click();
    await expect(panel.locator('[aria-label=画师状态]').getByText(/还不能确定/)).toBeVisible();
    await expect(panel.getByText('上次效果图 · V1')).toBeVisible();
    await expect(panel.getByRole('img',{name:'独立效果图',exact:true})).toHaveAttribute('src','/fixture/effect.jpg');
    Object.assign(item, { status: 'review', version: 5, effectUrl: '/fixture/revised.jpg', psdUrl: '/fixture/revised.psd' });
    addDraft(item,'worker');
    await page.keyboard.press('Escape');
    await page.reload();
    await page.getByRole('button',{name:'待审核',exact:true}).click();
    await expect(approve).toBeEnabled();
    await disclosure.click();
    await expect(versions.getByRole('listitem')).toHaveCount(4);
    const first = versions.getByRole('listitem').filter({has:page.getByText('初稿',{exact:true})});
    await expect(first.getByText('山雀 · 返稿')).toBeVisible();
    await first.getByRole('button',{name:'查看大图'}).click();
    const initialPreview = page.getByRole('dialog',{name:'初稿效果图预览'});
    await expect(initialPreview.getByRole('img')).toHaveAttribute('src','/fixture/effect.jpg');
    await initialPreview.getByRole('button',{name:'放大'}).click();
    await page.keyboard.press('Escape');
    await expect(approve).toBeEnabled();
    await expect(panel.getByRole('img',{name:'独立效果图',exact:true})).toHaveAttribute('src','/fixture/revised.jpg');
    await first.getByRole('button',{name:'PSD 图层',exact:true}).click();
    await first.getByRole('button',{name:/底色/}).click();
    await expect(first.getByRole('img',{name:'底色预览图'})).toHaveAttribute('src', /version=1&layer=2/);
    await expect(history.getByText(new RegExp(reviewer.username))).toBeVisible();
    await expect(history.locator('time')).toHaveAttribute('datetime', /T/);
    await history.getByRole('img',{name:/标注.webp/}).locator('..').click();
    await page.getByRole('button',{name:'关闭截图预览'}).click();
    await page.screenshot({path:output + '/previous-draft-' + width + '.png'});
    await panel.getByRole('button',{name:'联系买家'}).click();
    const customerTicket=page.getByRole('dialog',{name:'售后工单',exact:true});
    await expect(customerTicket.getByText('边框颜色需要调整')).toBeVisible();
    await expect(customerTicket.getByRole('textbox')).toBeEditable();
    await page.keyboard.press('Escape');
    await expect(approve).toBeEnabled();
    await expect(panel.getByRole('img',{name:'独立效果图',exact:true})).toHaveAttribute('src','/fixture/revised.jpg');
    Object.assign(item, { version: 9, effectUrl:'/fixture/replaced.jpg', psdUrl:'/fixture/replaced.psd' });
    addDraft(item,'replacement',2);
    await page.reload();
    await disclosure.click();
    const revised = versions.getByRole('listitem').filter({has:page.getByText('第 1 次修改',{exact:true})});
    await revised.getByRole('button',{name:'查看大图'}).click();
    const revisedPreview = page.getByRole('dialog',{name:'第 1 次修改效果图预览'});
    await expect(revisedPreview.getByRole('img')).toHaveAttribute('src','/fixture/revised.jpg');
    await revisedPreview.getByRole('button',{name:'关闭截图预览'}).click();
    await expect(panel.getByRole('img',{name:'独立效果图',exact:true})).toHaveAttribute('src','/fixture/replaced.jpg');
    await revised.getByRole('button',{name:'PSD 图层',exact:true}).click();
    await revised.getByRole('button',{name:/彩绘/}).click();
    await expect(revised.getByRole('img',{name:'彩绘预览图'})).toHaveAttribute('src',/version=5&layer=1/);
    await approve.click();
    await panel.getByLabel('交付版本').selectOption(String(item.drafts[0].version));
    await expect(panel.getByRole('img',{name:'初稿交付预览'})).toHaveAttribute('src','/fixture/effect.jpg');
    await panel.getByRole('button',{name:`确认交付 · V${item.drafts[0].version}`,exact:true}).click();
    await expect(panel.getByRole('status')).toContainText('稿件已交付');
    assert.equal(sent.at(-1).selectedVersion,item.drafts[0].version);
    await page.keyboard.press('Escape');
    await expect(panel).toHaveCount(0);

    const intervene = page.getByRole('button', { name:'PSD 制作中断', exact:true });
    await intervene.click();
    await expect(panel.locator('[aria-label=画师状态]').getByText('PSD 制作中断')).toBeVisible();
    await expect(panel.getByRole('form', { name: '画师对话' })).toBeVisible();
    const inline = panel.getByRole('region',{name:'审稿与返修'});
    await expect(inline.getByRole('button',{name:'按原要求重试'})).toBeEnabled();
    await expect(inline.getByRole('button',{name:'调整要求并重试'})).toBeDisabled();
    await inline.getByLabel('修改要求').fill('请按 2K 重新输出。');
    await expect(inline.getByRole('button',{name:'调整要求并重试'})).toBeEnabled();
    await inline.getByLabel('修改要求').fill('');
    await panel.getByRole('button', { name:'手工替换文件' }).click();
    await panel.getByLabel('效果图文件').setInputFiles({ name:'effect.jpg', mimeType:'image/jpeg', buffer:await readFile(photo) });
    await panel.getByLabel('PSD 文件').setInputFiles({ name:'source.psd', mimeType:'application/octet-stream', buffer:Buffer.from('8BPS') });
    await panel.getByLabel('PSD 文件').focus();
    const saveVersion = panel.getByRole('button', { name:'保存为新版本' });
    await saveVersion.scrollIntoViewIfNeeded();
    await expect(panel.getByRole('button', {name:'关闭审稿'})).toBeInViewport();
    assert.equal(await panel.evaluate(dialog => dialog.scrollTop),0);
    await saveVersion.click();
    await panel.getByRole('button', { name:'选择交付版本', exact:true }).click();
    await panel.getByRole('button',{name:/^确认交付/}).click();
    await expect(panel.getByRole('status')).toContainText('稿件已交付');
    assert.equal(sent.at(-1).action, 'approve');
    await expect(approve).toHaveCount(0);
    await page.goto(new URL('/dispatch?view=hall&order=order-b',origin).href);
    const detail = page.getByRole('dialog',{name:failed.title});
    await detail.getByRole('button',{name:'审核记录'}).click();
    await expect(page).toHaveURL(/order=order-b&panel=reviews&job=b/);
    await expect(panel.getByRole('heading',{name:failed.title})).toBeVisible();
    await expect(approve).toHaveCount(0);
    await page.keyboard.press('Escape');
    await expect(detail).toBeVisible();
    await detail.getByRole('button',{name:'审核记录'}).click();
    Object.assign(failed, { status: 'intervention', currentDraftVersion:null, reason: '图片加载失败' });
    await page.reload();
    await panel.getByRole('button', { name:'按原要求重试' }).click();
    await expect(panel.getByRole('status')).toContainText('已重新加入制作队列');
    assert.equal(sent.at(-1).action, 'retry');
    Object.assign(failed, {status:'intervention', reason:'本轮尺寸不足'});
    await page.reload();
    await inline.getByLabel('修改要求').fill('保持分层，重新输出 2K。');
    await inline.getByRole('button',{name:'调整要求并重试'}).click();
    await expect(inline.getByText('等待画师接手')).toBeVisible();
    assert.equal(sent.at(-1).action,'revise');
    assert.equal(sent.at(-1).note,'保持分层，重新输出 2K。');
    await page.goto(new URL('/dispatch?view=hall&panel=reviews&job=expired', origin).href);
    await expect(panel.getByText('找不到这张稿件。')).toBeVisible();
    await expect(panel.getByRole('article', { name:'审稿详情' })).toHaveCount(0);
    assert.deepEqual(errors, []);
    await context.close();
  }
  for (const account of [{id:'audit-user',username:'审核员',isReviewer:true},{id:'art-user',username:'原画师',isDesigner:true}]) {
    const context = await browser.newContext({viewport:{width:920,height:800},serviceWorkers:'block'});
    const page = await context.newPage();
    const {items:[item],sent,errors} = await createFixtures(context,page,account);
    if (account.isReviewer) {
      await page.goto(new URL('/dispatch?view=hall&order=order-a',origin).href);
      const details = page.getByRole('dialog',{name:item.title});
      await details.getByRole('button',{name:'审核记录'}).click();
      await expect(page.getByRole('button',{name:'选择交付版本'})).toBeEnabled();
      await page.keyboard.press('Escape');
      await expect(details).toBeVisible();
      await details.getByRole('button',{name:'关闭订单详情'}).click();
      await expect(page.getByRole('button',{name:'接单设置'})).toHaveCount(0);
      await expect(page.getByRole('tab',{name:'我接的单'})).toHaveCount(0);
      item.status = 'delivered'; item.hasOpenTickets = true;
      const progress = page.getByRole('group',{name:'售后进度'});
      item.round = 2;
      item.progressAt = new Date(Date.now()-180000).toISOString();
      for (const width of [390,1080]) {
        await page.setViewportSize({width,height:844});
        item.workStatus = 'processing'; item.stage = 'verify';
        await page.reload();
        await expect(progress).toContainText('第 2 次修改 · 正在核对效果图和图层');
        await expect(progress).toContainText('3 分钟前更新');
        await expect(page.getByRole('button',{name:'处理工单',exact:true})).toBeVisible();
        await expect(page.getByRole('button',{name:'查看制作进度',exact:true})).toBeVisible();
        await page.screenshot({path:`${output}/ticket-progress-${width}.png`});
        assert.ok(await progress.evaluate(el=>el.scrollWidth<=el.clientWidth && document.documentElement.scrollWidth<=innerWidth));
      }
      item.stage = null;
      for(const [state,label,action] of [['queued','等待画师返修','查看制作进度'],['failed','生图未完成','查看中断原因'],['review','修改稿待审核','去审核']]) {
        item.workStatus=state;
        await page.reload();
        await expect(progress).toContainText(label);
        await expect(page.getByRole('button',{name:action,exact:true}).first()).toBeVisible();
      }
      item.workStatus = 'approved';
      await page.reload();
      await expect(progress).toContainText('待跟进工单');
      await expect(progress).not.toContainText('第 2 次修改');
      await page.getByRole('button',{name:'处理工单',exact:true}).click();
      await expect(page.getByRole('log')).toContainText('边框颜色需要调整');
    } else {
      item.status = 'delivered';
      item.manualRevision = 'queued';
      await page.goto(new URL('/dispatch?view=accepted&order=order-a',origin).href);
      const task = page.getByRole('region',{name:'画师制作任务'});
      await expect(task.getByText('请恢复左侧蓝色边缘')).toBeVisible();
      await expect(page.getByRole('button',{name:/订单工单|售后沟通|申请工单/})).toHaveCount(0);
      await task.getByRole('button',{name:'放大查看内部标注.jpg'}).click();
      await expect(page.getByRole('dialog',{name:'内部标注.jpg预览'})).toBeVisible();
      await page.keyboard.press('Escape');
      await task.getByLabel('效果图文件').setInputFiles({name:'effect.jpg',mimeType:'image/jpeg',buffer:await readFile(photo)});
      await task.getByLabel('PSD 文件').setInputFiles({name:'design.psd',mimeType:'application/octet-stream',buffer:Buffer.from('8BPS')});
      await task.getByRole('button',{name:'提交稿件审核'}).click();
      await expect(task.getByText('稿件已提交，等待审核。')).toBeVisible();
      assert.deepEqual(sent,[{action:'manualDraft'}]);
      await expect(page.getByRole('button',{name:'选择交付版本'})).toHaveCount(0);
    }
    assert.deepEqual(errors,[]);
    await context.close();
  }
  console.log('PASS desktop and mobile hall review dialog, deep links, layer selection, annotated ticket, re-review, replacement and retry (mock APIs)');
} finally { await browser.close(); }
