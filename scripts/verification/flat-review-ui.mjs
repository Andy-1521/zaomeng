import {readFile,mkdir} from 'node:fs/promises';
import {spawnSync} from 'node:child_process';
const fixture=(await readFile('scripts/verification/dispatch-reviews-ui.mjs','utf8')).split('const browser = await chromium.launch();')[0];
const run=async()=>{
  const out=process.env.SCREENSHOT_DIR || '.cache/flat-review-ui';
  await mkdir(out,{recursive:true});
  const browser=await chromium.launch();
  try {for(const width of [1080,390]){
    const ctx=await browser.newContext({viewport:{width,height:900},serviceWorkers:'block'});
    const page=await ctx.newPage();const {items,sent,errors}=await createFixtures(ctx,page);const [item]=items;
    items.push({...item,jobId:'c',orderId:'order-c',title:'待审画稿',orderNumber:'K2803'});
    item.mode='automation';item.orderStatus='in_progress';item.title='遮挡图案补全 · 流程验收';
    item.status='intervention';item.reason='纸卡遮挡身体和底部文字';item.issue={nextStep:'请审核员向买家补取清晰照片',images:[{name:'纸卡遮挡的位置',url:'/fixture/annotation.jpg'}]};
    await page.goto(new URL(orderQuery,origin).href);
    const colors=new Set();
    for(const name of ['PSD 制作中断','待回复画师','待审核']){
      const control=page.getByRole('button',{name,exact:true});await expect(control).toBeVisible();
      colors.add(await control.evaluate(el=>getComputedStyle(el).color));
    }
    assert.equal(colors.size,3);await page.screenshot({path:`${out}/大厅-${width}.png`});
    await page.getByRole('button',{name:'PSD 制作中断',exact:true}).click();
    await expect(page.getByLabel('画师状态').getByText(/请画师检查分层文件/)).toBeVisible();
    await expect(page.getByText(/请画师检查分层文件/)).toHaveCount(1);
    await page.screenshot({path:`${out}/制版中断-${width}.png`});
    await page.keyboard.press('Escape');
    await page.getByRole('button',{name:'待回复画师',exact:true}).click();
    const dialog=page.getByRole('dialog',{name:'彩绘审稿'});const form=dialog.getByRole('form',{name:'画师对话'});
    const contact=page.getByRole('dialog').last();
    const legacyWarning='首稿局部核对记录缺失或与成稿不符，请运行 flat_check.py 补齐同部位对照。';
    const currentWarning='首稿缺少有效的局部对照，请对照原照核对成稿细节。';
    const scriptInstruction='请先执行 python flat_check.py 再提交；';
    const businessText='待核：首稿缺少有效的局部对照，能否补拍底部文字？';
    async function checkBuyerQuotes(text,source,index) {
      await dialog.getByRole('button',{name:'联系买家'}).click();
      await expect(contact.getByRole('textbox')).toBeEditable();
      const quote=contact.getByRole('button',{name:/^引用 /});
      await expect(quote).toHaveCount(text ? 1 : 0);
      if (text) await expect(quote).toHaveAccessibleName('引用 '+text);
      if (source) {
        // Stop before upload. Filtering internal notes must not renumber attached images.
        await page.route('**/dispatch-reviews/contact-image?*',route=>route.fulfill({status:404,json:{message:'夹具未提供附件'}}),{times:1});
        const request=page.waitForRequest(req=>req.url().includes('/dispatch-reviews/contact-image?'));
        await quote.click();
        const params=new URL((await request).url()).searchParams;
        assert.equal(params.get('source'),source);assert.equal(params.get('index'),String(index));
        await expect(contact.getByText('夹具未提供附件',{exact:true})).toBeVisible();
      }
      await page.keyboard.press('Escape');
    }
    const originalIssue=item.issue;
    item.issue={nextStep:scriptInstruction,images:[{name:' 待核：'+currentWarning.slice(0,-1)+'！  ',url:'/fixture/crop.jpg'},
      {name:scriptInstruction,url:'/fixture/check.jpg'},...originalIssue.images]};
    await page.reload();await checkBuyerQuotes(originalIssue.images[0].name,'issue',2);
    for (const nextStep of [scriptInstruction,'待核对: '+currentWarning.slice(0,-1),businessText]) {
      item.issue={nextStep,images:[]};
      await page.reload();await checkBuyerQuotes(nextStep===businessText ? businessText : null);
    }
    item.issue=originalIssue;await page.reload();
    const resume=dialog.getByRole('button',{name:'保留确认稿，重试分层'});
    await expect(resume).toHaveCount(0);
    const retryQuestion=dialog.getByRole('button',{name:'不补充，按原要求重试'});
    await expect(retryQuestion).toHaveCount(0);
    const beforeRetry={singleReview:undefined,checks:undefined,...item};
    Object.assign(item,{singleReview:true,drafts:[],currentDraftVersion:null,checks:{flatStage:'preview'},version:5});
    for (const blocked of [{replyUntil:new Date(Date.now()+60000).toISOString()},{latestBuyerMessageId:'new'},
      {failureHistory:[{version:2,action:'retry',issue:item.issue,reason:item.reason}]}]) {
      Object.assign(item,blocked);await page.reload();await expect(dialog).toBeVisible();
      await expect(retryQuestion).toHaveCount(0);
      for(const key of Object.keys(blocked)) delete item[key];
    }
    await page.reload();await expect(retryQuestion).toBeEnabled();
    page.once('dialog',d=>d.dismiss());await retryQuestion.click();assert.equal(sent.length,0);
    await page.screenshot({path:`${out}/原要求重试-${width}.png`});
    page.once('dialog',d=>d.accept());await retryQuestion.click();
    await expect(dialog.getByText('已重新加入制作队列。')).toBeVisible();
    assert.deepEqual(sent.splice(0),[{action:'retry',jobId:item.jobId,version:5}]);
    Object.assign(item,beforeRetry);await page.reload();
    const note=form.getByRole('textbox',{name:'修改要求'});
    const complete=form.getByRole('button',{name:'补齐遮挡和四边'});
    await expect(form.getByRole('button',{name:/改为实底|恢复镂空/})).toHaveCount(0);
    await note.fill('整单恢复镂空。');
    await complete.click();
    await expect(form.getByText('本轮镂空',{exact:true})).toBeVisible();
    await note.fill('这单文字不要镂空。');
    await complete.click();
    await expect(form.getByText('当前镂空',{exact:true})).toBeVisible();
    await note.fill('整单不要镂空。');
    await complete.click();
    await expect(complete).toBeDisabled();
    await expect(form.getByText('本轮实底',{exact:true})).toBeVisible();
    const combined=await note.inputValue();
    assert.ok(combined.startsWith('整单不要镂空。\n按原图笔触'));
    await note.fill(combined+'\n整单恢复镂空。');
    await form.getByRole('button',{name:'回复并继续制作'}).click();
    await expect(form.getByRole('alert')).toContainText('工艺冲突');assert.equal(sent.length,0);
    const solidText='把原图的绿色底铺满整张，别再留透明区域。';
    await note.fill(solidText);
    await complete.click();
    await expect(form.getByText('本轮实底',{exact:true})).toBeVisible();
    const text=await note.inputValue();assert.ok(text.startsWith(solidText+'\n按原图笔触'));assert.doesNotMatch(text,/镂空|实底/);
    await expect(form.getByRole('alert')).toHaveCount(0);assert.equal(sent.length,0);
    await expect.poll(()=>note.evaluate(el=>el.scrollHeight-el.clientHeight-el.scrollTop)).toBeLessThan(2);
    await form.scrollIntoViewIfNeeded();await page.screenshot({path:`${out}/推荐先补全-${width}.png`});
    await form.getByRole('button',{name:'向买家要清晰图'}).click();
    await expect(contact.getByRole('textbox')).toHaveValue(/方便补充/);
    await page.screenshot({path:`${out}/备选联系买家-${width}.png`});await page.keyboard.press('Escape');
    await form.getByRole('button',{name:'回复并继续制作'}).click();
    await expect.poll(()=>sent.length).toBe(1);assert.equal(sent[0].action,'revise');assert.equal(sent[0].note.replaceAll('\r\n','\n'),text);
    const artist=dialog.getByLabel('画师状态');
    const contactAt=new Date().toISOString();
    const oldQueue={contactAt:'2026-01-01T00:00:00Z',stale:true};
    // Old review responses may carry a heartbeat for a different task or the shared queue.
    item.issue=null;
    for(const queue of [oldQueue,{contactAt:null,stale:false},{contactAt,stale:false}]){
      item.queue=queue;
      await page.reload();
      await expect(artist).toContainText('等待画师接手');
      await expect(artist).not.toContainText(/最近联系|画师在线|首次连接|未收到画师联系/);
    }
    item.queue=null;
    item.originalHollow=true;item.hollow=false;
    item.status='review';item.psdUrl=null;item.currentDraftVersion=item.version;item.checks={flatStage:'preview',revisionHollow:false,requiresVisualAttention:true,revisionRegions:3};
    item.drafts=[{version:item.version,label:'画面稿',round:0,fileVersion:1,source:'worker',status:'review',checks:item.checks,effectUrl:'/fixture/effect.jpg',comparisonUrl:'/fixture/comparison.jpg',psdUrl:null,reviewPoints:[{text:'身体遮挡处已补绘，待确认',url:'/fixture/annotation.jpg'}]}];
    item.issue=null;item.effectUrl='/fixture/effect.jpg';
    for(const text of ['小标原文不清','侧边字形不明','网格间距','底色','白墨分区'])item.drafts[0].reviewPoints.push({text});
    const previewChecks=item.checks;
    const longReview='对照：dice.png 的底面推补三点。实拍被遮挡的点数按相邻位置推补，范围见estimated.jpg。'+ '保留线条和原字形。；'.repeat(16)+'末尾 L 已核对。';
    item.imageOnly=true;
    item.drafts[0].checks=item.checks={width:2592,height:5640,hollow:false,templateApplied:false,templateName:'无关模板',
      photoshopReopened:false,layers:['旧样'],visualPassed:true,visualReview:longReview,
      buyerReview:['米白色铺满四角，实底没有透明像素。','小牌周围的细线保持原宽。']};
    await page.reload();
    const openReport=dialog.getByRole('region',{name:'文件核验'}).getByRole('button',{name:'文件核验详情'});
    await openReport.click();
    const report=page.getByRole('dialog',{name:`文件核验详情 · V${item.version}`});
    await expect(report).toContainText('2592 × 5640 px');
    await expect(report).not.toContainText(/套版|模板|图层|Photoshop|白墨通道/);
    await expect(report.getByText('已通过',{exact:true})).toBeVisible();
    await expect(report.locator('dd').filter({hasText:'实拍被遮挡的点数按相邻位置推补。'})).toBeVisible();
    await expect(report.getByText(/末尾 L 已核对/)).toBeHidden();
    await page.screenshot({path:`${out}/仅图核验-${width}.png`});
    await report.getByText('买家要求核对 · 2 项',{exact:true}).click();
    await expect(report.getByRole('listitem').last()).toHaveText('小牌周围的细线保持原宽。');
    await report.getByText('自检原文',{exact:true}).click();
    await expect(report.getByText(/末尾 L 已核对/)).toBeVisible();
    await expect(report.locator('p').filter({hasText:'实拍被遮挡的点数'})).toBeVisible();
    await expect(report).not.toContainText('。；');
    assert.ok(await report.evaluate(el=>el.scrollWidth<=el.clientWidth+1));
    await page.keyboard.press('Escape');await expect(openReport).toBeFocused();
    const originalPoints=item.drafts[0].reviewPoints;
    const proofAdvice='局部对照未通过核验，请对照原照检查成稿细节。';
    const explanation='画师说明（非核验结论）';
    const businessPoint={text:businessText,url:'/fixture/annotation.jpg'};
    item.drafts[0].reviewPoints=[{text:legacyWarning}];
    const estimate='镜头遮挡处按同款补形，衣服字迹为估描';
    item.drafts[0].checks=item.checks={visualPassed:false,requiresVisualAttention:true,
      visualReview:`交稿前复审通过。${estimate}，见 evidence.png。`};
    if(width===1080) await page.setViewportSize({width:773,height:748});
    await page.reload();
    const proofOnly=dialog.getByText(proofAdvice,{exact:true}).filter({visible:true});
    await expect(proofOnly).toBeVisible();
    await expect(dialog.getByText(/交稿前复审通过/).filter({visible:true})).toHaveCount(0);
    if(width===1080) {
      const image=dialog.getByRole('img',{name:'独立效果图',exact:true});
      await expect.poll(()=>image.evaluate(el=>el.parentElement.clientHeight)).toBeGreaterThan(220);
    }
    await page.screenshot({path:`${out}/单条核验-${width===1080?773:width}.png`});
    await proofOnly.click();
    await expect(dialog.getByText(explanation,{exact:true}).filter({visible:true})).toBeVisible();
    await proofOnly.click();
    await openReport.click();
    await expect(report.locator('dd').filter({hasText:estimate})).toHaveText(estimate+'。');
    await expect(report.locator('dl')).not.toContainText(/复审通过|evidence\.png/);
    await page.keyboard.press('Escape');
    if(width===1080) await page.setViewportSize({width,height:900});
    for (const [warning,extra] of [
      [legacyWarning,longReview],[currentWarning,''],
    ]) {
      item.drafts[0].reviewPoints=[{text:warning},businessPoint];
      item.drafts[0].checks=item.checks={visualPassed:false,requiresVisualAttention:true,
        visualReview:'交稿前复审通过，保留现稿与返修坐标。推补参考：internal.png。'+extra};
      await page.reload();
      const advice=dialog.getByText(proofAdvice,{exact:true}).filter({visible:true});
      await expect(advice).toBeVisible();
      await expect(dialog).not.toContainText('flat_check.py');
      await expect(dialog.getByText(businessPoint.text,{exact:true}).filter({visible:true})).toBeVisible();
      const history=dialog.locator('summary').filter({hasText:'审核记录'});
      await history.click();
      await expect(dialog.getByRole('list',{name:'审稿时间线'}).getByText(proofAdvice,{exact:true})).toBeVisible();
      await history.click();
      await openReport.click();
      await expect(report.getByText(proofAdvice,{exact:true})).toBeVisible();
      await expect(report.locator('dl')).not.toContainText(/复审通过|internal\.png|flat_check\.py/);
      await expect(report.getByText(/交稿前复审通过/)).toBeHidden();
      await page.screenshot({path:`${out}/局部对照-${extra?'旧稿':'新稿'}-${width}.png`});
      await report.getByText(explanation,{exact:true}).click();
      await expect(report.getByText(/交稿前复审通过/)).toBeVisible();
      await page.keyboard.press('Escape');
      await checkBuyerQuotes(businessText,'draft',1);
    }
    item.drafts[0].reviewPoints=[{text:'待核：'+legacyWarning.slice(0,-1)+'… '},
      {text:'待确认: '+currentWarning.slice(0,-1)},{text:scriptInstruction},businessPoint];
    await page.reload();await checkBuyerQuotes(businessText,'draft',3);
    item.drafts[0].reviewPoints=originalPoints;
    item.imageOnly=false;item.drafts[0].checks=item.checks=previewChecks;
    await page.reload();await expect(dialog).toBeVisible();
    await expect(dialog.getByText('待审效果图',{exact:true})).toBeVisible();
    const reviewArea=dialog.getByRole('region',{name:'彩绘审稿'});
    const pixelView=dialog.getByRole('button',{name:'成稿原始像素'});
    await pixelView.click();
    await dialog.getByRole('button',{name:'适应画面'}).click();
    await expect.poll(()=>reviewArea.evaluate(el=>el.scrollHeight-el.clientHeight),
      {message:'收起审核记录和退改表单后不应有多余滚动',timeout:2000}).toBeLessThan(2);
    const result = dialog.getByRole('region',{name:'原图与成稿对比'}).locator('figure').last().locator('figcaption');
    await expect(result).toContainText(`最新待审 · V${item.version} · 实底`);
    const orderDetails = dialog.getByRole('button',{name:'订单详情',exact:true});
    const information = dialog.getByRole('region',{name:'审稿订单信息'});
    await orderDetails.click();
    await expect(information).toContainText('实底（下单时为镂空）');
    await orderDetails.click();
    await expect(information).toBeHidden();
    const proposal=dialog.getByRole('note',{name:'画师工艺判断'});
    await expect(proposal).toHaveCount(0);
    await dialog.getByRole('group',{name:'独立效果图操作'}).locator('[data-file-action="view"]').click();
    await expect(page.getByRole('dialog',{name:`最新待审 · V${item.version} · 实底预览`})).toBeVisible();
    await expect(page.getByRole('group',{name:'预览底色'})).toHaveCount(0);
    await page.keyboard.press('Escape');
    const changes=dialog.getByRole('button',{name:'对照改动 · 3 处'});
    await changes.click();
    await expect(page.getByRole('dialog',{name:`最新待审 · V${item.version} · 实底 · 上版、本版和改动位置预览`})).toBeVisible();
    await page.keyboard.press('Escape');
    const more=dialog.getByText('另有 4 处待核对').filter({visible:true});await expect(more).toBeVisible();
    for(const label of ['小标原文不清','侧边字形不明'])await expect(dialog.getByText(label,{exact:true}).filter({visible:true})).toBeVisible();
    const grid=dialog.getByText('网格间距',{exact:true}).filter({visible:true});
    await expect(grid).toHaveCount(0);
    await more.click();await expect(grid).toBeVisible();
    await expect(dialog.getByText('白墨分区',{exact:true}).filter({visible:true})).toBeVisible();
    await more.click();await expect(grid).toHaveCount(0);
    const approve=dialog.getByRole('button',{name:'确认画面，开始 PSD 分层'});
    for(const proposedHollow of [true,false]){
      const finish=proposedHollow?'镂空':'实底';
      const finishBasis=proposedHollow?'原图底色去掉，整张只留图案。':solidText;
      item.originalHollow=item.hollow=!proposedHollow;
      item.drafts[0].checks=item.checks={...item.checks,revisionHollow:item.hollow,proposedHollow,finishBasis};
      await page.reload();
      await dialog.getByRole('button',{name:'退回修改',exact:true}).click();
      await expect(form.getByText(item.hollow?'当前镂空':'当前实底',{exact:true})).toBeVisible();
      await dialog.getByRole('button',{name:'收起修改',exact:true}).click();
      await expect(proposal).toContainText(`画师理解为「${finish}」`);
      await expect(proposal).toContainText(finishBasis);
      await expect(approve).toHaveAccessibleDescription(new RegExp(`确认画面后将按${finish}进行 PSD 分层`));
      await expect(result).toContainText(`最新待审 · V${item.version} · ${finish}`);
      await dialog.getByRole('group',{name:'独立效果图操作'}).locator('[data-file-action="view"]').click();
      const current=page.getByRole('dialog',{name:`最新待审 · V${item.version} · ${finish}预览`});
      await expect(current).toBeVisible();
      await expect(current.getByRole('group',{name:'预览底色'})).toHaveCount(proposedHollow?1:0);
      await page.keyboard.press('Escape');
      const history=dialog.locator('summary').filter({hasText:'审核记录'});
      await history.click();
      const draft=dialog.getByRole('list',{name:'审稿时间线'}).getByRole('listitem').filter({hasText:`画面稿 · 画面预审 · ${finish}`});
      await draft.getByRole('button',{name:'查看大图'}).click();
      const past=page.getByRole('dialog',{name:`当前待审 · V${item.version} · 画面稿预览`});
      await expect(past).toBeVisible();
      await expect(past.getByRole('group',{name:'预览底色'})).toHaveCount(proposedHollow?1:0);
      await page.keyboard.press('Escape');await history.click();
      await approve.scrollIntoViewIfNeeded();await expect(proposal).toBeInViewport();assert.equal(sent.length,1);
      await page.screenshot({path:`${out}/画师判断-${finish}-${width}.png`});
    }
    await expect(dialog.getByRole('button',{name:'选择交付版本',exact:true})).toHaveCount(0);
    await expect(dialog.getByRole('link',{name:'下载 PSD',exact:true})).toHaveCount(0);
    const first={id:'buyer1',role:'buyer',sender:{name:'买家'},createdAt:new Date().toISOString(),attachments:[],beforeDelivery:true,reviewNote:true,text:'底部文字保留。'};
    const latest={...first,id:'buyer2',text:solidText};
    const staff={...first,id:'staff',role:'admin',sender:{name:'客服'},reviewNote:false,text:'收到，我再核对一遍。'};
    const messages=[first,latest,staff];
    item.latestBuyerMessageId=latest.id;
    await page.route('**/api/dispatch/orders/order-a/revision?review=1',route=>{
      assert.equal(route.request().method(),'GET');
      return route.fulfill({json:{success:true,data:{messages,canSend:true,canHandle:false,
        timeline:messages.map(({id})=>({kind:'message',id,version:null}))}}});
    });
    await page.reload();
    const notes=dialog.getByRole('region',{name:'本轮买家要求'});
    await expect(notes).toContainText(first.text);
    await expect(notes).toContainText(latest.text);
    await expect(notes).not.toContainText(staff.text);
    await expect(approve).toBeEnabled();
    await page.screenshot({path:`${out}/先审画面-${width}.png`});
    const plateVersion=item.version;
    await approve.click();await expect.poll(()=>sent.length).toBe(2);
    assert.deepEqual(sent[1],{action:'plate',jobId:item.jobId,version:plateVersion,buyerMessageId:latest.id});
    const flat = item.drafts[0];
    Object.assign(flat,{status:'approved',flatApprovedAt:new Date().toISOString()});
    flat.checks={...flat.checks,templateApplied:false,templateName:'仅保留在订单中',photoshopReopened:false,whiteInkVerified:true,layers:['旧样']};
    item.currentDraftVersion=null;item.hollow=false;item.checks={flatStage:'approved',revisionHollow:false,proposedHollow:true};
    item.reviewHistory.push({kind:'plate',version:flat.version,note:'画面已确认',createdAt:flat.flatApprovedAt,attachments:[]});
    for(const [status,label] of [['queued','等待 PSD 分层'],['processing','正在制作 PSD'],['review','待审 PSD']]){
      item.status=status;
      item.queue=status==='queued'?oldQueue:null;
      if(status==='review') {
        item.psdUrl='/fixture/design.psd';
        item.checks={...item.checks,photoshopReopened:true,whiteInkVerified:true,templateApplied:true,
          templateName:'双区四组',layers:['上部印花','下部印花','文字','底色']};
        addDraft(item,'worker',2);
      }
      await page.goto(new URL(orderQuery,origin).href);
      const stageButton=page.getByRole('button',{name:new RegExp(`^(第 ${item.round} 次修改 · )?${label}$`)});
      await expect(stageButton).toBeVisible();
      await stageButton.click();
      await expect(dialog.getByText(label,{exact:true})).toBeVisible();
      if (status==='queued') {
        await expect(artist).not.toContainText('最近联系');
        const history=dialog.locator('summary').filter({hasText:'审核记录'});
        await history.click();
        const confirmed=dialog.getByRole('listitem').filter({hasText:`V${flat.version} 画面已确认，进入 PSD 分层`});
        await expect(confirmed).toBeVisible();
        await expect(confirmed).not.toContainText(/待指派|未命名/);
        await history.click();
      }
      await expect(result).toContainText(status==='review' ? `最新待审 · V${item.version}` : `画面已确认 · V${flat.version}`);
      await expect(dialog).not.toContainText('尚未提交新稿');
      await expect(proposal).toHaveCount(0);
      await openReport.click();
      const fileReport=page.getByRole('dialog',{name:`文件核验详情 · V${status==='review'?item.version:flat.version}`,exact:true});
      await expect(fileReport).toBeVisible();
      if(status==='review') {
        for(const text of ['已重新打开','重开后与制版图一致','已匹配模板规格','双区四组','4 个图层或组'])
          await expect(fileReport.getByText(text,{exact:true})).toBeVisible();
        await fileReport.getByText('图层与分组名称').click();
        await expect(fileReport.getByText('上部印花 / 下部印花 / 文字 / 底色')).toBeVisible();
        await page.screenshot({path:`${out}/终稿核验-${width}.png`});
      } else await expect(fileReport).not.toContainText(/套版|模板|图层|Photoshop|白墨通道/);
      await page.keyboard.press('Escape');
      await expect(openReport).toBeFocused();
    }
    await dialog.getByRole('button',{name:'替换 PSD'}).click();
    await expect(dialog.getByLabel('PSD 文件',{exact:true})).toHaveCount(1);
    await expect(dialog.getByLabel('效果图文件',{exact:true})).toHaveCount(0);
    // Interruptions occur before submission. The successful PSD above belongs to a different branch.
    const confirmedHistory=item.reviewHistory;
    Object.assign(item,{drafts:[],currentDraftVersion:null,psdUrl:null,effectUrl:null,comparisonUrl:null,reviewHistory:[]});
    item.status='intervention';item.reason='当前临摹模型不支持该输出模式';item.checks={flatStage:'preview'};
    await page.reload();await expect(dialog.getByText('生图模式不支持',{exact:true})).toBeVisible();
    await expect(dialog.getByRole('button',{name:'手工替换文件'})).toHaveCount(0);
    await expect(dialog.getByText('尚未交稿',{exact:true})).toBeVisible();
    await page.screenshot({path:`${out}/生图中断-${width}.png`});
    item.reason='画师制作进程未完成，Windows 报告系统提交额度不足';
    item.issue={nextStep:'请确认上一轮细节',images:[]};
    item.failureHistory=[
      {version:1,round:0,action:'retry',reason:'Photoshop 暂存盘已满',failedAt:contactAt,handledAt:contactAt},
      {version:2,round:0,action:'revise',reason:'白墨是否避开字尾',issue:{nextStep:'请确认白墨范围',images:[]},failedAt:contactAt,handledAt:contactAt},
    ];
    await page.reload();
    await expect(artist).toContainText('制作电脑内存分配失败');
    await expect(artist).toContainText('虚拟内存');
    await expect(artist).not.toContainText(/Windows 报告|待回复画师|上一轮细节/);
    await expect(dialog.getByRole('button',{name:'自检通过后重试'})).toBeVisible();
    const incidents=dialog.locator('summary').filter({hasText:'审核记录'});
    await expect(incidents).toContainText('2 次中断 · 0 次提审 · 0 次交付');
    await page.screenshot({path:`${out}/制作电脑中断-${width}.png`});
    await incidents.click();
    const timeline=dialog.getByRole('list',{name:'审稿时间线'});
    await expect(timeline.getByRole('listitem').filter({hasText:'第 1 次中断'})).toContainText('暂存盘已满');
    await expect(timeline.getByRole('listitem').filter({hasText:'第 2 次中断'})).toContainText('制作电脑内存分配失败');
    const question=timeline.getByRole('listitem').filter({hasText:'画师提问'});
    await expect(question).toHaveCount(1);
    await expect(question).toContainText('白墨是否避开字尾');
    await expect(question).not.toContainText('次中断');
    await expect(timeline).not.toContainText('请确认上一轮细节');
    await timeline.scrollIntoViewIfNeeded();
    await page.screenshot({path:`${out}/中断次数-${width}.png`});
    await incidents.click();
    delete item.failureHistory;
    Object.assign(item,{drafts:[flat],effectUrl:flat.effectUrl,comparisonUrl:flat.comparisonUrl,reviewHistory:confirmedHistory});
    item.checks={flatStage:'approved'};item.reason='白墨是否避开字尾';item.issue={nextStep:'请确认白墨范围',images:[]};
    await page.reload();await expect(dialog.getByLabel('画师状态').getByText('白墨是否避开字尾',{exact:true})).toBeVisible();
    await expect(dialog.getByText('白墨是否避开字尾',{exact:true})).toHaveCount(1);
    await expect(incidents).not.toContainText('次中断');
    await expect(resume).toHaveCount(0);
    for (const [reason,label] of [
      ['Windows 系统盘 C: 仅余 0.8 GiB，低于 2 GiB 保护线。等待超时，释放空间后按原要求重试制版','系统盘空间不足'],
      ['无法检查 Windows 临时盘，请核对可用空间','临时盘空间无法核实'],
    ]) {
      item.reason=reason;item.issue={nextStep:'请检查制作设备',images:[]};
      await page.reload();await expect(resume).toBeVisible();
      await expect(artist).toContainText(label);
      await expect(artist).not.toContainText(/C:|待回复画师/);
      await expect(result).toContainText(`画面已确认 · V${flat.version}`);
    }
    item.reason='Photoshop 原生组装在第 105 行因暂存盘已满中止';item.issue={nextStep:'请释放暂存空间',images:[]};
    await page.reload();await expect(resume).toBeVisible();
    await expect(dialog.getByLabel('画师状态')).toContainText('Photoshop 暂存盘已满');
    await expect(dialog.getByLabel('画师状态')).not.toContainText('待回复画师');
    await expect(result).toContainText(`画面已确认 · V${flat.version}`);
    await expect(dialog.getByText('画面已确认 · PSD 尚未提交',{exact:true})).toBeVisible();
    await expect(dialog.getByRole('region',{name:'文件核验'}).locator('[data-file-action="layers"],[data-file-action="psd"]')).toHaveCount(0);
    await expect(dialog.getByRole('button',{name:'改要求并重审画面'})).toBeDisabled();
    await resume.scrollIntoViewIfNeeded();await page.screenshot({path:`${out}/原稿续作-${width}.png`});
    const version=item.version;
    await resume.click();await expect.poll(()=>sent.length).toBe(3);
    assert.deepEqual(sent[2],{action:'retry',jobId:item.jobId,version});
    await expect(resume).toHaveCount(0);
    await expect(dialog.getByText('已重新加入制作队列。')).toBeVisible();
    Object.assign(item,{status:'processing',issue:null,reason:null,worker:{contactAt,stage:'photoshop',stale:false,quiet:false}});
    await expect(artist).toContainText('最近联系',{timeout:10000});
    await expect(dialog.getByText('已重新加入制作队列。')).toHaveCount(0);
    assert.deepEqual(errors,[]);assert.ok(await dialog.evaluate(el=>el.scrollWidth<=el.clientWidth+1));
    console.log(width,'recommend/contact/flat-approval PASS');await ctx.close();
  }}finally{await browser.close()}
};
const result=spawnSync(process.execPath,['--input-type=module','-e',fixture+'\nawait ('+run.toString()+')()'],{stdio:'inherit'});
process.exitCode=result.status??1;
