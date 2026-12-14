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
      colors.add(await control.evaluate(el=>getComputedStyle(el).backgroundColor));
    }
    assert.equal(colors.size,3);await page.screenshot({path:`${out}/大厅-${width}.png`});
    await page.getByRole('button',{name:'PSD 制作中断',exact:true}).click();
    await expect(page.getByText(/请画师检查分层文件/)).toBeVisible();
    await page.screenshot({path:`${out}/制版中断-${width}.png`});
    await page.keyboard.press('Escape');
    await page.getByRole('button',{name:'待回复画师',exact:true}).click();
    const dialog=page.getByRole('dialog',{name:'彩绘审稿'});const form=dialog.getByRole('form',{name:'画师对话'});
    const note=form.getByRole('textbox',{name:'修改要求'});await note.fill('保留底纹。');
    await form.getByRole('button',{name:'补齐遮挡和四边'}).click();
    await expect(note).toHaveValue(/^保留底纹。\n按原图笔触/);assert.equal(sent.length,0);
    await form.scrollIntoViewIfNeeded();await page.screenshot({path:`${out}/推荐先补全-${width}.png`});
    await form.getByRole('button',{name:'向买家要清晰图'}).click();
    const contact=page.getByRole('dialog').last();await expect(contact.getByRole('textbox')).toHaveValue(/方便补充/);
    await page.screenshot({path:`${out}/备选联系买家-${width}.png`});await page.keyboard.press('Escape');
    await form.getByRole('button',{name:'回复并继续制作'}).click();
    await expect.poll(()=>sent.length).toBe(1);assert.match(sent[0].note,/等我确认画面后再做 PSD/);
    item.status='review';item.psdUrl=null;item.currentDraftVersion=item.version;item.checks={flatStage:'preview',requiresVisualAttention:true,revisionRegions:3};
    item.drafts=[{version:item.version,label:'画面稿',round:0,fileVersion:1,source:'worker',status:'review',checks:item.checks,effectUrl:'/fixture/effect.jpg',comparisonUrl:'/fixture/comparison.jpg',psdUrl:null,reviewPoints:[{text:'身体遮挡处已补绘，待确认',url:'/fixture/annotation.jpg'}]}];
    item.issue=null;item.effectUrl='/fixture/effect.jpg';
    for(const text of ['小标原文不清','侧边字形不明','网格间距','底色','白墨分区'])item.drafts[0].reviewPoints.push({text});
    await page.reload();await expect(dialog).toBeVisible();
    await expect(dialog.getByText('待审效果图',{exact:true})).toBeVisible();
    const changes=dialog.getByRole('button',{name:'对照改动 · 3 处'});
    await changes.click();
    await expect(page.getByRole('dialog',{name:'上版、本版和改动位置预览'})).toBeVisible();
    await page.keyboard.press('Escape');
    const more=dialog.getByText('另有 4 处待核对').filter({visible:true});await expect(more).toBeVisible();
    for(const label of ['小标原文不清','侧边字形不明'])await expect(dialog.getByText(label,{exact:true}).filter({visible:true})).toBeVisible();
    const grid=dialog.getByText('网格间距',{exact:true}).filter({visible:true});
    await expect(grid).toHaveCount(0);
    await more.click();await expect(grid).toBeVisible();
    await expect(dialog.getByText('白墨分区',{exact:true}).filter({visible:true})).toBeVisible();
    await more.click();await expect(grid).toHaveCount(0);
    const approve=dialog.getByRole('button',{name:'确认画面，开始 PSD 分层'});await approve.scrollIntoViewIfNeeded();
    await expect(dialog.getByRole('button',{name:'选择交付版本',exact:true})).toHaveCount(0);
    await expect(dialog.getByRole('link',{name:'下载 PSD',exact:true})).toHaveCount(0);
    await page.screenshot({path:`${out}/先审画面-${width}.png`});
    await approve.click();await expect.poll(()=>sent.length).toBe(2);assert.equal(sent[1].action,'plate');
    item.checks={flatStage:'approved'};item.reviewHistory.push({kind:'plate',version:item.version,note:'画面已确认',createdAt:new Date().toISOString(),attachments:[]});
    for(const [status,label] of [['queued','等待 PSD 分层'],['processing','正在制作 PSD'],['review','待审 PSD']]){
      item.status=status;
      await page.goto(new URL(orderQuery,origin).href);
      const stageButton=page.getByRole('button',{name:new RegExp(`^(第 ${item.round} 次修改 · )?${label}$`)});
      await expect(stageButton).toBeVisible();
      await stageButton.click();
      await expect(dialog.getByText(label,{exact:true})).toBeVisible();
    }
    await dialog.getByRole('button',{name:'替换 PSD'}).click();
    await expect(dialog.getByLabel('PSD 文件',{exact:true})).toHaveCount(1);
    await expect(dialog.getByLabel('效果图文件',{exact:true})).toHaveCount(0);
    item.status='intervention';item.reason='当前临摹模型不支持该输出模式';item.checks={flatStage:'preview'};
    await page.reload();await expect(dialog.getByText('生图模式不支持',{exact:true})).toBeVisible();
    await expect(dialog.getByRole('button',{name:'手工替换文件'})).toHaveCount(0);
    await page.screenshot({path:`${out}/生图中断-${width}.png`});
    assert.deepEqual(errors,[]);assert.ok(await dialog.evaluate(el=>el.scrollWidth<=el.clientWidth+1));
    console.log(width,'recommend/contact/flat-approval PASS');await ctx.close();
  }}finally{await browser.close()}
};
const result=spawnSync(process.execPath,['--input-type=module','-e',fixture+'\nawait ('+run.toString()+')()'],{stdio:'inherit',env:{...process.env,PREVIEW_ORIGIN:process.env.PREVIEW_ORIGIN||'http://127.0.0.1:5038'}});
process.exitCode=result.status??1;
