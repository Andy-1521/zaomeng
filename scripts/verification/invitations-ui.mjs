import { chromium, expect } from '@playwright/test';
import { mkdir } from 'node:fs/promises';
import assert from 'node:assert/strict';

const origin = new URL(process.env.PREVIEW_ORIGIN || 'http://127.0.0.1:5036');
assert.ok(['localhost','127.0.0.1'].includes(origin.hostname));
const output = process.env.QA_OUTPUT || '.cache/invitations-ui';
await mkdir(output,{recursive:true});
const browser = await chromium.launch();
try {
  for (const width of [1440,390]) {
    const context = await browser.newContext({serviceWorkers:'block',viewport:{width,height:width===390 ? 844 : 1000}});
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    const account = {id:'fixture-inviter',username:'林晓',email:'lin@example.test',isActive:true,points:100,ordinaryCents:500,vipCents:0,createdAt:'2026-12-13T00:00:00Z',inviteCode:null};
    let profile = {...account,id:'demo-admin',username:'测试管理员',isAdmin:true};
    await context.addInitScript(admin=>{if(location.pathname.startsWith('/admin/'))localStorage.setItem('user',JSON.stringify(admin));},profile);
    await context.route('**/api/**',async route => {
      const {pathname} = new URL(route.request().url());
      if (pathname === '/api/user/users') return route.fulfill({json:{success:true,data:[account],total:1,pageSize:25}});
      if (pathname === '/api/admin/invite-code') {
        const body = route.request().postDataJSON();
        if(body.userId !== account.id) throw Error('unexpected target');
        account.inviteCode = body.enabled ? 'C87FE44209AA' : null;
        return route.fulfill({json:{success:true,data:{inviteCode:account.inviteCode}}});
      }
      if (['/api/user/profile','/api/auth/refresh'].includes(pathname)) return route.fulfill({json:{success:true,data:profile}});
      return route.fulfill({json:{success:true,data:pathname==='/api/notifications'?{items:[]}:[]}});
    });
    await page.goto(new URL('/admin/generations?tab=users',origin).href);
    await page.getByRole('region',{name:'用户管理'}).waitFor({timeout:15000}).catch(async error=>{console.error((await page.locator('body').innerText()).slice(0,900),errors);throw error;});
    if (width < 600) await page.getByRole('button',{name:/林晓/}).click();
    const toggle = page.getByRole('switch',{name:'启用个人邀请码'});
    await toggle.click({timeout:6000}).catch(async error=>{console.error((await page.locator('body').innerText()).slice(-1400),errors);throw error;});
    await expect(toggle).toBeChecked();
    await expect(page.getByText(account.inviteCode || 'C87FE44209AA',{exact:true})).toBeVisible();
    await toggle.scrollIntoViewIfNeeded();
    await page.screenshot({path:`${output}/邀请码-后台-${width}.png`});
    profile = {...account};
    await page.goto(new URL('/profile',origin).href);
    const code = page.getByTitle('复制邀请码');
    await expect(code).toHaveText('C87FE44209AA');
    await code.scrollIntoViewIfNeeded();
    await page.screenshot({path:`${output}/邀请码-个人资料-${width}.png`});
    profile = null;
    await page.goto(new URL('/login',origin).href);
    await page.getByRole('button',{name:'注册',exact:true}).click();
    const field = page.getByLabel('邀请码（选填）');
    await field.fill('c87fe44209aa');
    await expect(field).toHaveValue('C87FE44209AA');
    await expect(page.getByText('填写有效邀请码，双方各得 5 普通钻石。',{exact:true})).toHaveCount(0);
    const codeRow = page.locator('input[name=verifyCode]').locator('..');
    assert.ok(await codeRow.evaluate(el=>el.scrollWidth <= el.clientWidth+1), 'verification controls fit their row');
    await field.scrollIntoViewIfNeeded();
    await page.screenshot({path:`${output}/邀请码-注册-${width}.png`,fullPage:true});
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth <= window.innerWidth));
    assert.deepEqual(errors,[]);
    await context.close();
  }
} finally { await browser.close(); }
