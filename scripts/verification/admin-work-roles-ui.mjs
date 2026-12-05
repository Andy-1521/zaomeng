import { chromium, expect } from '@playwright/test';
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';

const origin = new URL(process.env.PREVIEW_ORIGIN || 'http://127.0.0.1:5001').origin;
assert.ok(['127.0.0.1', 'localhost'].includes(new URL(origin).hostname));
const output = process.env.QA_OUTPUT || '.cache/admin-work-roles-ui';
await mkdir(output, { recursive: true });
const browser = await chromium.launch({ channel: process.env.BROWSER_CHANNEL || undefined });

async function check(width) {
  const context = await browser.newContext({ viewport: { width, height: width < 600 ? 844 : 900 } });
  const page = await context.newPage();
  const errors = [];
  const admin = { id:'admin', username:'沈宁', isAdmin:true, isActive:true, points:500, ordinaryCents:0, vipCents:0 };
  const account = { id:'qa-artist', username:'知夏', email:'zhixia@example.test', points:120, ordinaryCents:3500, vipCents:6700, isActive:true,
    avatar:'/qa/artist.svg', isDesigner:true, isReviewer:false, isVip:true };
  const reviewer = { ...account, id:'qa-reviewer', username:'青岚', email:'qinglan@example.test', avatar:'/qa/reviewer.svg', isDesigner:false, isReviewer:true };
  let signedIn = admin;
  await context.addInitScript(profile => { if (!localStorage.getItem('user')) localStorage.setItem('user',JSON.stringify(profile)); }, admin);
  const calls = [];
  page.on('pageerror', error => errors.push(error.message));
  await context.route('**/qa/*.svg', route => {
    const artist = route.request().url().endsWith('artist.svg');
    const fill = artist ? '#b6634a' : '#437783';
    const text = artist ? '夏' : '岚';
    return route.fulfill({contentType:'image/svg+xml', body:`<svg xmlns="http://www.w3.org/2000/svg" width="72" height="72"><rect width="72" height="72" fill="${fill}"/><text x="36" y="47" text-anchor="middle" fill="white" font-size="36">${text}</text></svg>`});
  });
  await context.route('**/api/**', async route => {
    const endpoint = new URL(route.request().url()).pathname;
    const json = value => route.fulfill({ json:value });
    if (endpoint === '/api/user/users') return json({ success:true, data:[account,reviewer,admin], total:3, pageSize:25 });
    if (endpoint === '/api/admin/diamonds') return json({ balance:{ ordinaryCents:0, vipCents:6700 } });
    if (['/api/user/profile','/api/auth/refresh'].includes(endpoint)) return json({ success:true, data:signedIn });
    if (endpoint === '/api/notifications') return json({ success:true, data:{ items:[] } });
    if (endpoint === '/api/admin/account-role') {
      const {targetUserId,role} = route.request().postDataJSON();
      assert.deepEqual(route.request().postDataJSON(),{targetUserId:account.id,role});
      assert.ok(['user','admin','designer','reviewer'].includes(role));
      const flags = {isAdmin:role==='admin',isDesigner:role==='designer',isReviewer:role==='reviewer'};
      Object.assign(account,flags);
      calls.push(role);
      return json({success:true,data:{id:targetUserId,...flags}});
    }
    if (endpoint === '/api/admin/dispatch-orders') {
      const profile = person => ({...person, name:person.username});
      return json({success:true,data:[{id:'qa-order',orderNumber:'DP120501',title:'彩绘手机壳',
        userId:reviewer.id,buyerName:reviewer.username,buyerAccount:profile(reviewer),designerUserId:account.id,
        designerName:account.username,designerAccount:profile(account),status:'in_progress',deliveryHours:24,
        createdAt:'2026-12-05T01:00:00Z'}],hasMore:false,counts:{all:1,in_progress:1}});
    }
    return json({ success:true, data:[] });
  });

  const shot = name => page.screenshot({ path:join(output,`${width}-${name}.png`), animations:'disabled' });
  const areas = page.getByRole('region',{name:'用户管理'});
  const accountRow = areas.getByRole('button',{name:/知夏/});
  const details = areas.getByRole('complementary',{name:'用户详情'});
  const header = details.locator('header');
  const roleSection = details.getByRole('region',{name:'账号身份'});
  const select = roleSection.getByRole('combobox',{name:'账号身份'});
  const pick = value => select.selectOption(value);
  const confirm = () => roleSection.getByRole('button',{name:'确认更改'}).click();
  const checkRole = async (scope, role) => {
    await expect(scope.getByRole('img',{name:'VIP',exact:true})).toBeVisible();
    for (const label of ['画师','审核员']) {
      const expected = label === role ? 1 : 0;
      await expect(scope.getByRole('img',{name:label,exact:true})).toHaveCount(expected);
      await expect(scope.getByText(label,{exact:true})).toHaveCount(expected);
    }
  };
  try {
    await page.goto(origin + '/admin/generations?tab=users');
    await checkRole(accountRow,'画师');
    const reviewerRow = areas.getByRole('button',{name:/青岚/});
    await checkRole(reviewerRow,'审核员');
    const offsets = async (row, role) => row.getByRole('img',{name:role,exact:true}).evaluate(el => {
      const mark=el.getBoundingClientRect(), avatar=el.parentElement.getBoundingClientRect();
      const shield=el.parentElement.querySelector('[aria-label="VIP"] > span').getBoundingClientRect();
      return { size:avatar.width, right:avatar.right-mark.right, top:mark.top-avatar.top, vipRight:avatar.right-shield.right, vipBottom:avatar.bottom-shield.bottom, separate:mark.bottom<=shield.top };
    });
    const artistOffset = await offsets(accountRow,'画师'), reviewerOffset = await offsets(reviewerRow,'审核员');
    assert.deepEqual(artistOffset,reviewerOffset);
    assert.equal(artistOffset.separate,true);
    for(const edge of ['right','top','vipRight','vipBottom']) assert.ok(artistOffset[edge] <= 0);
    await shot('岗位角标与昵称');
    await accountRow.click();
    await expect(select).toHaveValue('designer');
    await expect(select.locator('option')).toHaveText(['用户','管理员','画师','审核员']);
    await select.click();
    await expect(select).toHaveJSProperty('value','designer');
    assert.equal(await select.evaluate(el=>el.matches(':open')),true);
    await shot('身份下拉四项');
    await page.keyboard.press('Escape');
    await pick('reviewer');
    await expect(roleSection.getByRole('status')).toHaveText('将「知夏」从画师改为审核员？');
    await roleSection.getByRole('button',{name:'取消',exact:true}).click();
    assert.equal(calls.length,0);
    await expect(select).toHaveValue('designer');
    await pick('reviewer'); await confirm();
    await checkRole(header,'审核员');
    await expect(details.getByRole('region',{name:'可用工作入口'})).toContainText('制作与审稿');
    await expect(select).toHaveValue('reviewer');
    await roleSection.scrollIntoViewIfNeeded();
    await expect(page.getByText('账号身份已更新',{exact:true})).toHaveCount(0);
    await shot('审核员身份已保存');
    if(width>=600) await checkRole(accountRow,'审核员');
    await pick('admin'); await confirm();
    await expect(header.getByText('管理员',{exact:true})).toBeVisible();
    await checkRole(header,null);
    await expect(details.getByRole('region',{name:'可用工作入口'})).toContainText('管理员后台');
    await expect(select).toHaveValue('admin');
    await expect(page.getByText('账号身份已更新',{exact:true})).toHaveCount(0);
    await shot('管理员身份已保存');
    await pick('user'); await confirm();
    await expect(header.getByText('管理员',{exact:true})).toHaveCount(0);
    await expect(select).toHaveValue('user');
    await checkRole(header,null);
    await pick('designer'); await confirm();
    await checkRole(header,'画师');
    await expect(details.getByRole('region',{name:'可用工作入口'})).toContainText('我接的单');
    if(width<600) await details.getByRole('button',{name:/返回用户列表/}).click();
    await checkRole(accountRow,'画师');
    assert.deepEqual(calls,['reviewer','admin','user','designer']);
    await areas.getByRole('button',{name:/沈宁/}).click();
    await expect(select).toBeDisabled();
    await expect(select).toHaveValue('admin');
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
    await page.goto(origin + '/admin/generations?tab=dispatch');
    const compact = page.locator('article').filter({hasText:'DP120501'});
    for (const role of ['画师','审核员']) {
      const mark=await offsets(compact,role);
      assert.equal(mark.size,24);
      assert.equal(mark.separate,true);
      for(const edge of ['right','top','vipRight','vipBottom']) assert.ok(mark[edge] <= 0);
    }
    await shot('紧凑头像双角标');
    let menuOffset;
    for(const [person,role] of [[account,'画师'],[reviewer,'审核员']]) {
      signedIn = {...person, vipCents:6700};
      await page.evaluate(profile=>localStorage.setItem('user',JSON.stringify(profile)),signedIn);
      await page.goto(origin + '/profile');
      await page.getByRole('button',{name:/打开个人菜单/}).click();
      const menu = page.getByRole('menu',{name:'个人菜单'});
      await checkRole(menu,role);
      const mark = await offsets(menu,role);
      assert.equal(mark.separate,true);
      for(const edge of ['right','top','vipRight','vipBottom']) assert.ok(mark[edge] <= 0);
      if(menuOffset) assert.deepEqual(mark,menuOffset);
      menuOffset=mark;
      await shot(role+'个人菜单与VIP');
    }
    assert.deepEqual(errors,[]);
    console.log(width+'px passed: four-role dropdown, cancel, user/admin/designer/reviewer updates, self read-only, 24px and menu badges, VIP and work links');
  } finally { await context.close(); }
}
try { for(const width of [1280,390]) await check(width); }
finally { await browser.close(); }
