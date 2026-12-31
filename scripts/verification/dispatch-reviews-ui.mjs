// Browser interaction checks only. Dispatch, reviewer, upload and layer API responses are fixtures.
import { chromium, expect } from '@playwright/test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { writePsdBuffer } from 'ag-psd';
import { mkdir, readFile } from 'node:fs/promises';
import sharp from 'sharp';

const origin = new URL(process.env.PREVIEW_ORIGIN || 'http://127.0.0.1:5001');
assert.ok(['127.0.0.1', 'localhost'].includes(origin.hostname));
const output = '.cache/dispatch-reviews-ui';
await mkdir(output, { recursive: true });
const photo = 'public/assets/phone-case-demo.jpg';
const transparentLayer = await sharp(photo).resize(510,1080,{fit:'cover'}).extend({top:60,bottom:60,left:45,right:45,background:'#0000'}).png().toBuffer();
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
    artist:{name:'山雀',avatar:'/images/avatar.png',isVip:true,isDesigner:true}, drafts: [], currentDraftVersion:null, round:0, version: 1, sourceImageUrl: '/fixture/source.jpg', comparisonUrl: '/fixture/comparison.jpg',
    reviewOwnership:{reviewer:null,claimedAt:null,canWrite:true,canClaim:false,canReassign:true},
    sourceDownloads:[{url:'/assets/phone-case-demo.jpg',name:'原照.jpg'}], effectDownload:{url:'/assets/phone-case-demo.jpg',name:'效果图.jpg'}, material: '透明壳', reviewHistory: [],
    orderStatus:'delivered', deliveryHours:24, customMaterial:null, notes: '保留漫画分格和底部英文字样。', deadline: new Date(Date.now() + 3600000).toISOString(),
    effectUrl: row.status === 'review' ? '/fixture/effect.jpg' : null,
    psdUrl: row.status === 'review' ? '/fixture/design.psd' : null,
    templateKind: 'custom',
    checks: { width: 1200, height: 2400, ppi: 300, layers: ['彩绘','底色'], whiteInkVerified:true, visualReview: { summary: '边缘清晰' }, templateSha256:'fixture-private-hash' },
    ...row,
  }));
  addDraft(items[0], 'worker');
  const sent = [];
  const errors = [];
  const orderLookups = [];
  page.on('pageerror', error => errors.push(error.message));
  await context.addInitScript(user => localStorage.setItem('user', JSON.stringify(user)), account);
  await context.route('**/fixture/*.jpg', route => route.fulfill({ path: photo }));
  await context.route('**/api/**', async route => {
    const request = route.request();
    const { pathname: path, searchParams: params } = new URL(request.url());
    if (path === '/api/admin/dispatch-orders/auto-claim') return route.fulfill({ json:{enabled:false} });
    if (path === '/api/dispatch/orders') {
      const target = params.get('order');
      const fromList = item => !item.offPage && (params.get('status') !== 'artwork' || item.status === 'review');
      if (target && params.get('pageSize') === '1') orderLookups.push(target);
      const data = items.filter(item => item.orderId === target || fromList(item)).map(item => ({
        id: item.orderId, title: item.title, orderNumber: item.orderNumber, buyerName: item.buyerName ?? '测试用户',
        userId: 'buyer', designerUserId: 'art-user', designerName: '彩绘制作端', manualRevision:item.manualRevision,
        hasAfterSale:Boolean(item.hasOpenTickets), hasOpenTickets:Boolean(item.hasOpenTickets), material: item.material, deliveryHours: 24,
        createdAt: new Date().toISOString(), status: item.status === 'delivered' ? 'delivered' : 'in_progress',
        sourceImageUrl: item.sourceImageUrl, reviewOwnership:item.listOwnership, artworkReview: {
          waitingForBuyer:!!item.replyUntil,
          failureLabel:item.reason === '图层文件读取失败' ? 'PSD 制作中断' : '生图未完成',
          id: item.jobId, awaitingReply:!!item.issue, status: item.workStatus ?? (item.status === 'delivered' ? 'approved' : item.status === 'intervention' ? 'failed' : item.status), stage:item.stage, progressAt:item.progressAt, flatStage:item.checks?.flatStage, round:item.round, isRevision: !!item.reviewHistory.length,
        },
      }));
      return route.fulfill({ json: { success: true, data, detailOnlyId: items.find(item => item.orderId === target && !fromList(item))?.orderId, hasMore: false, serverTime: new Date().toISOString() } });
    }
    if (path === '/api/dispatch/orders/order-a/after-sale-work') {
      const row = items[0];
      return route.fulfill({json:{success:true,data:{imageOnly:row.imageOnly,manualTask:{version:row.version,canSubmit:row.manualRevision==='queued',
        note:'请恢复左侧蓝色边缘',attachments:[{url:'/fixture/annotation.jpg',name:'内部标注.jpg',size:5000}],...row.artistBrief}}}});
    }
    if (path === '/api/dispatch/orders/order-a/after-sale-work/manual-draft') {
      const data = await new Response(request.postDataBuffer(),{headers:request.headers()}).formData();
      assert.match(data.get('clientId'),/^[0-9a-f-]{36}$/);
      assert.equal(Number(data.get('version')),items[0].version);
      assert.equal(data.get('effect').name,'effect.jpg');
      if (items[0].imageOnly) assert.equal(data.has('psd'),false);
      else assert.equal(data.get('psd').name,'design.psd');
      items[0].manualRevision='review';
      sent.push({action:'manualDraft'});
      return route.fulfill({json:{success:true,status:'review'}});
    }
    if (path.endsWith('/revision') && params.get('review')==='1' && request.headers()['x-review-brief']==='0:') {
      return route.fulfill({ json:{success:true,unchanged:true} });
    }
    if (path === '/api/dispatch/orders/order-a/revision') {
      assert.equal(request.method(),'GET');
      return route.fulfill({json:{success:true,data:{canSend:true,canHandle:true,
        messages:[{id:'m',role:'buyer',isOwn:false,sender:{name:'买家'},text:'边框颜色需要调整',attachments:[],createdAt:new Date().toISOString()}],
        timeline:[{kind:'message',id:'m',version:0}]}}});
    }
    if (path === '/api/dispatch/reviews/psd-preview') {
      assert.equal(params.get('jobId'), 'a');
      const template = params.has('template');
      if (template) {
        assert.equal(params.get('template'),items[0].templateKind);
        assert.equal(Number(params.get('version')),items[0].version);
      } else assert.ok(items[0].drafts.some(draft => draft.version === Number(params.get('version'))));
      if (params.has('layer')) return route.fulfill({ body:transparentLayer, contentType:'image/png' });
      const height = template ? 1800 : 2400;
      const pathNames = params.get('version') === '5' ? ['印花','镜头区','文字'] : ['印花','文字'];
      const groups = pathNames.map((name, i) => ({
        id: -i-1, name, parentId: i ? -i : null, isGroup: true, visible: true, canPreview: false,
      }));
      const names = template ? ['模板定位','模板白墨'] : items[0].singleReview
        ? [...Array.from({length:19}, (_,i)=>`分件${i+1}`),'底色'] : ['彩绘','底色'];
      const leaves = names.map((name, i) => ({
        id: i + 1, name, left: 0, top: 0, width: 1200, height, visible: true, canPreview: true, parentId: -groups.length, isGroup: false,
      }));
      return route.fulfill({ json: { width: 1200, height, layers: [...groups, ...leaves] } });
    }
    if (path === '/api/admin/dispatch-reviews') {
      if (request.method() === 'GET') {
        const rows = items.filter(row => row.jobId === params.get('job'));
        const row = rows[0];
        const revision = ['processing','closed'].includes(row?.status) ? `fixture-${row.version}` : undefined;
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
          const revisionMode = data.get('revisionMode');
          if (revisionMode === 'layers') {
            assert.equal(data.has('artistCheck'),false);
            assert.equal(data.get('selectedVersion'),String(row.currentDraftVersion));
            assert.equal(data.get('buyerMessageId'),row.latestBuyerMessageId ?? null);
          }
          sent.push({ action, jobId: row.jobId, version: row.version, note, files: files.map(file => file.name), ...(revisionMode && {revisionMode}) });
          row.revisionMode=revisionMode;
          row.reviewHistory.push({ revisionMode, version: row.version, draftVersion:row.currentDraftVersion, round:row.round, note, createdAt: new Date().toISOString(), reviewerName: reviewer.username,
            attachments: files.map(file => ({ name: file.name, size: file.size, url: file.name.endsWith('.psd') ? '/fixture/design.psd' : '/fixture/annotation.jpg' })) });
          if (row.currentDraftVersion != null) row.drafts.at(-1).status = 'returned';
          row.currentDraftVersion = null; row.round++;
          row.status = 'queued';
        } else {
          assert.equal(action, 'replace');
          assert.ok(data.get('effect')?.size > 0);
          if (row.imageOnly) assert.equal(data.has('psd'), false);
          else assert.ok(data.get('psd')?.size > 0);
          sent.push({ action });
          Object.assign(row, { status: 'review', effectUrl: '/fixture/effect.jpg', psdUrl: row.imageOnly ? null : '/fixture/design.psd' });
          if (row.singleReview) Object.assign(row,{checks:{psdReplaced:true},effectDownload:{url:row.effectUrl,name:'手改稿.jpg'}});
        }
        row.version++;
        if (action==='revise') return route.fulfill({json:{success:true,status:'queued',version:row.version,deliveryVersion:null}});
        if(action === 'replace') {
          addDraft(row, 'replacement', (row.drafts.filter(d => d.round === row.round).length || 0) + 1);
          return route.fulfill({json:{success:true,status:'review',version:row.version}});
        }
      } else {
        const body = request.postDataJSON();
        sent.push(body);
        const row = items.find(item => item.jobId === body.jobId);
        if (row.jobId === 'a' && body.action === 'approve' && row.version === 1) {
          row.version++;
          return route.fulfill({ status: 409, json: { message: '版本已更新，请重新审稿' } });
        }
        assert.equal(body.version, row.version);
        if(body.action === 'approve') {
          const draft = row.drafts.find(d => d.version === body.selectedVersion);
          assert.ok(draft);
          const decisions = row.decisions ??= [];
          const at = new Date().toISOString();
          decisions.push({version:row.version,selected:draft.version,deliveryVersion:decisions.length,at});
          row.drafts.at(-1).status = 'superseded';
          Object.assign(draft,{status:'approved',decidedAt:at});
          Object.assign(row,{currentDraftVersion:draft.version,activeTicketNo:null,effectUrl:draft.effectUrl,psdUrl:draft.psdUrl});
        }
        row.status = body.action === 'approve' ? 'delivered' : 'queued';
        row.version++;
        if (body.action === 'approve') return route.fulfill({json:{success:true,status:'approved',version:body.version,deliveryVersion:row.decisions.at(-1).deliveryVersion}});
      }
      return route.fulfill({ json: { success: true } });
    }
    if (path === '/api/notifications') return route.fulfill({ json: { success: true, data: { userId: reviewer.id, items: [] } } });
    const data = ['/api/user/profile','/api/auth/refresh'].includes(path) ? account : [];
    return route.fulfill({ json: { success: true, data } });
  });
  return { items, sent, errors, orderLookups };
}

async function checkResult(detail, label, draft) {
  const right = detail.getByRole('region',{name:'原图与成稿对比'}).locator('figure').last();
  await expect(right.locator('figcaption')).toContainText(`${label} · V${draft.version} · `);
  await expect(right.getByRole('img',{name:'独立效果图',exact:true})).toHaveAttribute('src',draft.effectUrl);
  await expect(right.getByRole('link',{name:'下载效果图',exact:true})).toHaveAttribute('href',draft.effectDownload.url);
  const files = detail.getByRole('region',{name:'文件核验'});
  await expect(files.getByRole('link',{name:'下载 PSD',exact:true})).toHaveAttribute('href',draft.psdUrl);
}

async function checkReviewDialog(panel) {
  // Loading a linked order may replace the initial dialog while the list refreshes.
  const [frame,close] = await panel.page().waitForFunction(()=>{
    const button = document.querySelector('dialog[open] [aria-label="关闭审稿"]');
    const dialog = button?.closest('dialog');
    if (dialog?.offsetWidth && button.offsetWidth) return [dialog,button].map(el=>el.getBoundingClientRect().toJSON());
  },undefined,{timeout:5000}).then(handle=>handle.jsonValue());
  const {width,height} = panel.page().viewportSize();
  const inset = width >= 1000 ? 24 : 6;
  assert.ok(frame.x >= inset && frame.y >= inset, '审稿弹窗四周应留出背景');
  assert.ok(frame.height <= height * .9 + 1, '审稿弹窗应为居中工作窗，不应接近全屏');
  assert.ok(Math.abs(frame.x * 2 + frame.width - width) <= 1 && Math.abs(frame.y * 2 + frame.height - height) <= 1, '审稿弹窗应居中');
  const right = frame.x + frame.width - close.x - close.width;
  assert.ok(right > 0 && right < 32 && close.y >= frame.y && close.y + close.height < frame.y + 64, '关闭按钮应固定在右上角');
}

async function checkOrderDisclosure(panel,item,width) {
  const details = panel.getByRole('button',{name:'订单详情',exact:true});
  const info = panel.getByRole('region',{name:'审稿订单信息'});
  const comparison = panel.getByRole('region',{name:'原图与成稿对比'});
  const support = panel.getByRole('region',{name:'审稿与返修'});
  const credit = panel.locator('figcaption [data-vip="true"]').filter({hasText:item.artist.name});
  await expect(panel.locator('[data-hours]')).toHaveCount(1);
  await expect(panel.getByRole('button',{name:'返回看图'})).toHaveCount(0);
  await expect(support.getByText(item.title)).toHaveCount(0);
  await expect(support.getByRole('button',{name:/复制订单号/})).toHaveCount(0);
  await expect(credit).toHaveCount(1);
  await expect(panel.getByRole('button',{name:'PSD 图层',exact:true})).toHaveCount(1);
  await expect(details).toHaveAttribute('aria-expanded','false');
  await expect(info).toBeHidden();
  const top = (await details.boundingBox()).y;
  const comparisonTop = (await comparison.boundingBox()).y;
  await details.click();
  await expect(details).toHaveAttribute('aria-expanded','true');
  await expect(info).toHaveAttribute('id',await details.getAttribute('aria-controls'));
  await expect(info).toBeInViewport({ratio:0.99});
  assert.ok(Math.abs((await details.boundingBox()).y-top)<1 && Math.abs((await comparison.boundingBox()).y-comparisonTop)<1,'订单详情浮层不应推动对比区位移');
  await expect(credit).toHaveCount(0);
  await expect(info.locator('[data-vip]').filter({hasText:'测试用户'})).toHaveText('测试用户');
  const artist = info.locator('[data-vip="true"]').filter({hasText:item.artist.name});
  await expect(artist.getByText(item.artist.name,{exact:true})).toBeVisible();
  await expect(artist.getByRole('img',{name:'画师',exact:true})).toBeVisible();
  await expect(artist).not.toContainText('画师');
  await expect(info).toContainText('镂空');
  await expect(panel.getByRole('button',{name:`复制订单号 ${item.orderNumber}`})).toBeVisible();
  await panel.page().screenshot({path:`${output}/order-info-${width}.png`});
  await details.click();
  await expect(info).toBeHidden();
  await expect(credit).toHaveCount(1);
  assert.ok(Math.abs((await details.boundingBox()).y-top)<1,'收起订单详情应留在原位');
}

const reportButton = scope => scope.getByRole('button',{name:'文件核验详情',exact:true});
const filesFor = detail => detail.getByRole('region',{name:'文件核验',exact:true});

async function checkFileReport(scope,version,{width,legacyReplacement=false}={}) {
  const page = scope.page();
  const button = reportButton(scope);
  const report = page.getByRole('dialog',{name:`文件核验详情 · V${version}`,exact:true});
  await expect(button).toHaveAttribute('aria-haspopup','dialog');
  await button.scrollIntoViewIfNeeded();
  const top = (await button.boundingBox()).y;
  await button.click();
  await expect(report).toBeInViewport({ratio:0.99});
  await expect(report).not.toContainText('fixture-private-hash');
  if (legacyReplacement) {
    await expect(report).toContainText('已替换，图层和制版效果待复核');
    await expect(report).not.toContainText(/Photoshop 复检|白墨通道|图层与分组名称|300 ppi/);
  }
  if (width) {
    for (const text of ['1200 × 2400 px','300 ppi','2 个图层或组','边缘清晰','重开后与制版图一致']) await expect(report.getByText(text)).toBeInViewport();
    const layers = report.getByText('图层与分组名称');
    await layers.click();
    await expect(report.getByText('彩绘 / 底色')).toBeInViewport();
    await page.screenshot({path:`${output}/file-report-${width}.png`});
    await layers.click();
    await expect(report.getByText('彩绘 / 底色')).toBeHidden();
    await report.getByRole('button',{name:'关闭文件核验'}).click();
    await expect(button).toBeFocused();
    await button.click();
    await expect(report).toBeVisible();
  }
  await page.keyboard.press('Escape');
  await expect(report).toHaveCount(0);
  await expect(button).toBeFocused();
  assert.ok(Math.abs((await button.boundingBox()).y-top)<1,'关闭核验报告应留在原位');
}

async function firstDeliveryFeedback(browser,width) {
  const context = await browser.newContext({viewport:{width,height:844},serviceWorkers:'block'});
  try {
    const page = await context.newPage();
    const {items:[item],errors,sent} = await createFixtures(context,page);
    Object.assign(item,{orderStatus:'in_progress',latestBuyerMessageId:'buyer1',version:3});
    addDraft(item,'worker');
    const at = new Date().toISOString();
    const first = {id:'buyer1',role:'buyer',sender:{name:'买家'},createdAt:at,attachments:[],beforeDelivery:true,reviewNote:true,text:'先不要交付，右上角的月亮请去掉'};
    const messages = [first,{...first,id:'staff',role:'admin',reviewNote:false,text:'收到，我核对一下。'}];
    // Keep the outage active across development remounts until the reviewer retries.
    let unavailable = true, held = false;
    await page.route('**/api/dispatch/orders/order-a/revision?review=1',route=>{
      if (unavailable) return route.fulfill({status:503,json:{success:false}});
      if (route.request().headers()['x-review-brief']===`0:${messages.findLast(m=>m.role==='buyer')?.id}`) {
        return route.fulfill({json:{success:true,unchanged:true,intervention:held}});
      }
      return route.fulfill({json:{success:true,data:{intervention:held,
      messages:messages.map(m=>({...m,attachmentCount:m.attachments.length})),
      }}});
    });
    await page.goto(new URL('/dispatch?view=hall&panel=reviews&job=a',origin).href);
    const detail = page.getByRole('article',{name:'审稿详情'});
    const notes = detail.getByRole('region',{name:'本轮买家要求'});
    const choose = detail.getByRole('button',{name:'选择交付版本'});
    await expect(notes).toContainText('未能核对本轮要求');
    await expect(choose).toBeDisabled();
    unavailable = false;
    await notes.getByRole('button',{name:'重试'}).click();
    await expect(notes).toContainText(first.text);
    await expect(notes).toContainText(item.notes);
    await expect(notes).not.toContainText('我核对一下');
    await choose.click();
    const confirm = detail.getByRole('button',{name:'确认交付 · V3'});
    await expect(confirm).toBeEnabled();
    held=true;
    await page.evaluate(()=>document.dispatchEvent(new Event('visibilitychange')));
    await expect(detail.getByRole('alert')).toContainText('订单已暂停');
    await expect(choose).toHaveCount(0);
    await expect(confirm).toHaveCount(0);
    await expect(detail.getByRole('button',{name:'退回修改'})).toHaveCount(0);
    await expect(detail.getByRole('button',{name:'联系买家'})).toBeVisible();
    await page.screenshot({path:`${output}/held-review-${width}.png`});
    held=false;
    await page.evaluate(()=>document.dispatchEvent(new Event('visibilitychange')));
    await expect(choose).toBeEnabled();
    await expect(confirm).toHaveCount(0);
    await choose.click();
    await expect(confirm).toBeEnabled();
    const extra = {...first,id:'buyer2',text:'左下角的字不要动'};
    messages.push(extra);
    await page.route('**/api/notifications?scope=active',route=>route.fulfill({json:{success:true,data:{userId:reviewer.id,items:[{
      id:'new',key:'new',kind:'dispatch',alertType:'chat',chat:{orderId:item.orderId,messageId:extra.id},read:false,
      title:'订单消息',description:extra.text,createdAt:at,href:'/dispatch',orderId:item.orderId,
    }]}}}));
    await page.evaluate(()=>window.dispatchEvent(new Event('dispatchOrdersChanged')));
    await expect(notes).toContainText(extra.text);
    await expect(confirm).toHaveCount(0);
    await expect(detail.getByRole('alert')).toContainText('买家已补充要求');
    await expect(detail.locator('header')).toBeInViewport({ratio:0.98});
    await page.screenshot({path:`${output}/first-feedback-${width}.png`});
    await choose.click();
    await confirm.click();
    await expect.poll(()=>sent.length).toBe(1);
    assert.deepEqual(sent[0],{action:'approve',version:3,jobId:'a',selectedVersion:3,buyerMessageId:extra.id});
    assert.deepEqual(errors,[]);
  } finally {await context.close();}
}

async function reviewFeedback(browser, width) {
  const context = await browser.newContext({viewport:{width,height:844},serviceWorkers:'block'});
  const page = await context.newPage();
  const {items:[item], errors, sent} = await createFixtures(context,page);
  const at = new Date().toISOString();
  const entry = {reviewerName:'接待',attachments:[],createdAt:at};
  Object.assign(item,{orderStatus:'completed',mode:'manual',activeTicketNo:2,latestBuyerMessageId:'9',
    starts:[{version:7,at,plate:false,by:{name:'返修画师'}}],
    failureHistory:[{version:2,round:0,action:'retry',failedAt:at,handledAt:at,reason:'制作端失联'},
      {version:4,round:1,action:'close',failedAt:at,handledAt:at,reason:'Photoshop 暂存盘已满'}],
    workHistory:[{...entry,version:3,ticketNo:1,deliveryVersion:0,note:'第一次工单说明'},
      {...entry,version:5,ticketNo:2,deliveryVersion:1,note:'内部修稿说明'}],
    reviewHistory:[{...entry,kind:'reassign',version:3,draftVersion:3,note:'改派给新画师'},
      {...entry,kind:'revise',version:5,draftVersion:5,note:'笔画被改细了'}],
    decisions:[{version:1,selected:1,deliveryVersion:0,at},{version:3,selected:3,deliveryVersion:1,at}]});
  for (const [version,round] of [[3,1],[5,2],[9,3],[10,3]]) {
    const effectUrl = `/fixture/draft-${version}.jpg`;
    Object.assign(item,{version,round,effectUrl,effectDownload:{url:effectUrl,name:`V${version}.jpg`},psdUrl:`/fixture/draft-${version}.psd`});
    addDraft(item,'replacement');
  }
  const [,,returned,,current] = item.drafts;
  current.createdAt = at;
  returned.checks={...returned.checks,psdReplaced:true};
  item.drafts[0].status = item.drafts[1].status = 'approved';
  item.drafts[0].obsolete = item.drafts[1].obsolete = true;
  returned.status = 'returned';
  item.drafts[3].checks = {supersededBeforeReview:true};
  const task = {ticketNo:2,jobId:item.jobId,jobVersion:10,status:'review',mode:'manual'};
  const messages = [
    {text:'交付前要求',beforeDelivery:true}, {text:'上次要求',ticketNo:1,ticketState:'resolved'}, {text:'上次补充'},
    {text:'中间彩色牌改成米白底',ticketNo:2,ticketState:'working'}, {text:'底部不要改'},
    {text:'客服回复',role:'admin'}, {text:'引用旧单',quotedTicket:1},
    {text:'另开问题',ticketNo:3,ticketState:'open'}, {text:'另一问题补充'},
    {text:'保留笔画',createdAt:new Date(Date.parse(at)+1000).toISOString(),quotedTicket:2,attachments:[{name:'位置.jpg',url:'/fixture/annotation.jpg',size:5000}]},
  ].map((message,index)=>({role:'buyer',sender:{name:'买家'},createdAt:at,id:String(index),attachments:[],...message}));
  await page.route('**/api/dispatch/orders/order-a/revision?review=1', route=>route.fulfill({json:{success:true,data:{
    workingTask:task,messages:messages.map(m=>({...m,attachmentCount:m.attachments.length})),
  }}}));
  await page.route('**/api/dispatch/orders/order-a/revision', route=>route.fulfill({json:{success:true,data:{
    workingTask:task,messages,timeline:messages.map(({id})=>({kind:'message',id,version:1})),canSend:true,canHandle:true,
  }}}));
  await page.goto(new URL('/dispatch?view=hall&panel=reviews&job=a',origin).href);
  const notes = page.getByRole('region',{name:'本轮买家要求'});
  const detail = page.getByRole('article',{name:'审稿详情'});
  const choose = detail.getByRole('button',{name:'选择交付版本'});
  const pair = detail.getByRole('region',{name:'原图与成稿对比'});
  const left = pair.locator('figure').first();
  await checkResult(detail,'最新待审',current);
  await expect(left.locator('img')).toHaveAttribute('src',returned.effectUrl);
  await expect(left.locator('figcaption')).toContainText('已退回 · V5');
  await expect(detail.getByText('第 2 次提审',{exact:true})).toBeVisible();
  await expect(detail.locator('header')).not.toContainText('截止');
  await expect(notes.getByRole('listitem')).toHaveText(['中间彩色牌改成米白底','补充底部不要改','补充保留笔画查看附件 · 1']);
  await notes.getByRole('button',{name:'V10 提审后新增 1 条补充'}).click();
  await expect(page.locator('[data-message-id="9"]')).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(notes.getByText(item.notes)).not.toBeVisible();
  await page.screenshot({path:`${output}/buyer-feedback-${width}.png`});
  await notes.getByText('原始订单备注').click();
  await expect(notes.getByText(item.notes)).toBeVisible();
  await notes.getByRole('button',{name:'查看附件 · 1'}).click();
  await expect(page.getByRole('button',{name:'查看图片 位置.jpg'})).toBeVisible();
  await page.keyboard.press('Escape');
  const toggle = detail.locator('summary').filter({hasText:'审核记录'});
  await expect(toggle).toContainText('全单 · 2 次中断 · 4 次提审 · 2 次交付');
  await toggle.click();
  const filter = detail.getByRole('combobox',{name:'筛选审核记录'});
  const history = detail.getByRole('list',{name:'审稿时间线'});
  await filter.selectOption('3');
  await expect(history.getByRole('listitem')).toHaveCount(5);
  await expect(history.getByRole('listitem').first()).toContainText('第一次工单说明');
  await expect(history.getByRole('listitem').nth(1)).toContainText('已交付');
  await expect(history).not.toContainText('改派给新画师');
  await expect(history).not.toContainText('返修画师');
  await expect(history).toContainText('第 1 次返稿 · 已交付 V3');
  await expect(history).not.toContainText('第 1 次中断');
  await expect(history).toContainText('第 2 次中断');
  await expect(history.getByRole('listitem').last()).toContainText('客服已回复并解决工单');
  await expect(history.getByRole('listitem').last()).toBeInViewport({ratio:0.85});
  await filter.selectOption('5');
  await expect(history).not.toContainText('客服已回复并解决工单');
  await expect(history).not.toContainText('第一次工单说明');
  await expect(history.getByRole('listitem').first()).toContainText('工单 #2 · 转交画师');
  await expect(history.getByRole('listitem').first()).toContainText('改派给新画师');
  await expect(history).toContainText('退回修改 · V5');
  await expect(history).toContainText('笔画被改细了');
  await expect(history).toContainText('工单 #2 · 接手修稿');
  await expect(history).toContainText('返修画师');
  await expect(history).toContainText('未送审 · V9');
  await expect(history).toContainText('工单 #2 · 第 2 次提审 · V10');
  await expect(history.getByRole('listitem').last()).toBeInViewport({ratio:0.85});
  assert.ok(await history.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
  await page.screenshot({path:`${output}/ticket-history-${width}.png`});
  await toggle.click();
  task.jobVersion++;
  await page.reload();
  await expect(notes).toContainText('未能核对本轮要求');
  await expect(notes.getByRole('listitem')).toHaveCount(0);
  await expect(choose).toBeDisabled();
  assert.deepEqual([sent,errors],[[],[]]);
  task.jobVersion--;
  await notes.getByRole('button',{name:'重试'}).click();
  await choose.click();
  const versions = detail.getByRole('combobox',{name:'交付版本'});
  await expect(versions.locator('option')).toHaveCount(2);
  await expect(versions.locator('option')).toHaveText([/V10/,/V5/]);
  await pair.getByLabel('对照来源').selectOption({label:'订单原照'});
  await expect(left.locator('img')).toHaveAttribute('src',item.sourceImageUrl);
  await versions.selectOption('5');
  await checkResult(detail,'已选旧稿',returned);
  await expect(filesFor(detail).getByText('第 1 次提审',{exact:true})).toBeVisible();
  await expect(left.locator('img')).toHaveAttribute('src',item.sourceImageUrl);
  await expect(detail.getByRole('region',{name:'选择交付稿件'})).toContainText('最新待审为 V10');
  await expect(detail.getByRole('button',{name:'确认交付 · V5'})).toBeEnabled();
  await pair.scrollIntoViewIfNeeded();
  await page.screenshot({path:`${output}/selected-old-${width}.png`});
  await pair.getByRole('group',{name:'独立效果图操作'}).getByRole('button',{name:'查看大图'}).click();
  const oldPreview = page.getByRole('dialog',{name:/已选旧稿 · V5 .*预览/});
  await expect(oldPreview.getByRole('img')).toHaveAttribute('src',returned.effectUrl);
  await page.keyboard.press('Escape');
  await checkFileReport(filesFor(detail),5,{legacyReplacement:true});
  await detail.getByRole('region',{name:'文件核验'}).getByRole('button',{name:'PSD 图层',exact:true}).click();
  const oldLayers = page.getByRole('dialog',{name:'PSD 图层',exact:true});
  await expect(oldLayers.getByRole('button',{name:'V5 图层'})).toHaveAttribute('aria-pressed','true');
  await expect(oldLayers.getByRole('button',{name:'V10 图层'})).toHaveAttribute('aria-pressed','false');
  await expect(oldLayers.locator('figure').last().locator('img')).toHaveAttribute('src',/version=5&layer=0/);
  await oldLayers.getByRole('button',{name:'关闭图层'}).click();
  messages.push({...messages[9],id:'ask',text:'修改稿画好了吗？',attachments:[]});
  await page.evaluate(()=>document.dispatchEvent(new Event('visibilitychange')));
  const chatLink=notes.getByRole('button',{name:'其他沟通 · 1 条'});
  await expect(chatLink).toBeVisible();
  await expect(notes.getByRole('listitem')).toHaveCount(3);
  await expect(notes).toContainText('V10 提审后新增 1 条补充');
  await expect(versions).toHaveCount(0);
  await expect(detail.getByRole('alert')).toContainText('买家有新消息');
  await page.screenshot({path:`${output}/ticket-consultation-${width}.png`});
  await chatLink.click();
  await expect(page.locator('[data-message-id="ask"]')).toBeFocused();
  await page.keyboard.press('Escape');
  await choose.click();
  await versions.selectOption('5');
  await checkResult(detail,'已选旧稿',returned);
  const extra = {...messages[9],id:'10',text:'黑色笔画不要变细',attachments:[]};
  messages.push(extra);
  // The reviewer may be watching an order owned by another reviewer: no inbox event.
  await expect(notes).toContainText(extra.text,{timeout:8500});
  await expect(versions).toHaveCount(0);
  await checkResult(detail,'最新待审',current);
  await expect(detail.getByRole('alert')).toContainText('买家已补充要求');
  await expect(detail.locator('header')).toBeInViewport({ratio:0.98});
  await choose.click();
  await detail.getByRole('button',{name:'确认交付 · V10'}).click();
  await expect.poll(()=>sent.length).toBe(1);
  assert.deepEqual(sent[0],{action:'approve',version:10,jobId:'a',selectedVersion:10,buyerMessageId:'10'});
  await checkResult(detail,'已交付',current);
  await expect.poll(()=>pair.locator('figure').last().locator('div').first().evaluate(el=>el.clientHeight/innerHeight)).toBeGreaterThan(.35);
  item.workHistory.push({...entry,version:item.version,ticketNo:3,deliveryVersion:2,note:'第三次工单说明'});
  for (const [status,label] of [['queued','待画师接手'],['processing','画师已接手 · 修稿中']]) {
    Object.assign(item,{status,activeTicketNo:null,worker:null,queue:null,currentDraftVersion:null,effectUrl:null,psdUrl:null});
    await page.reload();
    const progress = detail.locator('[aria-label="画师状态"]');
    await expect(progress).toContainText(label);
    await expect(progress).not.toContainText('联系中断');
    await checkResult(detail,'上次交付',current);
    await expect(detail.locator('header')).toContainText('尚未提交新稿');
    await expect(choose).toHaveCount(0);
    await page.screenshot({path:`${output}/previous-delivery-${status}-${width}.png`});
  }
  Object.assign(item,{status:'review',activeTicketNo:3,effectUrl:current.effectUrl,currentDraftVersion:null});
  await page.reload();
  const invalidDraft = page.getByRole('region',{name:'彩绘审稿',exact:true}).getByRole('alert');
  await expect(invalidDraft).toContainText('未能核对本轮待审稿');
  await expect(page.getByText(/最新待审/)).toHaveCount(0);
  await expect(choose).toHaveCount(0);
  Object.assign(item,{effectUrl:'/fixture/next.jpg',psdUrl:'/fixture/next.psd',
    effectDownload:{url:'/fixture/next.jpg',name:'next.jpg'},latestBuyerMessageId:'8'});
  Object.assign(task,{ticketNo:3,jobVersion:item.version});
  messages[7].ticketState='working';
  messages[3].ticketState='resolved';
  addDraft(item,'artist');
  await invalidDraft.getByRole('button',{name:'重新加载',exact:true}).click();
  await checkResult(detail,'最新待审',item.drafts.at(-1));
  await expect(left.locator('figcaption')).toContainText('上次交付 · V10');
  await expect(left.locator('img')).toHaveAttribute('src',current.effectUrl);
  await expect(choose).toBeEnabled();
  // A PSD-only change can hide a buyer update between flat review and final upload.
  const final=item.drafts.at(-1);
  const flat={...final,version:final.version,createdAt:at,flatApprovedAt:at,psdUrl:null,status:'approved',checks:{flatStage:'preview'}};
  item.drafts.splice(-1,0,flat);
  const nextVersion=++item.version;
  item.currentDraftVersion=task.jobVersion=nextVersion;
  final.version=nextVersion;
  final.createdAt=new Date(Date.parse(at)+3000).toISOString();
  final.psdUrl=item.psdUrl=current.psdUrl;
  final.checks=item.checks={flatStage:'approved',flatVersion:flat.version,hollow:true,photoshopReopened:true,templateApplied:true};
  messages[8].createdAt=new Date(Date.parse(at)+2000).toISOString();
  messages[8].text='整单不要镂空';
  await page.reload();
  const warning=detail.getByRole('note',{name:'返稿复核'});
  await expect(notes).toContainText(`V${flat.version} 提审后新增 1 条补充`);
  await expect(warning).toContainText(`V${nextVersion} 需核对`);
  await expect(warning).toContainText('PSD 沿用已交付稿 V10');
  await expect(warning).toContainText('买家要求实底，稿件标注镂空');
  await expect(warning).not.toContainText('无法对应');
  await expect(choose).toBeEnabled();
  assert.ok(await warning.evaluate(el=>el.scrollWidth<=el.clientWidth+1));
  await page.screenshot({path:`${output}/ticket-preflight-${width}.png`});
  await choose.click();
  await expect(detail.getByRole('region',{name:'选择交付稿件'}).getByRole('note',{name:'返稿复核'})).toBeVisible();
  await expect(warning).toHaveCount(1);
  assert.equal(sent.length,1);
  final.checks=item.checks={hollow:false};
  final.psdUrl=item.psdUrl='/fixture/next.psd';
  // The original manual delivery predates the review job. It is not a new submission.
  const manual = {version:0,at,url:'/fixture/manual.jpg'};
  const fresh = item.drafts.at(-1);
  Object.assign(item,{decisions:[],priorDeliveries:[manual],drafts:[fresh],reviewHistory:[],
    workHistory:[{...item.workHistory.at(-1),deliveryVersion:0}]});
  await page.reload();
  await checkResult(detail,'最新待审',fresh);
  await expect(warning).toHaveCount(0);
  await expect(left.locator('figcaption')).toContainText('上次交付');
  await expect(left.locator('img')).toHaveAttribute('src',manual.url);
  await expect(toggle).toContainText('1 次提审 · 1 次交付');
  await toggle.click();
  await filter.selectOption('published');
  await expect(history.getByRole('listitem')).toHaveCount(1);
  await expect(history).toContainText('首次交付');
  await toggle.click();
  await choose.click();
  await expect(versions.locator('option')).toHaveText([new RegExp(`V${fresh.version} `)]);
  Object.assign(item,{status:'queued',drafts:[],activeTicketNo:null,currentDraftVersion:null,effectUrl:null,psdUrl:null,comparisonUrl:null});
  await page.reload();
  await expect(pair.locator('figure').last().locator('figcaption')).toContainText('上次交付');
  await expect(pair.locator('figure').last().locator('img')).toHaveAttribute('src',manual.url);
  await expect(detail.locator('header')).toContainText('尚未提交新稿');
  await expect(toggle).toContainText('全单 · 2 次中断 · 0 次提审 · 1 次交付');
  await expect(choose).toHaveCount(0);
  // A buyer can change the brief while the reviewer is still looking at the queue.
  const repair = item.workHistory.at(-1);
  messages[7].ticketState='open';
  Object.assign(repair,{kind:'automatic',withdrawn:true});
  Object.assign(item,{mode:'automation',status:'closed',version:item.version+2,reviewHistory:[
    {...entry,version:repair.version,kind:'supplement',note:'不要加粗右下角的细线'},
    {...entry,version:repair.version+1,kind:'buyer',note:'买家补充了要求，已撤回未接手的自动派修。'},
  ]});
  const status = detail.locator('[aria-label="画师状态"]');
  await expect(status).toContainText('自动派修已撤回',{timeout:10000});
  await expect(notes).toContainText('整单不要镂空');
  await expect(notes).not.toContainText('保留笔画');
  await expect(detail).not.toContainText('工单已解决');
  const previous = pair.locator('figure').last();
  await expect(previous.locator('figcaption')).toContainText('上次交付');
  await expect(previous.locator('figcaption')).not.toContainText(item.artist.name);
  await expect(previous.getByRole('img',{name:'独立效果图'})).toHaveAttribute('src',manual.url);
  await page.reload();
  await expect(status).toContainText('自动派修已撤回');
  await toggle.click();
  await filter.selectOption({label:'售后工单 #3 · 已撤回'});
  await expect(history).toContainText('售后工单 #3 · 自动派修');
  await expect(history).toContainText('不要加粗右下角的细线');
  await expect(history).toContainText('已撤回未接手的自动派修');
  await page.screenshot({path:`${output}/withdrawn-${width}.png`});
  await expect(choose).toHaveCount(0);
  await toggle.click();
  item.status='queued';
  item.workHistory.push({...entry,ticketNo:3,version:++item.version,deliveryVersion:0,note:'核对新要求后重派'});
  messages[7].ticketState='working';
  item.activeTicketNo=3;
  task.jobVersion=item.version;
  // Another device will not emit an event in this window.
  if (width === 390) await page.evaluate(()=>window.dispatchEvent(new Event('dispatchOrdersChanged')));
  await expect(status).toContainText('等待画师接手',{timeout:width === 390 ? 4000 : 20000});
  await expect(status).not.toContainText('已撤回');
  await expect(choose).toHaveCount(0);
  assert.equal(sent.length,1);
  assert.deepEqual(errors,[]);
  await context.close();
}

async function checkReviewQueue(browser,width) {
  const context = await browser.newContext({viewport:{width,height:844},serviceWorkers:'block'});
  try {
    const page = await context.newPage();
    const {items,sent,errors} = await createFixtures(context,page);
    const sample=items[0];
    const makeRow = (id,title) => {
      const item = {...sample,jobId:id,orderId:`order-${id}`,orderNumber:`K28${id}`,title,orderStatus:'in_progress',
        version:3,drafts:[],reviewHistory:[],listOwnership:{...sample.reviewOwnership,canReassign:false}};
      addDraft(item,'worker');
      return item;
    };
    const start = makeRow('a','本轮首稿');
    const taken = makeRow('b','审稿中被接管');
    const waiting = {...makeRow('c','等买家'),replyUntil:new Date(Date.now()+60000).toISOString()};
    const last = makeRow('d','本页末稿');
    items.splice(0,items.length,start,taken,waiting,last);
    const queue = '/dispatch?view=hall&status=artwork';
    const panel = page.getByRole('dialog',{name:'彩绘审稿'});
    const choose = panel.getByRole('button',{name:'选择交付版本',exact:true});
    const confirm = panel.getByRole('button',{name:'确认交付 · V3',exact:true});
    const open = () => page.getByRole('article').filter({hasText:start.title}).getByRole('button',{name:/^审核(交付|修改)稿$/}).click();
    await page.goto(new URL(queue,origin).href);
    await open();
    await choose.click();
    // Ownership changes after the dialog opened. The refreshed list must win.
    taken.listOwnership.canWrite=false;
    await expect(confirm).toBeEnabled();
    await confirm.dblclick();
    await expect(panel.getByRole('heading',{name:last.title,exact:true})).toBeVisible();
    await expect(panel.getByRole('status').filter({hasText:'上一单已交付'})).toContainText('K28a');
    await expect(choose).toBeEnabled();
    await expect(confirm).toHaveCount(0);
    assert.equal(sent.length,1);
    assert.equal(new URL(page.url()).searchParams.get('job'),'d');
    await page.screenshot({path:`${output}/queue-advance-${width}.png`});
    await choose.click();
    await confirm.click();
    await expect(panel.getByText('稿件已交付，等待买家确认。')).toBeVisible();
    await expect(panel.getByText(/上一单已交付/)).toHaveCount(0);
    assert.deepEqual(sent.map(row=>row.jobId),['a','d']);
    assert.equal(new URL(page.url()).searchParams.get('job'),'d');
    await panel.getByRole('button',{name:'关闭审稿'}).click();
    await expect(panel).toHaveCount(0);
    assert.equal(new URL(page.url()).search, '?view=hall&status=artwork');
    items.splice(0,items.length,makeRow('a',start.title),taken,waiting,makeRow('d',last.title));
    await page.goto(new URL(queue,origin).href);
    await open();
    await panel.getByRole('button',{name:'退回修改',exact:true}).click();
    const composer = panel.getByRole('form',{name:'画师对话'});
    await composer.locator('textarea').first().fill('请调整图案位置');
    await composer.getByRole('button',{name:'退回修改',exact:true}).click();
    await expect(panel.getByRole('status').filter({hasText:'上一单已退回修改'})).toContainText('K28a');
    await expect(panel.getByRole('heading',{name:last.title,exact:true})).toBeVisible();
    assert.equal(sent.at(-1).action,'revise');
    await page.screenshot({path:`${output}/queue-revise-${width}.png`});
    for (const entry of ['link','detail','ticket','conflict','replace','unavailable']) {
      items.splice(0,items.length,makeRow('a',start.title),makeRow('b',last.title));
      if (entry==='conflict') {
        items[0].version=1; items[0].drafts=[]; addDraft(items[0],'worker');
      }
      if (entry==='unavailable') items[1].listOwnership.canWrite=false;
      const suffix = entry==='ticket' ? '&order=order-a&chat=1&panel=reviews&job=a' : entry==='link' ? '&panel=reviews&job=a' : '';
      await page.goto(new URL(queue+suffix,origin).href);
      if (entry==='detail') {
        await page.getByRole('button',{name:start.title,exact:true}).click();
        await page.getByRole('dialog',{name:start.title}).getByRole('button',{name:'审核记录'}).click();
      } else if (!suffix) await open();
      if (entry==='replace') {
        await panel.getByRole('button',{name:'手工替换文件'}).click();
        await panel.getByLabel('效果图文件').setInputFiles({name:'effect.jpg',mimeType:'image/jpeg',buffer:await readFile(photo)});
        await panel.getByLabel('PSD 文件').setInputFiles({name:'source.psd',mimeType:'application/octet-stream',buffer:Buffer.from('8BPS')});
        await panel.getByRole('button',{name:'保存为新版本'}).click();
        await expect(panel.getByText('已保存 V4。请核对新稿，再选择交付版本。')).toBeVisible();
        assert.equal(sent.at(-1).action,'replace');
      } else {
        await choose.click();
        await panel.getByRole('button',{name:/^确认交付 · V/}).click();
        await expect(panel.getByText(entry==='conflict'?'版本已更新，请重新审稿':'稿件已交付，等待买家确认。',{exact:entry!=='conflict'})).toBeVisible();
      }
      assert.equal(new URL(page.url()).searchParams.get('job'),'a');
      await expect(panel.getByText(/上一单已交付/)).toHaveCount(0);
      if (entry==='ticket') {
        await panel.getByRole('button',{name:'关闭审稿'}).click();
        await expect(page.getByRole('dialog').getByText('边框颜色需要调整')).toBeVisible();
      }
    }
    assert.deepEqual(errors,[]);
  } finally { await context.close(); }
}

async function checkReplacement(browser,width) {
  const context=await browser.newContext({viewport:{width,height:850},serviceWorkers:'block'});
  try {
    const page=await context.newPage();
    const {items:[item],errors,sent}=await createFixtures(context,page);
    const panel=page.getByRole('dialog',{name:'彩绘审稿'});
    const open=panel.getByRole('button',{name:'手工替换文件'});
    const save=panel.getByRole('button',{name:'保存为新版本'});
    const file=panel.getByLabel('PSD 文件',{exact:true});
    const source={name:'old.psd',mimeType:'application/octet-stream',buffer:Buffer.from('8BPS')};
    await page.goto(new URL('/dispatch?view=hall&panel=reviews&job=a',origin).href);
    await open.click();
    await file.setInputFiles(source);
    await expect(save).toBeEnabled();
    await panel.getByRole('button',{name:'取消替换'}).click();
    await open.click();
    await expect(save).toBeDisabled();
    await expect(panel).not.toContainText(source.name);
    await panel.getByLabel('效果图文件').setInputFiles({name:'effect.jpg',mimeType:'image/jpeg',buffer:await readFile(photo)});
    await file.setInputFiles(source);
    await file.setInputFiles({...source,name:'empty.psd',buffer:Buffer.alloc(0)});
    await expect(panel).not.toContainText(source.name);
    await expect(save).toBeDisabled();
    await panel.getByRole('button',{name:'移除 PSD'}).click();
    await expect(save).toBeEnabled();
    await panel.getByRole('button',{name:'移除效果图'}).click();
    await expect(save).toBeDisabled();
    await file.setInputFiles(source);
    let posts=0;
    await page.route('**/api/admin/dispatch-reviews',async route=>{
      assert.equal(route.request().method(),'POST');
      assert.match(route.request().postDataBuffer().toString(),/filename="old.psd"/);
      if(++posts===2) { item.version++; addDraft(item,'worker',2); }
      return route.fulfill({status:409,json:{message:'请核对稿件版本'}});
    });
    for(const attempt of [1,2]) {
      await save.click();
      await expect(panel.getByRole('alert')).toContainText('请核对稿件版本');
      await expect(save).toBeDisabled();
      await panel.getByRole('button',{name:'重新加载',exact:true}).click();
      if(attempt===1) {
        await expect(save).toBeEnabled();
        await expect(panel).toContainText(source.name);
      }
    }
    await expect(panel.getByRole('alert')).toContainText('旧版替换文件已清空');
    await expect(file).toHaveCount(0);
    await open.click();
    await expect(save).toBeDisabled();
    await expect(panel).not.toContainText(source.name);
    assert.equal(posts,2);assert.deepEqual(sent,[]);assert.deepEqual(errors,[]);
    console.log(width,'replacement cancel / invalid input / same-version retry / newer version PASS');
  } finally { await context.close(); }
}

async function checkSelfReview(browser, width) {
  const context = await browser.newContext({viewport:{width,height:840},serviceWorkers:'block'});
  try {
    const page = await context.newPage();
    const {items:[item],sent,errors} = await createFixtures(context,page);
    Object.assign(item,{orderStatus:'in_progress',mode:'automation',version:4,round:1});
    await page.goto(new URL('/dispatch?view=hall&panel=reviews&job=a',origin).href);
    const panel = page.getByRole('dialog',{name:'彩绘审稿'});
    const form = panel.getByRole('form',{name:'画师对话'});
    const selfReview = form.getByRole('button',{name:'退回自查 · V4',exact:true});
    // A stale payload still points at V1 while the job itself has advanced to V4.
    await panel.getByRole('button',{name:'退回修改',exact:true}).click();
    await expect(form.getByRole('button',{name:'退回修改',exact:true})).toBeDisabled();
    await expect(form.getByRole('button',{name:/退回自查/})).toHaveCount(0);
    addDraft(item,'worker');
    await page.reload();
    await panel.getByRole('button',{name:'退回修改',exact:true}).click();
    await expect(selfReview).toBeEnabled();
    const note = form.getByLabel('修改要求');
    await note.press('Enter');
    await note.fill('请补齐边角');
    await expect(selfReview).toHaveCount(0);
    await expect(form.getByRole('button',{name:'退回修改',exact:true})).toBeEnabled();
    await note.fill('');
    await form.getByLabel('选择附件文件').setInputFiles({name:'备注.jpg',mimeType:'image/jpeg',buffer:await readFile(photo)});
    await expect(selfReview).toHaveCount(0);
    await expect(form.getByRole('button',{name:'退回修改',exact:true})).toBeEnabled();
    await form.getByRole('button',{name:'移除备注.jpg'}).click();
    await expect(selfReview).toBeEnabled();
    assert.equal(sent.length,0);
    await selfReview.scrollIntoViewIfNeeded();
    await page.screenshot({path:`${output}/self-review-${width}.png`});
    await selfReview.click();
    await expect(panel.getByText('已退回修改，返稿后会通知你。')).toBeVisible();
    assert.equal(sent.length,1);
    assert.match(sent[0].note,/原图.*最新.*不得原样/);
    assert.deepEqual(sent[0],{action:'revise',jobId:'a',version:4,note:sent[0].note,files:[]});
    await expect(form.getByRole('button',{name:'发送补充要求'})).toBeDisabled();
    await expect(panel.getByRole('button',{name:/退回自查/})).toHaveCount(0);
    await page.reload();
    await panel.locator('summary').filter({hasText:'审核记录'}).click();
    await expect(panel.getByRole('list',{name:'审稿时间线'})).toContainText(sent[0].note);
    assert.deepEqual(errors,[]);
  } finally { await context.close(); }
}

async function checkReviewOutsideList(browser) {
  const context = await browser.newContext({viewport:{width:1110,height:820},serviceWorkers:'block'});
  try {
    const page = await context.newPage();
    const {items:[item,other],orderLookups,errors} = await createFixtures(context,page);
    Object.assign(item,{offPage:true,buyerName:'列表外的买家'});
    Object.assign(other,{status:'review',buyerName:'另一张稿的买家',effectUrl:'/fixture/effect.jpg',psdUrl:'/fixture/design.psd'});
    addDraft(other,'worker');
    const panel = page.getByRole('dialog',{name:'彩绘审稿'});
    const toggle = panel.getByRole('button',{name:'订单详情',exact:true});
    const info = panel.getByRole('region',{name:'审稿订单信息'});
    const orderNumber = () => panel.getByRole('button',{name:`复制订单号 ${item.orderNumber}`});

    // Existing notification links contain only the job ID. A different order is on this page.
    await page.goto(new URL('/dispatch?view=hall&panel=reviews&job=a',origin).href);
    await expect(panel.getByRole('heading',{name:item.title,exact:true})).toBeVisible();
    await expect(orderNumber()).toBeVisible();
    await toggle.click();
    await expect(info.getByText(item.buyerName,{exact:true})).toBeVisible();
    await expect(info.getByText(other.buyerName,{exact:true})).toHaveCount(0);
    assert.deepEqual(orderLookups,[item.orderId]);
    await expect(panel).toHaveCount(1);
    await panel.getByRole('button',{name:'关闭审稿'}).click();
    await expect(panel).toHaveCount(0);
    await expect(page.getByRole('heading',{name:item.title,exact:true})).toHaveCount(0);

    item.offPage = false;
    orderLookups.length = 0;
    await page.goto(new URL('/dispatch?view=hall&status=artwork&panel=reviews&job=a',origin).href);
    await expect(panel.getByRole('heading',{name:item.title,exact:true})).toBeVisible();
    await panel.getByRole('button',{name:'下一张',exact:true}).click();
    await expect(panel.getByRole('heading',{name:other.title,exact:true})).toBeVisible();
    await toggle.click();
    await expect(info.getByText(other.buyerName,{exact:true})).toBeVisible();
    await expect(info.getByText(item.buyerName,{exact:true})).toHaveCount(0);
    await expect(panel).toHaveCount(1);
    await panel.getByRole('button',{name:'上一张',exact:true}).click();
    await expect(panel.getByRole('heading',{name:item.title,exact:true})).toBeVisible();
    assert.deepEqual(orderLookups,[]);
    await panel.getByRole('button',{name:'退回修改',exact:true}).click();
    const form = panel.getByRole('form',{name:'画师对话'});
    await form.getByLabel('修改要求').fill('恢复左侧蓝色边缘');
    await form.getByRole('button',{name:'退回修改',exact:true}).click();
    await expect(panel.getByText('已退回修改，返稿后会通知你。')).toBeVisible();
    await expect.poll(()=>orderLookups.length).toBeGreaterThan(0);
    assert.ok(orderLookups.every(orderId=>orderId===item.orderId));
    await expect(orderNumber()).toBeVisible();
    await toggle.click();
    await expect(info.getByText(item.buyerName,{exact:true})).toBeVisible();
    await expect(info.getByText(other.buyerName,{exact:true})).toHaveCount(0);
    await expect(panel).toHaveCount(1);
    await panel.getByRole('button',{name:'关闭审稿'}).click();
    await expect(page.getByRole('heading',{name:item.title,exact:true})).toHaveCount(0);
    assert.deepEqual(errors,[]);
  } finally { await context.close(); }
}

async function checkReviewRenewal(browser,width) {
  const context = await browser.newContext({viewport:{width,height:844},serviceWorkers:'block'});
  try {
    const page = await context.newPage();
    const {items:[item], errors, sent} = await createFixtures(context,page);
    const now = Date.now();
    await page.clock.setFixedTime(now);
    const signed = (file,epoch) => `/fixture/${file}?Expires=${epoch}&Signature=example-${epoch}`;
    let reads=0;
    page.on('request', req=>{if (req.url().endsWith('/api/admin/dispatch-reviews?job=a')) reads++;});
    await page.route('**/fixture/*?Expires=*',route=>route.request().url().includes('/sheet.jpg?Expires=1&') ?
      route.fulfill({status:403}) : route.fulfill({path:photo}));
    function issue(epoch) {
      item.sourceImageUrl=signed('original.jpg',epoch);
      item.sourceDownloads=[{name:'原照.jpg',url:signed('original.jpg',epoch)+'&download=1'}];
      const files={effectUrl:signed('print.jpg',epoch),comparisonUrl:signed('sheet.jpg',epoch),psdUrl:signed('plate.psd',epoch),
        effectDownload:{name:'成稿.jpg',url:signed('print.jpg',epoch)+'&download=1'}};
      Object.assign(item,files);
      Object.assign(item.drafts[0],files);
    }
    issue(1);
    await page.goto(new URL('/dispatch?view=hall&panel=reviews&job=a',origin).href);
    const panel=page.getByRole('dialog',{name:'彩绘审稿'});
    const sheet=panel.getByRole('button',{name:'内部对比图',exact:true});
    await sheet.click();
    const preview=page.getByRole('dialog',{name:/内部对比图预览/});
    await expect(preview.getByRole('alert')).toContainText('加载失败');
    issue(2);
    await preview.getByRole('button',{name:'重新加载'}).click();
    await expect(preview.locator('img')).toHaveAttribute('src',item.comparisonUrl);
    await expect(preview.getByRole('button',{name:'放大',exact:true})).toBeEnabled();
    await page.keyboard.press('Escape');
    await panel.getByRole('button',{name:'品红底'}).click();
    await panel.getByRole('button',{name:'同步放大'}).click();
    await panel.getByRole('button',{name:'退回修改',exact:true}).click();
    const note=panel.getByLabel('修改要求');
    await note.fill('请保留细线');
    const wake=()=>page.evaluate(()=>document.dispatchEvent(new Event('visibilitychange')));
    await wake();
    issue(3);
    await page.clock.setFixedTime(now+36*60*60*1000);
    await wake();
    await expect(panel.getByRole('link',{name:'下载 PSD',exact:true})).toHaveAttribute('href',item.psdUrl);
    await expect(panel.getByRole('link',{name:'下载原图',exact:true})).toHaveAttribute('href',item.sourceDownloads[0].url);
    await expect(panel.getByRole('link',{name:'下载效果图',exact:true})).toHaveAttribute('href',item.effectDownload.url);
    await expect(note).toHaveValue('请保留细线');
    await expect(panel.getByRole('button',{name:'品红底'})).toHaveAttribute('aria-pressed','true');
    await expect(panel.getByRole('button',{name:'同步缩小'})).toBeEnabled();
    await sheet.click();
    await expect(preview.locator('img')).toHaveAttribute('src',item.comparisonUrl);
    await expect(preview.getByRole('button',{name:'放大',exact:true})).toBeEnabled();
    await page.keyboard.press('Escape');
    assert.equal(reads,3,'one initial review, one retry and one long-sleep renewal');
    assert.deepEqual(sent,[]);
    assert.deepEqual(errors,[]);
  } finally { await context.close(); }
}

async function checkRenewalRace(browser,width,scenario) {
  const context=await browser.newContext({viewport:{width,height:844},serviceWorkers:'block'});
  try {
    const page=await context.newPage();
    const {items:[item],errors,sent}=await createFixtures(context,page);
    const now=Date.now();
    await page.clock.setFixedTime(now);
    if (scenario==='source') {
      item.sourceImageUrls=[item.sourceImageUrl,'/fixture/second.jpg'];
      await page.route('**/fixture/second.jpg',route=>route.fulfill({status:403}),{times:1});
    }
    if (scenario==='preview') await page.route('**/fixture/comparison.jpg',route=>route.fulfill({status:403}));
    await page.goto(new URL('/dispatch?view=hall&panel=reviews&job=a',origin).href);
    const panel=page.getByRole('dialog',{name:'彩绘审稿'});
    const pair=panel.getByRole('region',{name:'原图与成稿对比'});
    const choose=panel.getByRole('button',{name:'选择交付版本',exact:true});
    await expect(choose).toBeEnabled();
    if (scenario==='source') {
      await choose.click();
      const confirm=panel.getByRole('button',{name:'确认交付 · V1'});
      await expect(confirm).toBeEnabled();
      await pair.getByLabel('对照来源').selectOption({label:'原照 2'});
      const retry=pair.getByRole('button',{name:'加载失败，点击重试'});
      await expect(retry).toBeVisible();
      await expect(confirm).toBeDisabled();
      await retry.click();
      await expect(retry).toHaveCount(0);
      await expect(confirm).toBeEnabled();
    } else {
      const nextVersion=()=>{
        Object.assign(item,{version:2,effectUrl:'/fixture/second-version.jpg'});
        addDraft(item,'worker');
      };
      if (scenario==='preview') {
        await panel.getByRole('button',{name:'内部对比图',exact:true}).click();
        const preview=page.getByRole('dialog',{name:/内部对比图预览/});
        await expect(preview.getByRole('alert')).toContainText('加载失败');
        nextVersion();
        await preview.getByRole('button',{name:'重新加载'}).click();
        const back=preview.getByRole('button',{name:'返回审稿',exact:true});
        await expect(back).toBeVisible();
        await back.click();
        await expect(preview).toHaveCount(0);
        await expect(panel).toContainText('稿件状态已变化');
        await expect(choose).toBeDisabled();
      } else {
        await panel.getByRole('button',{name:'退回修改',exact:true}).click();
        const note=panel.getByLabel('修改要求');
        await note.fill('只针对 V1 的修改标注');
        await page.route('**/api/admin/dispatch-reviews?job=a',route=>route.fulfill({status:503,json:{message:'续签暂时失败'}}),{times:1});
        await page.clock.setFixedTime(now+36*60*60*1000);
        const wake=()=>page.evaluate(()=>document.dispatchEvent(new Event('visibilitychange')));
        await wake();
        await expect(panel).toContainText('续签暂时失败');
        nextVersion();
        await wake();
        await expect(panel).toContainText('稿件状态已变化',{timeout:8000});
        await expect(note).toHaveValue('只针对 V1 的修改标注');
        await expect(note).toBeDisabled();
        await expect(pair.locator('figure').last().locator('figcaption')).toContainText('V1');
      }
    }
    assert.deepEqual(sent,[]);
    assert.deepEqual(errors,[]);
  } finally { await context.close(); }
}

async function checkRevisionScope(browser,width) {
  const context=await browser.newContext({viewport:{width,height:844},serviceWorkers:'block'});
  try {
    const page=await context.newPage();
    const {items:[item],sent,errors}=await createFixtures(context,page);
    Object.assign(item,{orderStatus:'in_progress',mode:'automation',imageOnly:false,singleReview:true,canReviseLayers:true,latestBuyerMessageId:'msg1'});
    const messages=[{id:'msg1',reviewNote:true,text:'保留原图文字。',createdAt:new Date().toISOString(),attachments:[]}];
    await page.route('**/api/dispatch/orders/order-a/revision?review=1',route=>route.fulfill({json:{success:true,data:{messages}}}));
    const panel=page.getByRole('dialog',{name:'彩绘审稿'});
    const form=panel.getByRole('form',{name:'画师对话'});
    const scope=form.getByRole('group',{name:'修改范围'});
    const artwork=scope.getByRole('button',{name:'修改画面',exact:true});
    const layers=scope.getByRole('button',{name:'仅修改分层',exact:true});
    const start=panel.getByRole('button',{name:'退回修改',exact:true});
    const send=form.getByRole('button',{name:'退回修改分层',exact:true});
    const layerNote=form.getByLabel('分层要求');
    const artNote=form.getByLabel('修改要求');
    const request='将底部文字独立成层，保持画面不变。';
    const url=new URL('/dispatch?view=hall&panel=reviews&job=a',origin).href;
    await page.goto(url);
    await start.click();
    await expect(artwork).toHaveAttribute('aria-pressed','true');
    await artNote.fill('补齐上沿');
    await form.getByLabel('选择附件文件').setInputFiles({name:'备注.jpg',mimeType:'image/jpeg',buffer:await readFile(photo)});
    await expect(layers).toBeDisabled();
    await form.getByRole('button',{name:'移除备注.jpg'}).click();
    await layers.click();
    await expect(layers).toHaveAttribute('aria-pressed','true');
    await expect(form.locator('input[type=file]')).toHaveCount(0);
    await expect(form.getByRole('button',{name:/退回自查|补齐遮挡|上传附件/})).toHaveCount(0);
    await expect(form).toContainText('不重新生图');
    await expect(layerNote).toHaveValue('');
    await layerNote.fill('   ');
    await expect(send).toBeDisabled();
    await layerNote.evaluate(el=>{
      const data=new DataTransfer();
      data.items.add(new File(['file'],'标注.png',{type:'image/png'}));
      el.dispatchEvent(new ClipboardEvent('paste',{bubbles:true,cancelable:true,clipboardData:data}));
      el.dispatchEvent(new DragEvent('drop',{bubbles:true,cancelable:true,dataTransfer:data}));
    });
    await expect(send).toBeDisabled();
    await layerNote.fill('整单改为实底，平面稿、效果图和 PSD 都不要镂空。');
    await expect(form.getByRole('alert')).toContainText('请选择「修改画面」');
    await expect(send).toBeDisabled();
    await layerNote.fill(request);
    await artwork.click();
    await expect(artNote).toHaveValue('补齐上沿');
    await layers.click();
    await expect(layerNote).toHaveValue(request);
    await send.scrollIntoViewIfNeeded();
    await expect(scope).toBeInViewport();
    await page.screenshot({path:`${output}/revise-layers-${width}.png`});
    assert.deepEqual(sent,[]);
    messages.push({...messages[0],id:'msg2',text:'标题也独立成层。'});
    item.latestBuyerMessageId='msg2';
    await page.evaluate(()=>document.dispatchEvent(new Event('visibilitychange')));
    await expect(form.getByRole('alert')).toContainText('稿件或买家要求已更新');
    await expect(send).toBeDisabled();
    await artwork.click();
    await layers.click();
    await layerNote.fill(request+'标题独立成层。');
    await send.click();
    await expect(panel.getByText('已退回修改分层，沿用原画稿。')).toBeVisible();
    assert.deepEqual(sent,[{action:'revise',jobId:'a',version:1,revisionMode:'layers',note:request+'标题独立成层。',files:[]}]);
    await expect(panel.getByRole('list',{name:'审稿时间线'})).toContainText('仅修改分层 · V1');
    await expect(form).toHaveCount(0);
    item.status='intervention';item.reason='Photoshop 制作失败';
    await page.reload();
    const retry=panel.getByRole('button',{name:'按原要求重试分层'});
    await expect(retry).toBeEnabled();
    await expect(panel.getByRole('button',{name:'手工替换文件'})).toHaveCount(0);
    await expect(form).toHaveCount(0);
    await retry.click();
    await expect.poll(()=>sent.at(-1).action).toBe('retry');
    Object.assign(item,{status:'review',revisionMode:null,reason:null,latestBuyerMessageId:null});
    addDraft(item,'worker');
    for(const override of [{mode:'manual'},{imageOnly:true},{singleReview:false},{canReviseLayers:false}]) {
      const initial={...item};
      Object.assign(item,override);
      await page.reload();
      await expect(panel.getByRole('button',{name:'选择交付版本'})).toBeEnabled();
      await start.click();
      await expect(artNote).toBeVisible();
      await expect(scope).toHaveCount(0);
      Object.assign(item,initial);
    }
    await page.reload();
    await start.click();
    await expect(artwork).toHaveAttribute('aria-pressed','true');
    await artNote.fill('补齐上沿');
    await form.getByRole('button',{name:'退回修改',exact:true}).click();
    await expect.poll(()=>sent.at(-1).revisionMode).toBe('artwork');
    assert.deepEqual(errors,[]);
  } finally {await context.close();}
}

async function checkSingleReview(browser,width) {
  const context = await browser.newContext({viewport:{width,height:844},serviceWorkers:'block'});
  const psdBytes = writePsdBuffer({width:1,height:1});
  const files = createServer((req,res)=>{
    res.writeHead(200,{'Content-Type':'application/octet-stream','Content-Disposition':'attachment; filename="final.psd"'});
    res.end(psdBytes);
  });
  try {
    await new Promise((resolve,reject)=>files.once('error',reject).listen(0,'127.0.0.1',resolve));
    const page = await context.newPage();
    const {items:[item],sent,errors} = await createFixtures(context,page);
    const checks = {...item.checks,singleReview:true,photoshopReopened:true,templateApplied:true,visualPassed:true,
      flatVisualReview:'逐区对照实拍，底部文字完整。'};
    const at = new Date().toISOString();
    Object.assign(item,{status:'processing',orderStatus:'in_progress',mode:'automation',imageOnly:false,
      version:2,drafts:[],currentDraftVersion:null,effectUrl:null,effectDownload:null,psdUrl:null,comparisonUrl:null,
      singleReview:true,checks:{flatStage:'preview'},
      stage:'photoshop',worker:{stage:'photoshop',progressAt:at,contactAt:at,quiet:false,stale:false}});
    await page.route('**/api/dispatch/orders/order-a/revision?review=1',route=>route.fulfill({json:{success:true,data:{messages:[]}}}));
    await page.route('**/fixture/final.png',route=>route.fulfill({body:transparentLayer,contentType:'image/png'}));
    const panel = page.getByRole('dialog',{name:'彩绘审稿'});
    const choose = panel.getByRole('button',{name:'选择交付版本',exact:true});
    const split = /确认画面|画面待确认|画面已确认|待审效果图|待审 PSD|等待 PSD 分层|画面预审/;
    await page.goto(new URL(orderQuery,origin).href);
    await page.getByRole('button',{name:'Photoshop 正在组装并重开 PSD'}).click();
    await expect(panel.getByLabel('画师状态')).toContainText('Photoshop 正在组装并重开 PSD');
    await expect(panel).not.toContainText(split);
    await expect(choose).toHaveCount(0);
    await expect(panel.getByRole('button',{name:'PSD 图层',exact:true})).toHaveCount(0);
    await page.keyboard.press('Escape');

    Object.assign(item,{status:'review',version:3,stage:null,worker:null,checks,
      effectUrl:'/fixture/final.png',effectDownload:{url:'/fixture/final.png',name:'效果图.png'},
      psdUrl:`http://127.0.0.1:${files.address().port}/final.psd`,comparisonUrl:'/fixture/comparison.jpg'});
    addDraft(item,'worker');
    const [draft] = item.drafts;
    await page.goto(new URL(orderQuery,origin).href);
    await page.getByRole('button',{name:/^审核(交付|修改)稿$/}).click();
    await checkResult(panel,'最新待审',draft);
    await expect(panel).not.toContainText(split);
    await expect(choose).toBeEnabled();
    await expect(panel.getByRole('img',{name:'订单原照',exact:true})).toBeInViewport({ratio:.99});
    await expect(panel.getByRole('img',{name:'独立效果图',exact:true})).toBeInViewport({ratio:.99});
    const toolbar = filesFor(panel);
    const tools = toolbar.locator('[data-file-action]');
    await expect(tools).toHaveCount(4);
    const sizes = await tools.evaluateAll(nodes=>nodes.map(el=>({
      action:el.dataset.fileAction, title:el.title, icon:!!el.querySelector('svg'),
      width:el.offsetWidth, height:el.offsetHeight, radius:getComputedStyle(el).borderRadius,
    })));
    for (const tool of sizes) {
      assert.ok(tool.icon && tool.title,JSON.stringify(tool));
      assert.equal(tool.height,32);
      assert.equal(tool.radius,sizes[0].radius);
      if (tool.action==='psd') assert.ok(tool.width>32 && tool.width<=70);
      else assert.equal(tool.width,32);
    }
    await page.screenshot({path:`${output}/single-review-${width}.png`});
    const [download] = await Promise.all([page.waitForEvent('download'),filesFor(panel).getByRole('link',{name:'下载 PSD',exact:true}).click()]);
    assert.equal(download.suggestedFilename(),'final.psd');
    assert.deepEqual(await readFile(await download.path()),psdBytes);
    await checkFileReport(filesFor(panel),3);
    await filesFor(panel).getByRole('button',{name:'PSD 图层',exact:true}).click();
    const layers = page.getByRole('dialog',{name:'PSD 图层',exact:true});
    await layers.getByLabel('图层对照来源').selectOption({label:'效果图'});
    const images = layers.locator('figure img');
    await expect(images.first()).toHaveAttribute('src',draft.effectUrl);
    await expect(images.last()).toHaveAttribute('src',/version=3&layer=0/);
    await expect(images).toHaveCount(2);
    await images.evaluateAll(nodes=>Promise.all(nodes.map(image=>image.decode())));
    await layers.getByRole('button',{name:'品红底'}).click();
    await expect(images.first()).toHaveCSS('background-color','rgb(237, 0, 125)');
    await expect(images.last().locator('..')).toHaveCSS('background-color','rgb(237, 0, 125)');
    await page.screenshot({path:`${output}/single-layers-${width}.png`});
    const stack = layers.locator('figure').last().locator('img');
    const closeLayers = layers.getByRole('button',{name:'关闭图层'});
    const block = '**/api/dispatch/reviews/psd-preview?jobId=a&version=3&layer=*';
    let unblock;
    const held = new Promise(resolve=>{unblock=resolve;});
    await page.route(block,async route=>{await held; await route.fallback();});
    await layers.getByRole('button',{name:'隐藏底色',exact:true}).click();
    try {
      await expect(stack).toHaveCount(3);
      await expect(stack.first()).toBeHidden();
      await expect(layers.getByText('正在载入图层 0/19')).toBeVisible();
    } finally {unblock();}
    await expect(stack).toHaveCount(19);
    await expect(stack.first()).toBeVisible();
    await expect.poll(()=>stack.evaluateAll(nodes=>nodes.every(n=>n.complete && n.naturalWidth>0))).toBe(true);
    assert.deepEqual(await stack.evaluateAll(nodes=>nodes.map(n=>Number(new URL(n.src).searchParams.get('layer')))),Array.from({length:19},(_,i)=>19-i));
    await expect(closeLayers).toBeInViewport();
    await page.unroute(block);
    await layers.getByRole('button',{name:'恢复文件原始显隐'}).click();
    await expect(stack).toHaveCount(1);
    await expect(stack).toHaveAttribute('src',/version=3&layer=0/);
    await layers.getByLabel('图层对照来源').selectOption({label:'订单原照'});
    await expect(images.first()).toHaveAttribute('src',item.sourceImageUrl);
    await layers.getByRole('button',{name:'品红底'}).click();
    await expect(images.first()).not.toHaveCSS('background-color','rgb(237, 0, 125)');
    await layers.getByRole('button',{name:'关闭图层'}).click();

    // A large stack must not silently present the saved composite as a successful toggle.
    const oversized = Array.from({length:25},(_,i)=>({id:i+1,name:`大图${i+1}`,left:0,top:0,width:1200,height:1200,
      visible:true,canPreview:true,parentId:null,isGroup:false}));
    const oversizedFile = '**/api/dispatch/reviews/psd-preview?jobId=a&version=3';
    await page.route(oversizedFile,route=>route.fulfill({
      json:{width:1200,height:1200,layers:oversized}
    }));
    await filesFor(panel).getByRole('button',{name:'PSD 图层',exact:true}).click();
    await layers.getByRole('button',{name:'隐藏大图25',exact:true}).click();
    await expect(layers.getByText(/当前为原始整图，未应用显隐/)).toBeVisible();
    await expect(stack).toHaveAttribute('src',/version=3&layer=0/);
    await layers.getByRole('button',{name:/^大图25/}).click();
    await expect(stack).toHaveAttribute('src',/version=3&layer=25/);
    await expect(layers.getByText(/未应用显隐/)).toHaveCount(0);
    await expect(closeLayers).toBeInViewport();
    await closeLayers.click();
    await page.unroute(oversizedFile);

    Object.assign(checks,{revisionRegions:2,resumedRevision:true});
    await page.reload();
    await filesFor(panel).getByRole('button',{name:'对照改动 · 2 处'}).click();
    const comparison=page.getByRole('dialog',{name:/上版、本版和改动位置预览/});
    await expect(comparison.locator('img')).toHaveAttribute('src',draft.comparisonUrl);
    await page.keyboard.press('Escape');
    const report=page.getByRole('dialog',{name:'文件核验详情 · V3'});
    await reportButton(filesFor(panel)).click();
    await expect(report).toContainText('已恢复上次返修对照记录');
    await report.getByText('画面自检原文').click();
    await expect(report.getByText(checks.flatVisualReview)).toBeVisible();
    await page.keyboard.press('Escape');
    delete checks.revisionRegions;
    delete checks.resumedRevision;
    Object.assign(checks,{layersOnlyRevision:true,revisionException:'原画不变，仅按要求核对或修改 PSD 分层：单独拆出文字'});
    await page.reload();
    const revisionNote=panel.getByRole('note',{name:'返稿复核'});
    await expect(revisionNote).toContainText('画师标注画面不变，请核对 PSD 分层');
    await expect(panel).not.toContainText(/未能原位对照|确认画面/);
    await reportButton(filesFor(panel)).click();
    await expect(report).toContainText('单独拆出文字');
    await expect(report).not.toContainText('未能原位对照');
    await page.screenshot({path:`${output}/single-psd-revision-${width}.png`});
    await page.keyboard.press('Escape');
    await choose.click();
    await expect(panel.getByRole('region',{name:'选择交付稿件'}).getByRole('note',{name:'返稿复核'})).toBeVisible();
    await expect(revisionNote).toHaveCount(1);
    assert.deepEqual(sent,[]);
    delete checks.layersOnlyRevision;
    delete checks.revisionException;

    // An incomplete file pair must never turn into a flat approval or a deliverable draft.
    const psd = draft.psdUrl;
    draft.psdUrl=item.psdUrl=null;
    await page.reload();
    await expect(choose).toBeDisabled();
    await expect(panel).not.toContainText(split);
    draft.psdUrl=item.psdUrl=psd;
    checks.proposedHollow=false;
    await page.reload();
    await checkResult(panel,'最新待审',draft);
    const proposal = panel.getByRole('note',{name:'画师工艺判断'});
    await expect(proposal).toContainText('确认后将按实底交付效果图和 PSD');
    await choose.click();
    await expect(proposal).toContainText('确认后将按实底交付效果图和 PSD');
    assert.deepEqual(sent,[]);
    await panel.getByRole('button',{name:'确认交付 · V3',exact:true}).click();
    await expect.poll(()=>sent.length).toBe(1);
    assert.deepEqual(sent,[{jobId:'a',version:3,action:'approve',selectedVersion:3}]);
    await checkResult(panel,'已交付',draft);

    // Only a failed single-review job can accept a full replacement while its initial phase is still preview.
    Object.assign(item,{status:'intervention',reason:'Photoshop 制作失败',checks:{flatStage:'preview'},singleReview:false,
      drafts:[],currentDraftVersion:null,decisions:[],effectUrl:null,psdUrl:null,effectDownload:null,comparisonUrl:null});
    await page.goto(new URL('/dispatch?view=hall&panel=reviews&job=a',origin).href);
    const replace = panel.getByRole('button',{name:'手工替换文件'});
    await expect(panel.getByLabel('画师状态')).toContainText('PSD 制作中断');
    await expect(replace).toHaveCount(0);
    item.singleReview=true;
    await page.reload();
    await replace.click({timeout:5000});
    const save = panel.getByRole('button',{name:'保存为新版本'});
    const photoFile = {name:'effect.jpg',mimeType:'image/jpeg',buffer:await readFile(photo)};
    await panel.getByLabel('效果图文件').setInputFiles(photoFile);
    await expect(save).toBeDisabled();
    await panel.getByLabel('PSD 文件',{exact:true}).setInputFiles({name:'design.psd',mimeType:'application/octet-stream',buffer:Buffer.from('8BPS')});
    await expect(save).toBeEnabled();
    await panel.getByRole('button',{name:'移除效果图'}).click();
    await expect(save).toBeDisabled();
    await panel.getByLabel('效果图文件').setInputFiles(photoFile);
    await save.click();
    await expect(choose).toBeEnabled();
    await page.reload();
    await checkResult(panel,'最新待审',item.drafts.at(-1));
    await expect(panel).not.toContainText(split);
    assert.deepEqual(sent.map(m=>m.action),['approve','replace']);
    assert.deepEqual(errors,[]);
  } finally {files.close();await context.close();}
}

async function checkReviews(browser) {
  const renewalOnly=process.argv[2]==='--renewal';
  if (!renewalOnly) {
    for (const width of [1110,390]) await checkRevisionScope(browser,width);
    console.log('PASS desktop and mobile artwork vs PSD-only return, retry, stale brief and eligibility (mock APIs)');
    if (process.argv[2]==='--scope') return;
    for (const width of [1110,390]) await checkSingleReview(browser,width);
    console.log('PASS desktop and mobile single review for artwork and PSD (mock APIs)');
    if (process.argv[2]==='--single') return;
  }
  const cases=['renewal','version','source','preview'];
  const focus=renewalOnly && process.argv[3];
  if (focus) assert.ok(cases.includes(focus),'Unknown renewal case: '+focus);
  for (const scenario of focus ? [focus] : cases) {
    for (const width of [1110,390]) {
      if (scenario==='renewal') await checkReviewRenewal(browser,width);
      else await checkRenewalRace(browser,width,scenario);
    }
    console.log(`PASS desktop and mobile review renewal: ${scenario} (mock APIs)`);
  }
  if (renewalOnly) return;
  for (const width of [1110,390]) await checkReplacement(browser,width);
  for (const width of [1110,390]) await checkReviewQueue(browser,width);
  for (const width of [1110,390]) await checkSelfReview(browser,width);
  await checkReviewOutsideList(browser);
  await checkWorkspace(browser);
}

async function checkWorkspace(browser, widths=[1360,390]) {
  for (const width of widths) {
    await firstDeliveryFeedback(browser,width);
    await reviewFeedback(browser,width);
    const context = await browser.newContext({ viewport: { width, height: 900 }, serviceWorkers: 'block' });
    const page = await context.newPage();
    const { items: [item, failed], sent, errors } = await createFixtures(context, page);
    await page.goto(new URL(orderQuery, origin).href);
    const open = page.getByRole('button', { name: /^审核(交付|修改)稿$/ });
    const panel = page.getByRole('dialog', { name: '彩绘审稿' });
    await open.focus();
    await open.click();
    await expect(panel.getByRole('heading', { name: item.title, exact:true })).toBeVisible();
    await expect(panel.getByText(item.notes)).toBeVisible();
    await expect(panel.getByRole('button', { name: '接单设置' })).toHaveCount(0);
    await expect(panel.getByRole('link', { name: '下载 PSD' })).toHaveAttribute('href', item.psdUrl);
    const compare = panel.getByRole('region',{name:'原图与成稿对比'});
    const panes = compare.locator('figure > div > img');
    await expect.poll(() => panes.evaluateAll(images => images.length === 2 && images.every(image => image.complete && image.naturalWidth > 0))).toBeTruthy();
    await checkReviewDialog(panel);
    assert.ok(await panel.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
    await page.screenshot({ path: output + '/review-' + width + '.png' });
    const measurements = ()=>panes.evaluateAll(nodes=>nodes.map(n=>n.getBoundingClientRect().width));
    if (width<=610) {
      await expect(compare.getByRole('button',{name:'并排'})).toHaveAttribute('aria-pressed','true');
      await expect.poll(async()=>Math.max(...await measurements())).toBeLessThan(width/2);
    }
    const originalWidths = await measurements();
    await checkOrderDisclosure(panel,item,width);
    await expect.poll(measurements).toEqual(originalWidths);
    await compare.getByRole('button',{name:'同步放大'}).click();
    await expect.poll(measurements).toEqual(originalWidths.map(value=>value*1.4).map(n=>expect.closeTo(n,1)));
    await compare.getByRole('button',{name:'品红底'}).click();
    await expect(panes.last()).toHaveCSS('background-color','rgb(237, 0, 125)');
    await expect(panes.first()).not.toHaveCSS('background-color','rgb(237, 0, 125)');
    await compare.getByRole('button',{name:'成稿原始像素'}).click();
    await expect.poll(()=>panes.last().evaluate(img=>Math.abs(img.naturalWidth-img.getBoundingClientRect().width))).toBeLessThan(1);
    const left = ()=>panes.evaluateAll(images=>images.map(image=>image.getBoundingClientRect().x));
    const before = await left();
    const box = await compare.locator('figure').last().locator('div').first().boundingBox();
    await page.mouse.move(box.x+box.width/2,box.y+box.height/2);
    await page.mouse.down();
    await page.mouse.move(box.x+box.width/2-30,box.y+box.height/2+15,{steps:5});
    await page.mouse.up();
    await expect.poll(async()=> (await left()).every((value,i)=>Math.abs(value-before[i]+30)<2)).toBe(true);
    await compare.getByRole('button',{name:'滑动'}).click();
    const slider = compare.getByRole('slider',{name:'对比分界线'});
    await slider.press('ArrowRight');
    await expect(slider).toHaveAttribute('aria-valuenow','55');
    await compare.getByRole('button',{name:width<=610?'单图':'成稿',exact:true}).click();
    await expect(slider).toHaveCount(0);
    await expect(panes.first()).toBeHidden();
    await expect(panes.last()).toBeVisible();
    await compare.getByRole('button',{name:'并排'}).click();
    await expect(panes.first()).toBeVisible();
    await compare.getByRole('button',{name:'棋盘格'}).click();
    await expect.poll(measurements).toEqual(originalWidths);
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
      assert.ok(box.y >= picture.y + picture.height - 1, '图片操作不应遮住图稿');
      await page.keyboard.press('Enter');
      const viewer = page.getByRole('dialog',{name:label==='独立效果图'?'最新待审 · V1 · 镂空预览':label+'预览',exact:true});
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
    const sheetButton = panel.getByRole('button',{name:'内部对比图',exact:true});
    await expect(sheetButton).toHaveAttribute('title','内部对比图');
    await expect(sheetButton.locator('svg')).toBeVisible();
    const pendingSheet = Promise.withResolvers();
    await page.route('**/fixture/comparison.jpg', route => pendingSheet.resolve(route), {times:1});
    await sheetButton.click();
    const comparison = page.getByRole('dialog',{name:'最新待审 · V1 · 镂空 · 内部对比图预览'});
    await expect(comparison.getByRole('status')).toContainText('加载');
    await expect(comparison.getByRole('button',{name:'放大',exact:true})).toBeDisabled();
    await (await pendingSheet.promise).abort('failed');
    await expect(comparison.getByRole('alert')).toContainText('加载失败');
    await comparison.getByRole('button',{name:'重新加载'}).click();
    const comparisonImage = comparison.getByRole('img',{name:'内部对比图'});
    await expect.poll(() => comparisonImage.evaluate(image => image.complete && image.naturalWidth>0)).toBeTruthy();
    await expect(comparison.getByRole('alert')).toHaveCount(0);
    await expect(comparison.getByRole('status')).toHaveCount(0);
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
    const psdDialog = page.getByRole('dialog',{name:'PSD 图层', exact:true});
    const closePsd = psdDialog.getByRole('button',{name:'关闭图层'});
    const layers = psdDialog.getByRole('group', { name: '选择 PSD 图层' });
    const layer = layers.getByRole('button', { name: /^底色/ });
    const psdSource = psdDialog.getByLabel('图层对照来源');
    const psdFiles = psdDialog.getByRole('group',{name:'图层文件'});
    const psdImages = psdDialog.locator('figure img');
    await expect(psdImages.first()).toHaveAttribute('src',/version=1&template=custom&layer=0/);
    await expect(psdImages.last()).toHaveAttribute('src',/version=1&layer=0/);
    const mismatch = psdDialog.getByText(/画布尺寸不同/);
    const groupHint = psdDialog.locator('summary').filter({hasText:'组未匹配'});
    await expect(mismatch).toContainText('当前客户模板与 V1 画布尺寸不同');
    await expect(groupHint).toHaveCount(0);
    await layer.click();
    await expect(layer).toHaveAttribute('aria-pressed','true');
    await expect(psdDialog.getByRole('img', { name: '底色预览图' })).toHaveAttribute('src', /[?&]layer=2(?:&|$)/);
    await psdFiles.getByRole('button',{name:'当前客户模板'}).click();
    await layers.getByRole('button',{name:/^模板白墨/}).click();
    await expect(psdImages.first()).toHaveAttribute('src',/version=1&template=custom&layer=2/);
    await expect(psdImages.last()).toHaveAttribute('src',/version=1&layer=2/);
    await psdDialog.getByRole('button',{name:'品红底'}).click();
    await psdDialog.getByRole('button',{name:'同步放大'}).click();
    await expect.poll(()=>psdImages.evaluateAll(images=>images.length===2 && images.every(image=>image.complete && image.naturalWidth>0))).toBeTruthy();
    assert.ok(await psdDialog.evaluate(el=>el.scrollWidth<=el.clientWidth+1));
    await page.screenshot({path:output+'/psd-'+width+'.png'});
    await psdDialog.getByRole('button',{name:'成稿原始像素'}).click();
    await page.route('**/api/dispatch/reviews/psd-preview?jobId=a&version=1&template=custom&layer=1',route=>route.abort(),{times:1});
    await layers.getByRole('button',{name:/^模板定位/}).click();
    await psdDialog.getByRole('button',{name:'重试',exact:true}).click();
    await expect(psdImages.first()).toHaveAttribute('src',/template=custom&layer=1&attempt=1/);
    await expect.poll(()=>psdImages.first().evaluate(image=>image.naturalWidth)).toBeGreaterThan(0);
    await layers.getByRole('button',{name:'显示模板白墨'}).click();
    await expect(psdImages.first()).toHaveAttribute('src',/template=custom&layer=0/);
    await psdSource.selectOption({label:'订单原照'});
    await expect(psdImages.first()).toHaveAttribute('src','/fixture/source.jpg');
    await expect(mismatch).toHaveCount(0);
    const restore = psdDialog.getByRole('button',{name:'恢复文件原始显隐'});
    await restore.click();
    await layers.getByRole('button',{name:'隐藏底色'}).click();
    await expect(psdImages.last()).toHaveAttribute('src',/version=1&layer=1/);
    await expect(psdDialog.getByText(/临时叠图仅供核对位置/)).toBeVisible();
    await restore.click();
    await expect(psdImages.last()).toHaveAttribute('src',/version=1&layer=0/);
    await closePsd.click();
    await panel.getByRole('button', { name: '关闭审稿' }).click();
    await expect(panel).toHaveCount(0);
    await expect(page).toHaveURL(new URL(orderQuery, origin).href);
    await expect(open).toBeFocused();

    await expect(page.getByRole('button', { name: '接单设置' })).toHaveCount(0);

    await page.goto(new URL('/admin/generations?tab=dispatch-reviews&job=a', origin).href);
    await expect(page).toHaveURL(new URL('/dispatch?view=hall&panel=reviews&job=a', origin).href);
    await checkFileReport(filesFor(panel),1,{width});
    const approve = panel.getByRole('button', { name: '选择交付版本', exact:true });
    await approve.click();
    await panel.getByRole('button',{name:/^确认交付/}).click();
    await expect(panel.getByRole('alert')).toContainText('版本');
    await expect(compare.locator('figcaption').last()).toContainText('状态待更新');
    await expect(approve).toBeDisabled();
    await panel.getByRole('button', { name: '重新加载' }).click();
    await expect(panel.getByRole('button', { name: '选择交付版本', exact:true })).toBeEnabled();
    const ticket = panel.getByRole('form', { name: '画师对话' });
    await expect(ticket).toHaveCount(0);
    await panel.getByRole('button',{name:'退回修改',exact:true}).click();
    await expect(ticket).toHaveAttribute('data-review-editing','false');
    await ticket.getByLabel('修改要求').fill('恢复足球轮廓');
    await expect(ticket).toHaveAttribute('data-review-editing','true');
    const [prompt] = await Promise.all([
      page.waitForEvent('dialog', {timeout:3000}).then(async dialog => { await dialog.dismiss(); return dialog.type(); }),
      page.mouse.click(3,3),
    ]);
    assert.equal(prompt,'confirm');
    await expect(ticket.getByLabel('修改要求')).toHaveValue('恢复足球轮廓');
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
    const reviewListUrl = page.url();
    assert.equal(new URL(reviewListUrl).searchParams.has('job'),false);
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
    await panel.locator('[aria-label=画师状态]').screenshot({path:output + '/reconnecting-' + width + '.png'});
    item.worker.stage = 'capacity_wait';
    item.worker.quiet = true;
    await expect(panel.getByText('制作服务并发已满，正在自动重试')).toBeVisible({timeout:10000});
    await expect(panel.getByText(/最近重试/)).toBeVisible();
    await expect(panel.getByText(/已有两分钟/)).toHaveCount(0);
    await panel.locator('[aria-label=画师状态]').screenshot({path:output + '/capacity-' + width + '.png'});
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
    await expect(panel).toHaveCount(0);
    await expect(page).toHaveURL(reviewListUrl);
    await page.reload();
    await page.getByRole('button',{name:'第 1 次修改 · 生图未完成',exact:true}).click();
    await expect(panel.locator('[aria-label=画师状态]').getByText('生图未完成',{exact:true})).toBeVisible();
    await expect(panel.getByText('尚未提交新稿')).toBeVisible();
    await expect(filesFor(panel)).not.toContainText('返修中断');
    await disclosure.click();
    await expect(history.getByText('恢复足球轮廓')).toBeVisible();
    await disclosure.click();
    await expect(panel.locator('[aria-label=画师状态]').getByText(/还不能确定/)).toBeVisible();
    await checkResult(panel,'已退回',item.drafts[0]);
    Object.assign(item, { status: 'review', version: 5, effectUrl: '/fixture/revised.jpg', psdUrl: '/fixture/revised.psd' });
    addDraft(item,'worker');
    await page.keyboard.press('Escape');
    await expect(panel).toHaveCount(0);
    await expect(page).toHaveURL(reviewListUrl);
    await page.reload();
    await page.getByRole('button',{name:/^审核(交付|修改)稿$/}).click();
    await expect(approve).toBeEnabled();
    await compare.getByLabel('对照来源').selectOption({label:'已退回 · V1'});
    await expect(panes.first()).toHaveAttribute('src','/fixture/effect.jpg');
    await expect(panes.last()).toHaveAttribute('src','/fixture/revised.jpg');
    await compare.getByLabel('对照来源').selectOption({label:'订单原照'});
    await expect(panes.first()).toHaveAttribute('src','/fixture/source.jpg');
    await disclosure.click();
    await expect(versions.getByRole('listitem')).toHaveCount(4);
    const first = versions.getByRole('listitem').filter({has:page.getByText('初稿',{exact:true})});
    await expect(first.locator('[data-vip="true"]').getByText(item.artist.name,{exact:true})).toBeVisible();
    await expect(first.locator('p').filter({hasText:'返稿'})).toContainText(/山雀\s*·\s*返稿/);
    await checkFileReport(first,1);
    await first.getByRole('button',{name:'查看大图'}).click();
    const initialPreview = page.getByRole('dialog',{name:'已退回 · V1 · 初稿预览'});
    await expect(initialPreview.getByRole('img')).toHaveAttribute('src','/fixture/effect.jpg');
    await initialPreview.getByRole('button',{name:'放大'}).click();
    await page.keyboard.press('Escape');
    await expect(approve).toBeEnabled();
    await expect(panel.getByRole('img',{name:'独立效果图',exact:true})).toHaveAttribute('src','/fixture/revised.jpg');
    await first.getByRole('button',{name:'PSD 图层',exact:true}).click();
    await layer.click();
    await expect(psdImages.first()).toHaveAttribute('src',/version=5&layer=0/);
    await expect(psdImages.last()).toHaveAttribute('src', /version=1&layer=2/);
    await expect(mismatch).toHaveCount(0);
    await expect(groupHint).toHaveCount(0);
    await psdSource.selectOption({label:'当前客户模板'});
    await expect(psdImages.first()).toHaveAttribute('src',/version=5&template=custom&layer=0/);
    await expect(groupHint).toHaveText('客户模板有 2 组未匹配');
    const paths = psdDialog.getByRole('list',{name:'V1 未匹配的模板分组'});
    await expect(paths).toBeHidden();
    await groupHint.click();
    await expect(paths.getByRole('listitem')).toHaveText(['印花 › 镜头区','印花 › 镜头区 › 文字']);
    await expect(psdImages.last()).toHaveAttribute('src', /version=1&layer=2/);
    assert.ok(await psdDialog.evaluate(el=>el.scrollWidth<=el.clientWidth+1));
    await page.screenshot({path:output + '/template-groups-' + width + '.png'});
    await psdSource.selectOption({label:'订单原照'});
    await expect(groupHint).toHaveCount(0);
    await closePsd.click();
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
    Object.assign(item, { version: 9, effectUrl:'/fixture/replaced.jpg', psdUrl:'/fixture/replaced.psd', templateKind:'preset',
      checks:{psdReplaced:true,width:1200,height:2400,visualPassed:true} });
    addDraft(item,'replacement',2);
    await page.reload();
    await reportButton(filesFor(panel)).click();
    const replacedReport=page.getByRole('dialog',{name:'文件核验详情 · V9',exact:true});
    await expect(replacedReport).toContainText('已替换，图层和制版效果待复核');
    await expect(replacedReport).toContainText('画面尺寸');
    await expect(replacedReport).toContainText('画面自检');
    await expect(replacedReport).not.toContainText(/白墨通道|套版|Photoshop 复检/);
    await page.keyboard.press('Escape');
    await disclosure.click();
    const revised = versions.getByRole('listitem').filter({has:page.getByText('第 1 次修改',{exact:true})});
    await revised.getByRole('button',{name:'查看大图'}).click();
    const revisedPreview = page.getByRole('dialog',{name:'已替换 · V5 · 第 1 次修改预览'});
    await expect(revisedPreview.getByRole('img')).toHaveAttribute('src','/fixture/revised.jpg');
    await revisedPreview.getByRole('button',{name:'关闭截图预览'}).click();
    await expect(panel.getByRole('img',{name:'独立效果图',exact:true})).toHaveAttribute('src','/fixture/replaced.jpg');
    await revised.getByRole('button',{name:'PSD 图层',exact:true}).click();
    await layers.getByRole('button',{name:/^彩绘/}).click();
    await expect(psdImages.first()).toHaveAttribute('src',/version=9&layer=0/);
    await expect(psdImages.last()).toHaveAttribute('src',/version=5&layer=1/);
    await psdSource.selectOption({label:'当前通用模板'});
    await expect(psdImages.first()).toHaveAttribute('src',/version=9&template=preset&layer=0/);
    await expect(groupHint).toHaveCount(0);
    await closePsd.click();
    await approve.click();
    await panel.getByLabel('交付版本').selectOption(String(item.drafts[0].version));
    await expect(panel.getByRole('img',{name:'初稿交付预览'})).toHaveAttribute('src','/fixture/effect.jpg');
    await panel.getByRole('button',{name:`确认交付 · V${item.drafts[0].version}`,exact:true}).click();
    await expect(panel.getByRole('status')).toHaveText('稿件已交付，等待买家确认。');
    await expect(panel.getByRole('status')).toBeInViewport({ratio:0.99});
    assert.equal(sent.at(-1).selectedVersion,item.drafts[0].version);
    await checkResult(panel,'已交付',item.drafts[0]);
    await page.keyboard.press('Escape');
    await expect(panel).toHaveCount(0);

    const intervene = page.getByRole('button', { name:'PSD 制作中断', exact:true });
    await intervene.click();
    await expect(panel.locator('[aria-label=画师状态]').getByText('PSD 制作中断')).toBeVisible();
    await expect(panel.getByRole('article',{name:'审稿详情'}).locator('header')).toContainText('尚未交稿');
    await expect(compare.getByRole('img',{name:'独立效果图',exact:true})).toHaveCount(0);
    await expect(reportButton(filesFor(panel))).toHaveCount(0);
    await expect(panel.getByRole('form', { name: '画师对话' })).toBeVisible();
    const inline = panel.getByRole('region',{name:'审稿与返修'});
    await expect(inline.getByRole('button',{name:/退回自查/})).toHaveCount(0);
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
    await checkReviewDialog(panel);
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
    await checkReviewDialog(panel);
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
    await expect(panel.locator('[aria-label=画师状态]')).toContainText('等待画师接手');
    assert.equal(sent.at(-1).action,'revise');
    assert.equal(sent.at(-1).note,'保持分层，重新输出 2K。');
    await page.goto(new URL('/dispatch?view=hall&panel=reviews&job=expired', origin).href);
    await expect(panel.getByText('找不到这张稿件。')).toBeVisible();
    await expect(panel.getByRole('article', { name:'审稿详情' })).toHaveCount(0);
    Object.assign(failed,{imageOnly:true,version:12,status:'intervention',orderStatus:'completed',round:1,checks:{flatStage:'preview'},drafts:[],effectUrl:null,psdUrl:null});
    await page.goto(new URL('/dispatch?view=hall&panel=reviews&job=b',origin).href);
    await panel.getByRole('button',{name:'手工替换文件'}).click();
    await expect(panel.getByLabel('PSD 文件',{exact:true})).toHaveCount(0);
    await panel.getByLabel('效果图文件').evaluate(input=>{
      const dataTransfer=new DataTransfer();
      dataTransfer.items.add(new File(['8BPS fixture'],'不应提交.psd'));
      input.dispatchEvent(new DragEvent('drop',{dataTransfer,bubbles:true,cancelable:true}));
    });
    await expect(panel.getByRole('alert')).toContainText('无需 PSD');
    await expect(panel.getByRole('button',{name:'保存为新版本'})).toBeDisabled();
    await panel.getByLabel('效果图文件').setInputFiles({ name:'effect.jpg', mimeType:'image/jpeg', buffer:await readFile(photo) });
    await page.route('**/fixture/effect.jpg',route=>route.abort('failed'),{times:1});
    await panel.getByRole('button',{name:'保存为新版本'}).click();
    await expect(approve).toBeDisabled();
    await compare.getByRole('button',{name:'加载失败，点击重试'}).click();
    await approve.click();
    await expect(reportButton(filesFor(panel))).toHaveCount(0);
    await expect(panel.getByRole('button',{name:'PSD 图层',exact:true})).toHaveCount(0);
    await panel.getByRole('button',{name:'确认交付 · V13'}).click();
    await expect(panel.getByRole('status')).toHaveText('修改稿已交付，买家可直接下载。');
    await expect(panel.getByRole('status')).toBeInViewport({ratio:0.99});
    assert.equal(sent.at(-1).selectedVersion,13);
    assert.deepEqual(errors, []);
    await context.close();
  }
  for (const account of [reviewer,{id:'art-user',username:'原画师',isDesigner:true}]) {
    const context = await browser.newContext({viewport:{width:920,height:800},serviceWorkers:'block'});
    const page = await context.newPage();
    const {items:[item],sent,errors} = await createFixtures(context,page,account);
    if (account.isAdmin) {
      await page.goto(new URL('/dispatch?view=mine',origin).href);
      await expect(page.getByRole('button',{name:'发布需求'})).toBeVisible();
      await expect(page.getByRole('link',{name:'审核工作台'})).toHaveCount(0);
      await page.getByRole('button',{name:/打开个人菜单/}).click();
      await expect(page.getByRole('menuitem',{name:'审核工作台'})).toBeVisible();
      await expect(page.getByRole('menuitem',{name:'浏览器插件'})).toHaveCount(0);
      await page.goto(new URL('/dispatch?view=hall&order=order-a',origin).href);
      await expect(page).toHaveURL(new URL('/dispatch?view=hall&order=order-a',origin).href);
      const details = page.getByRole('dialog',{name:item.title});
      await details.getByRole('button',{name:'审核记录'}).click();
      await expect(page.getByRole('button',{name:'选择交付版本'})).toBeEnabled();
      await page.keyboard.press('Escape');
      await expect(details).toBeVisible();
      await details.getByRole('button',{name:'关闭订单详情'}).click();
      await expect(page.getByRole('button',{name:'接单设置'})).toHaveCount(0);
      await page.getByRole('button',{name:/打开个人菜单/}).click();
      await expect(page.getByRole('menu',{name:'个人菜单'})).toBeVisible();
      await expect(page.getByRole('menuitem',{name:/我接的单|我的派单/})).toHaveCount(0);
      await expect(page.getByRole('menuitem',{name:'审核工作台'})).toHaveCount(0);
      await page.keyboard.press('Escape');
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
      for(const [state,label,action] of [['queued','等待画师返修','查看制作进度'],['failed','生图未完成','查看中断原因'],['review','修改稿待审核','处理工单']]) {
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
      await expect(page).toHaveURL(new URL('/dispatch?view=hall&order=order-a',origin).href);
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
      const feedback={version:3,note:'底部线条太粗，请改细。'};
      const original='请恢复左侧蓝色边缘';
      Object.assign(item,{imageOnly:true,manualRevision:'queued',version:5,artistBrief:{feedback,effectUrl:'/fixture/effect.jpg',note:original+'\n'+feedback.note}});
      await page.setViewportSize({width:390,height:844});
      await page.reload();
      await expect(task.getByText('V3 已退回',{exact:true})).toBeVisible();
      await expect(task.getByText(original,{exact:true})).toBeVisible();
      await expect(task.getByText(feedback.note,{exact:true})).toBeVisible();
      await task.getByRole('button',{name:'查看大图'}).click();
      await expect(page.getByRole('dialog',{name:'已退回 · V3 效果图预览'})).toBeVisible();
      await page.keyboard.press('Escape');
      item.artistBrief.note+='\n左上角的线不用调整。';
      await page.reload();
      await expect(task.getByText('左上角的线不用调整。',{exact:false})).toBeVisible();
      await expect(task.getByText('完整制作要求',{exact:true})).toBeVisible();
      await task.getByLabel('效果图文件').setInputFiles({name:'effect.jpg',mimeType:'image/jpeg',buffer:await readFile(photo)});
      await expect(task.getByLabel('PSD 文件')).toHaveCount(0);
      await task.getByRole('button',{name:'提交稿件审核'}).click();
      await expect(task.getByText('稿件已提交，等待审核。')).toBeVisible();
      assert.deepEqual(sent,[{action:'manualDraft'},{action:'manualDraft'}]);
    }
    assert.deepEqual(errors,[]);
    await context.close();
  }
  console.log('PASS',widths,'hall review dialog, deep links, layer selection, annotated ticket, re-review, replacement and retry (mock APIs)');
}

async function checkArtistReply(browser, width) {
  const context = await browser.newContext({viewport:{width,height:844},serviceWorkers:'block'});
  try {
    const page = await context.newPage();
    const {items,errors}=await createFixtures(context,page);
    const [job]=items;
    Object.assign(job,{status:'intervention',orderStatus:'in_progress',mode:'automation',round:1,
      title:'手机壳图案修改',reason:'请确认颜色',issue:{nextStep:'请确认颜色',images:[]}});
    let artist=true, buyer=false;
    await page.route('**/api/dispatch/orders?*',route=>{
      const filter=new URL(route.request().url()).searchParams.get('status');
      const pending=artist||buyer;
      const row={id:job.orderId,title:job.title,orderNumber:job.orderNumber,userId:'buyer',buyerName:'测试买家',
        material:'通用',designerUserId:'art-user',designerName:'测试画师',hollow:true,
        status:'in_progress',deliveryHours:24,createdAt:new Date().toISOString(),sourceImageUrl:job.sourceImageUrl,
        needsBuyerReply:buyer,artworkReview:{id:job.jobId,round:1,status:artist?'failed':'processing',awaitingReply:artist}};
      return route.fulfill({json:{success:true,data:filter==='reply'&&!pending?[]:[row],counts:{all:1,producing:1,reply:Number(pending),intervention:0}}});
    });
    await page.goto(new URL('/dispatch?view=hall&status=producing',origin).href);
    const button=name=>page.getByRole('button',{name,exact:true});
    await expect(button('第 1 次修改 · 待回复画师')).toBeVisible();
    await page.locator('main article img').first().evaluate(image=>image.decode());
    await page.screenshot({path:`${output}/producing-reply-${width}.png`});
    await button('待回复 1').click();
    await expect(button('回复画师')).toBeVisible();
    await expect(button('回复买家')).toHaveCount(0);
    await page.locator('main article img').first().evaluate(image=>image.decode());
    await page.screenshot({path:`${output}/reply-${width}.png`});
    await button('回复画师').click();
    await expect(page.getByRole('form',{name:'画师对话'})).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog')).toHaveCount(0);
    buyer=true;
    await page.reload();
    await expect(button('待回复 1')).toBeVisible();
    await expect(button('回复买家')).toBeVisible();
    await expect(button('回复画师')).toBeVisible();
    await page.locator('article time').first().click();
    await expect(page.getByRole('form',{name:'画师对话'})).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog')).toHaveCount(0);
    artist=false;
    await page.reload();
    await expect(button('回复买家')).toBeVisible();
    await expect(button('回复画师')).toHaveCount(0);
    buyer=false;
    await page.reload();
    await expect(button('待回复')).toHaveAttribute('data-active','false');
    await expect(page.locator('main article')).toHaveCount(0);
    assert.deepEqual(errors,[]);
    console.log('PASS',width,'artist and buyer reply actions');
  } finally { await context.close(); }
}

const browser = await chromium.launch();
try {
  if (process.argv[2]==='--artist-reply') for (const width of [390,1280]) await checkArtistReply(browser,width);
  else if (process.env.QUEUE_ONLY) for (const width of [1110,390]) await checkReviewQueue(browser,width);
  else if (process.argv[2]==='--mobile-workspace') await checkWorkspace(browser,[390]);
  else await checkReviews(browser);
} finally { await browser.close(); }
