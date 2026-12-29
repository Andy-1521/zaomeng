// Local fixtures only: exercising requirement edits must not place an order or upload a real PSD.
import assert from 'node:assert/strict';
import {mkdir} from 'node:fs/promises';
import {chromium, expect} from '@playwright/test';

const origin = new URL(process.env.PREVIEW_ORIGIN || 'http://127.0.0.1:5001');
assert.ok(['localhost','127.0.0.1'].includes(origin.hostname));
const out = '.cache/dispatch-requirements-ui';
await mkdir(out,{recursive:true});
const browser = await chromium.launch();
try {
  for (const width of [1110,390,320]) {
    const page = await browser.newPage({viewport:{width,height:width===320?568:width===390?844:748},serviceWorkers:'block',permissions:['clipboard-read','clipboard-write']});
    page.setDefaultTimeout(6500);
    const errors=[], changes=[];
    page.on('pageerror', error=>errors.push(error.message));
    page.on('console', message=>{
      if (message.text().includes('Encountered two children with the same key')) errors.push(message.text());
    });
    const user={id:'test',username:'体验买家'};
    const order={id:'r1',title:'落日海滩 · 一轮交付 · 浅绿色实底',orderNumber:'DP12345678-abcd-4321-8abc-0123456789ab',userId:user.id,material:'通用',sourceImageUrl:'/assets/phone-case-demo.jpg',
      status:'in_progress',deliveryHours:9,hollow:true,note:'保留原有字样',createdAt:new Date().toISOString(),requirementsRevision:'v1',designerName:'画师'};
    const orders=[order,{...order,id:'r2',title:'仅交成稿',materialTemplate:{imageOnly:true},status:'pending_assignment',designerName:null},
      {...order,id:'r3',title:'已交付订单',status:'delivered',deliveredAt:new Date().toISOString()},
      {...order,id:'r4',title:'未获编辑权限',requirementsRevision:null}, {...order,id:'r5',title:'其他人的订单',userId:'other'}];
    let template, failPreview=true, uploads=0, conflict=false;
    await page.route('**/*',async route=>{
      const request=route.request();
      const url=new URL(request.url());
      if (url.origin!==origin.origin) return route.abort();
      const path=url.pathname;
      if (!path.startsWith('/api/')) return route.continue();
      const send = data=>route.fulfill({json:{success:true,data}});
      if (path==='/api/user/profile' || path==='/api/auth/refresh') return send(user);
      if (path==='/api/notifications') return send({items:[],userId:user.id});
      if (path==='/api/dispatch/orders' && request.method()==='GET') return send(orders);
      if (path==='/api/dispatch/templates') {
        if (request.method()==='POST') {
          uploads++;
          if (uploads===1) return route.fulfill({status:503});
          if (uploads===2) return route.fulfill({status:400,json:{message:'PSD 文件不完整，请重新导出'}});
          template={key:`dispatch-templates/users/test/${crypto.randomUUID()}.psd`, name:'分区模板-镜头与背板分层.psd'};
          return route.fulfill({json:template});
        }
        if (failPreview && url.searchParams.has('file')) {failPreview=false; return route.fulfill({status:422});}
        return route.fulfill({path:'public/assets/phone-case-demo.jpg',headers:{'X-Canvas-Width':'1234','X-Canvas-Height':'2500'}});
      }
      if (path==='/api/dispatch/orders/r1/requirements' && request.method()==='POST') {
        const body=request.postDataJSON(); changes.push(body);
        if (changes.length===1) return route.abort();
        if (conflict==='delayed') {conflict=false; return route.fulfill({status:409});}
        if (conflict) {
          conflict=false; order.note+='\n买家补充：其他窗口更新'; order.hollow=true; order.requirementsRevision='v4';
          return route.fulfill({status:409});
        }
        // Previously saved orders can have a new template but still carry the old format.
        if (body.materialTemplate) order.materialTemplate=body.materialTemplate;
        if (body.note) order.note+='\n买家补充：'+body.note;
        if (typeof body.hollow==='boolean') order.hollow=body.hollow;
        order.requirementsRevision='v'+(Number(order.requirementsRevision.slice(1))+1);
        return route.fulfill({json:{success:true}});
      }
      if (request.method()!=='GET') errors.push(path);
      return send([]);
    });
    const button = name=>page.getByRole('button',{name,exact:true});
    const capture = async label=>{
      assert.ok(await page.evaluate(()=>[document.documentElement,...document.querySelectorAll('dialog[open]')].every(el=>el.scrollWidth<=el.clientWidth+1)),`${width} ${label} overflow`);
      await page.screenshot({path:`${out}/${label}-${width}.png`});
    };
    const checkIdentity = async name=>{
      const dialog=page.getByRole('dialog',{name,exact:true});
      const title=dialog.getByText(order.title,{exact:true});
      const number=dialog.getByText(order.orderNumber,{exact:true});
      assert.ok(await title.evaluate(el=>el.scrollWidth<=el.clientWidth),`${width} ${name} title clipped`);
      const bounds=await title.boundingBox();
      assert.ok((await number.boundingBox()).y>=bounds.y+bounds.height,`${width} ${name} number crowds title`);
      assert.ok(await number.evaluate(el=>el.clientHeight<=Math.ceil(parseFloat(getComputedStyle(el).lineHeight))),`${width} ${name} number wrapped`);
      await dialog.getByRole('button',{name:`复制订单号 ${order.orderNumber}`}).click();
      await expect.poll(()=>page.evaluate(()=>navigator.clipboard.readText())).toBe(order.orderNumber);
    };
    await page.goto(new URL('/dispatch?view=mine',origin).href);
    await button(order.title).click();
    const detail=page.getByRole('dialog',{name:order.title});
    await expect(button('补充要求')).toBeInViewport(); await capture('订单');
    await button('补充要求').click();
    const update=button('更新要求');
    await expect(update).toBeDisabled();
    await page.getByRole('radio',{name:'实底'}).check();
    await expect(update).toBeEnabled();
    const note=page.getByLabel('补充说明');
    await expect(note).toHaveAttribute('maxlength','1000');
    await note.fill('背景请保留浅绿色'); await capture('补充要求');
    await checkIdentity('补充制作要求');
    await update.click(); await expect(page.getByText(/提交结果待核实/)).toBeVisible(); await update.click();
    await expect(detail).toContainText('背景请保留浅绿色');
    await expect(detail.getByText('制作要求已更新')).toBeInViewport();
    assert.deepEqual(changes[0],changes[1]);
    assert.deepEqual(changes[1],{requestId:changes[0].requestId,revision:'v1',hollow:false,note:'背景请保留浅绿色'});
    const choose = async (name,file='new.psd')=>{
      const [chooser]=await Promise.all([page.waitForEvent('filechooser'),button(name).click()]);
      await chooser.setFiles({name:file,mimeType:'application/octet-stream',buffer:Buffer.from('placeholder')});
    };
    const replace='更换 PSD 模板';
    const confirm=button('确认使用新模板');
    await expect(detail.getByText(/60 MB/)).toHaveCount(0);
    await page.getByLabel('上传新 PSD 模板',{exact:true}).evaluate(input=>{
      const files = new DataTransfer();
      files.items.add(new File([new Uint8Array(60*1024*1024+1)], 'over.psd'));
      input.files=files.files; input.dispatchEvent(new Event('change',{bubbles:true}));
    });
    await expect(page.getByRole('dialog',{name:'模板文件过大'})).toContainText('不能超过 60 MB');
    await page.keyboard.press('Escape');
    await expect(detail.getByText(/60 MB/)).toHaveCount(0);
    await expect(confirm).toHaveCount(0); assert.equal(uploads,0);
    await choose(replace,'oops.txt');
    const notice=detail.getByRole('alert');
    await expect(notice).toContainText('请选择有效的 PSD 模板文件'); await expect(confirm).toBeDisabled();
    await choose('重新选择'); await expect(notice).toContainText('上传失败');
    await choose('重新选择'); await expect(notice).toContainText('PSD 文件不完整，请重新导出');
    await expect(confirm).toBeDisabled(); assert.equal(changes.length,2); await capture('模板不完整');
    await choose('重新选择'); await expect(button('重试预览')).toBeVisible(); await expect(confirm).toBeDisabled();
    await button('重试预览').click(); await expect(confirm).toBeEnabled();
    await button('取消').click(); assert.equal(changes.length,2);
    await choose(replace); await expect(confirm).toBeEnabled(); await capture('换模板');
    await checkIdentity(replace);
    await button('预览模板').click();
    const viewer=page.getByRole('dialog',{name:template.name,exact:true});
    await expect(viewer).toContainText('1234 × 2500');
    const overlay=viewer.getByRole('checkbox',{name:'叠加原图'});
    await expect(overlay).not.toBeChecked();
    await expect(viewer.getByRole('img',{name:'本单稿图'})).toHaveCount(0);
    await expect(viewer.getByRole('img',{name:'原文件预览'})).toBeVisible();
    await overlay.check();
    await expect.poll(()=>viewer.locator('img').evaluateAll(els=>els.length===2 && els.every(el=>el.naturalWidth>0))).toBe(true);
    await overlay.uncheck(); await expect(viewer.getByRole('slider')).toHaveCount(0);
    await button('关闭模板预览').click();
    await confirm.evaluate(button=>{button.click(); button.click();});
    await expect(detail.locator('dt:text-is("PSD 模板") + dd')).toHaveText(template.name);
    await expect(page.locator('article').filter({hasText:order.title})).toContainText('自定义 · PSD');
    await expect(detail.getByText('PSD 模板已更新')).toBeInViewport();
    assert.equal(changes.length,3);assert.deepEqual(changes[2],{requestId:changes[2].requestId,materialTemplate:template,revision:'v2'});
    assert.notEqual(changes[1].requestId,changes[2].requestId);
    conflict=true;
    await button('补充要求').click(); await note.fill('补充颜色'); await update.click();
    await expect(notice).toContainText('订单已变化'); await expect(update).toHaveCount(0);
    await expect(note).toHaveValue('补充颜色');
    await button('返回订单').click(); await expect(detail).toContainText('其他窗口更新');
    assert.equal('hollow' in changes[3],false);
    await expect(detail).toContainText('草稿已保留');
    await button('补充要求').click();
    await expect(note).toHaveValue('补充颜色'); await expect(page.getByRole('radio',{name:'镂空'})).toBeChecked();
    await expect(page.getByText(/当前要求：.*其他窗口更新/s)).toBeVisible();
    await capture('重看草稿');
    await update.click(); await expect(detail).toContainText('买家补充：补充颜色');
    assert.equal(changes.length,5);
    assert.deepEqual(changes[4],{requestId:changes[4].requestId,revision:'v4',note:'补充颜色'});
    assert.notEqual(changes[3].requestId,changes[4].requestId);
    await button('补充要求').click(); await expect(note).toHaveValue('');
    await page.getByRole('radio',{name:'实底'}).check();
    await note.fill('  保留底色\n右上角不要字  ');
    order.note+='\n买家补充：保留底色\n右上角不要字'; order.requirementsRevision='v6';
    await page.evaluate(()=>window.dispatchEvent(new Event('dispatchOrdersChanged')));
    await expect(notice).toContainText('订单已变化'); await expect(update).toHaveCount(0);
    await expect(button('继续编辑')).toBeInViewport(); await capture('自动刷新冲突');
    await button('继续编辑').click();
    await expect(page.getByRole('radio',{name:'镂空'})).toBeChecked();
    await expect(note).toHaveValue('  保留底色\n右上角不要字  ');
    await expect(update).toBeDisabled(); await expect(page.getByText(/与已有备注相同/)).toBeVisible();
    await capture('已存在的草稿');
    assert.equal(changes.length,5);
    await note.fill('改为保留文字'); await expect(update).toBeEnabled();
    await update.evaluate(el=>{el.click();el.click();}); await expect(detail).toContainText('买家补充：改为保留文字');
    assert.equal(changes.length,6); assert.equal(changes[5].revision,'v6'); assert.equal('hollow' in changes[5],false);
    await button('补充要求').click(); await expect(note).toHaveValue('');
    conflict='delayed'; await note.fill('等最新版本'); await update.click();
    await expect(button('刷新订单')).toBeVisible(); await expect(button('继续编辑')).toHaveCount(0);
    await button('返回订单').click(); await button('补充要求').click();
    await expect(note).toHaveValue('等最新版本'); await expect(update).toHaveCount(0);
    order.requirementsRevision='v8'; order.hollow=false;
    await button('刷新订单').click(); await button('继续编辑').click();
    await expect(page.getByRole('radio',{name:'实底'})).toBeChecked();
    await expect(note).toHaveValue('等最新版本'); assert.equal(changes.length,7);
    await note.fill('取消的草稿'); await button('取消').click(); await button('补充要求').click();
    await expect(note).toHaveValue(''); await button('取消').click();
    await button('关闭订单详情').click();
    for (const entry of orders.slice(1)) {
      await button(entry.title).click(); await expect(page.getByRole('dialog',{name:entry.title})).toBeVisible();
      await expect(button('补充要求')).toHaveCount(entry.id==='r2'?1:0);
      if (entry.id==='r2') await expect(button('取消订单')).toBeVisible();
      await expect(button(replace)).toHaveCount(0);
      await button('关闭订单详情').click();
    }
    assert.deepEqual(errors,[]); await page.close();
    console.log(width,'PASS note, process, retry, template preview/confirmation, 409, draft recovery, duplicate guard, edit scope (fixtures)');
  }
} finally {await browser.close();}
