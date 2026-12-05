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
  const admin = { id:'admin', username:'沈宁', isAdmin:true, points:500 };
  const account = { id:'qa-artist', username:'知夏', email:'zhixia@example.test', points:120, isActive:true,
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
    if (endpoint === '/api/user/users') return json({ success:true, data:[account,reviewer], total:2, pageSize:25 });
    if (endpoint === '/api/admin/diamonds') return json({ balance:{ ordinaryCents:0, vipCents:6700 } });
    if (['/api/user/profile','/api/auth/refresh'].includes(endpoint)) return json({ success:true, data:signedIn });
    if (endpoint === '/api/notifications') return json({ success:true, data:{ items:[] } });
    if (['/api/admin/set-designer','/api/admin/set-reviewer'].includes(endpoint)) {
      const body = route.request().postDataJSON();
      const field = endpoint.endsWith('set-designer') ? 'isDesigner' : 'isReviewer';
      assert.deepEqual(Object.keys(body).sort(), [field,'targetUserId'].sort());
      assert.equal(body.targetUserId,account.id);
      assert.equal(typeof body[field],'boolean');
      if (body[field]) {
        account.isDesigner = field === 'isDesigner';
        account.isReviewer = field === 'isReviewer';
      } else account[field] = false;
      calls.push([field,body[field]]);
      return json({ success:true, data:{ id:account.id, isDesigner:account.isDesigner, isReviewer:account.isReviewer } });
    }
    return json({ success:true, data:[] });
  });

  const shot = name => page.screenshot({ path:join(output,`${width}-${name}.png`), animations:'disabled' });
  const areas = page.getByRole('region',{name:'用户管理'});
  const accountRow = areas.getByRole('button',{name:/知夏/});
  const details = areas.getByRole('complementary',{name:'用户详情'});
  const header = details.locator('header');
  const fieldset = details.getByRole('group',{name:'工作岗位'});
  const pick = role => fieldset.getByText(role,{exact:true}).click();
  const confirm = () => fieldset.getByRole('button',{name:'确认更改'}).click();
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
      return { left:mark.left-avatar.left, bottom:avatar.bottom-mark.bottom, vipRight:avatar.right-shield.right, vipBottom:avatar.bottom-shield.bottom, separate:mark.right<=shield.left };
    });
    const artistOffset = await offsets(accountRow,'画师'), reviewerOffset = await offsets(reviewerRow,'审核员');
    assert.deepEqual(artistOffset,reviewerOffset);
    assert.equal(artistOffset.separate,true);
    for(const edge of ['left','bottom','vipRight','vipBottom']) assert.ok(artistOffset[edge] <= 0);
    await shot('岗位角标与昵称');
    await accountRow.click();
    await expect(fieldset.getByRole('radio',{name:'画师'})).toBeChecked();
    await pick('审核员');
    await expect(fieldset.getByRole('status')).toHaveText('确认将「知夏」切换为审核员？原画师岗位将同时取消。');
    await fieldset.scrollIntoViewIfNeeded();
    await shot('画师切换审核员确认');
    await fieldset.getByRole('button',{name:'取消',exact:true}).click();
    assert.equal(calls.length,0);
    await expect(fieldset.getByRole('radio',{name:'画师'})).toBeChecked();
    await pick('审核员'); await confirm();
    await checkRole(header,'审核员');
    await expect(details.getByRole('region',{name:'可用工作入口'})).toContainText('制作与审稿');
    await expect(fieldset.getByRole('radio',{name:'审核员'})).toBeChecked();
    await header.scrollIntoViewIfNeeded();
    await shot('审核员已生效');
    if(width>=600) await checkRole(accountRow,'审核员');
    await pick('无岗位'); await confirm();
    await checkRole(header,null);
    await expect(fieldset.getByRole('radio',{name:'无岗位'})).toBeChecked();
    await pick('画师'); await confirm();
    await checkRole(header,'画师');
    await expect(details.getByRole('region',{name:'可用工作入口'})).toContainText('我接的单');
    await pick('审核员'); await confirm(); await pick('画师'); await confirm();
    await checkRole(header,'画师');
    if(width<600) await details.getByRole('button',{name:/返回用户列表/}).click();
    await checkRole(accountRow,'画师');
    assert.deepEqual(calls,[['isReviewer',true],['isReviewer',false],['isDesigner',true],['isReviewer',true],['isDesigner',true]]);
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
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
      for(const edge of ['left','bottom','vipRight','vipBottom']) assert.ok(mark[edge] <= 0);
      if(menuOffset) assert.deepEqual(mark,menuOffset);
      menuOffset=mark;
      await shot(role+'个人菜单与VIP');
    }
    assert.deepEqual(errors,[]);
    console.log(width+'px passed: identity badge position, VIP, nickname labels, cancel, switch both ways, clear and assign, list, details and work links');
  } finally { await context.close(); }
}
try { for(const width of [1280,390]) await check(width); }
finally { await browser.close(); }
