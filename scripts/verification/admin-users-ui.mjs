// Run against a loopback preview. Read-only browser fixtures exercise the user-management controls.
import { chromium, expect } from '@playwright/test';
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';

const origin = new URL(process.env.PREVIEW_ORIGIN || 'http://127.0.0.1:5001');
assert.ok(['127.0.0.1','localhost'].includes(origin.hostname));
const output = process.env.QA_OUTPUT || '.cache/admin-users-ui';
await mkdir(output,{recursive:true});
const browser = await chromium.launch();
try {
  for (const width of [1280,375]) {
    const context = await browser.newContext({viewport:{width,height:820},hasTouch:width<600});
    const admin = {id:'fixture-admin',username:'测试管理员',isAdmin:true};
    await context.addInitScript(profile=>localStorage.setItem('user',JSON.stringify(profile)),admin);
    const target = {id:'fixture-uid',username:'林晓',email:'lin@example.test',points:100,ordinaryCents:1234,vipCents:567,isVip:true,isAdmin:false,isDesigner:false,createdAt:'2026-10-01'};
    let conflict = true; let walletConflict = true; let walletReads = 0;
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror',e=>errors.push(e.message));
    await context.route('**/api/**',async route=>{
      const url = new URL(route.request().url());
      if (url.pathname === '/api/user/users') {
        const term = url.searchParams.get('keyword');
        const pageNo = Number(url.searchParams.get('page'));
        const all = Array.from({length:25},(_,i)=>({...target,id:'fixture-'+i,username:'测试用户 '+i,email:'user'+i+'@example.test'})).concat(target);
        const items = all.filter(row=>[row.email,row.id,row.username].some(val=>val.includes(term||'')));
        return route.fulfill({json:{success:true,data:items.slice((pageNo-1)*25,pageNo*25),total:items.length,pageSize:25}});
      }
      if (url.pathname === '/api/admin/update-user') {
        const body = route.request().postDataJSON();
        assert.equal(body.userId,target.id);assert.equal(body.points,120);assert.equal(body.reason,'账户核对');
        assert.equal(body.expected,conflict?100:107);
        if(conflict){conflict=false;return route.fulfill({status:409,json:{message:'余额已发生变化，请核对后重新提交',currentPoints:107}});}
        target.points=120;return route.fulfill({json:{success:true,data:{id:target.id,points:120}}});
      }
      if(url.pathname==='/api/admin/diamonds') {
        if(route.request().method()==='GET')walletReads++;
        else {
          const change=route.request().postDataJSON();
          assert.equal(change.pocket,'ordinaryCents');assert.equal(change.expected,walletConflict?1234:1240);assert.equal(change.target,1310);
          if(walletConflict){walletConflict=false;target.ordinaryCents=1240;return route.fulfill({status:409,json:{message:'余额已变动'}});}
          target.ordinaryCents=change.target;
        }
        return route.fulfill({json:{balance:{ordinaryCents:target.ordinaryCents,vipCents:target.vipCents}}});
      }
      if(url.pathname==='/api/notifications')return route.fulfill({json:{success:true,data:{items:[]}}});
      return route.fulfill({json:{success:true,data:['/api/auth/refresh','/api/user/profile'].includes(url.pathname)?admin:[]}});
    });
    await page.goto(new URL('/admin/generations?tab=users',origin).href);
    const panel=page.getByRole('region',{name:'用户管理'});
    await expect(panel).toBeVisible();
    const pager = panel.getByRole('navigation',{name:'用户分页'});
    await panel.getByRole('button',{name:'下一页'}).click();
    await expect(pager.getByText('26 位用户',{exact:true})).toBeVisible();
    await expect(pager.getByText('2 / 2',{exact:true})).toBeVisible();
    const search=panel.getByRole('searchbox');
    await search.fill('fixture-uid');await search.press('Enter');
    await expect(pager.getByText('1 位用户',{exact:true})).toBeVisible();
    await expect(pager.getByText('1 / 1',{exact:true})).toBeVisible();
    await panel.getByRole('button',{name:/林晓.*lin@example/}).click();
    const detail=panel.getByRole('complementary',{name:'用户详情'});
    await expect(detail.getByRole('heading',{name:'林晓'})).toBeVisible();
    await detail.getByRole('button',{name:'调整积分'}).click();
    const form=detail.getByRole('form',{name:'调整积分'});
    await form.getByLabel('目标积分余额').fill('120');
    await expect(form.getByRole('button',{name:'保存'})).toBeDisabled();
    await form.getByLabel('调整原因').fill('账户核对');
    await form.getByRole('button',{name:'保存'}).click();
    await expect(form.getByText('当前余额 107 积分')).toBeVisible();
    await form.getByRole('button',{name:'保存'}).click();
    await expect(detail.getByRole('region',{name:'积分余额'}).locator('strong')).toContainText('120');
    const wallet = detail.getByRole('region',{name:'钻石余额'});
    await expect(wallet.locator('strong')).toContainText('18.01');
    await expect(wallet).toContainText('普通 12.34钻石');
    await expect(wallet).toContainText('VIP 5.67钻石');
    assert.equal(walletReads,0);
    for(const total of ['18.07','18.77']) {
      await wallet.getByRole('button',{name:'调整钻石'}).click();
      await expect(wallet.getByRole('button',{name:'取消'})).toHaveAttribute('data-ui-button','secondary');
      await wallet.scrollIntoViewIfNeeded();
      await page.screenshot({path:output+'/balance-controls-'+width+'.png'});
      await wallet.getByLabel('调整后余额（钻）').fill('13.1');
      await wallet.getByRole('button',{name:'保存余额'}).click();
      await expect(wallet.locator('strong')).toContainText(total);
    }
    assert.equal(walletReads,1);
    await expect(page.getByText('账户已更新',{exact:true})).toBeHidden({timeout:10000});
    await page.screenshot({path:output+'/detail-'+width+'.png'});
    if(width<600) await detail.getByRole('button',{name:/返回用户列表/}).click();
    const row=panel.getByRole('button',{name:/林晓.*lin@example/});
    await expect(row).toContainText('120');await expect(row).toContainText('18.77');
    await panel.getByRole('button',{name:'重置'}).click();
    await expect(pager.getByText('26 位用户',{exact:true})).toBeVisible();
    await expect(pager.getByText('1 / 2',{exact:true})).toBeVisible();
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));
    assert.deepEqual(errors,[]);
    await page.screenshot({path:output+'/list-'+width+'.png'});
    await context.close();
  }
  console.log('PASS desktop and phone user search, pagination, account detail, balances, validation, conflict review, save, mobile back and viewport fit');
} finally {await browser.close();}
