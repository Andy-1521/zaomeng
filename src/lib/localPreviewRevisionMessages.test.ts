import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { PreviewDispatchOrder } from './localPreviewDispatchOrders';
import { previewDeskTickets, previewRevisionConversation } from './localPreviewRevisionMessages';

test('offline conversations report only the administrator’s pending tickets for this order, including the current send', async () => {
  const cwd = process.cwd();
  const dir = await mkdtemp(join(cwd, '.preview-reply-test-'));
  try {
    process.chdir(dir);
    await mkdir('.cache');
    const staff = {id:'staff',username:'接待',isReviewer:false,isAdmin:true,isDesigner:false};
    const buyer = {...staff,id:'buyer',username:'买家',isAdmin:false};
    const order = {id:'o',orderNumber:'DP1',userId:buyer.id,status:'delivered',reviewerId:staff.id,designerUserId:null,designerName:null};
    const saveOrder = (extra = {}) => writeFile('.cache/dispatch-orders-preview.json', JSON.stringify({orders:[{...order,...extra}]}));
    await saveOrder();
    await writeFile('.cache/dispatch-revision-messages-preview.json', JSON.stringify({messages:[
      {orderId:'other',role:'buyer',ticketNo:3,ticketState:'open',createdAt:'2026-01-01T01:00:00.000Z'},
    ]}));
    const ask = (description:string) => previewRevisionConversation('o', buyer, {description,attachments:[],newTicket:true});
    const reply = (quotedTicket:number) => previewRevisionConversation('o', staff, {description:'收到',attachments:[],quotedTicket,clientId:`r${quotedTicket}`});
    await ask('花边缺了一块');
    assert.ok(!('pendingReplyTickets' in await previewRevisionConversation('o', staff)));
    assert.ok(!('pendingReplyTickets' in await ask('底色不对')));
    assert.ok(!('pendingReplyTickets' in await previewRevisionConversation('o', {...buyer,isAdmin:true}, undefined, true)));
    await saveOrder({interventionMessageId:'paused'});
    assert.ok(!('pendingReplyTickets' in await previewRevisionConversation('o', staff)));
    await saveOrder();
    assert.deepEqual((await previewRevisionConversation('o', staff)).pendingReplyTickets?.sort(), [1,2]);
    assert.deepEqual((await reply(1)).pendingReplyTickets, [2]);
    assert.deepEqual((await reply(1)).pendingReplyTickets, [2]);
    assert.deepEqual((await previewRevisionConversation('o', staff)).pendingReplyTickets, [2]);
    assert.deepEqual((await reply(2)).pendingReplyTickets, []);
    assert.deepEqual((await previewRevisionConversation('o', staff)).pendingReplyTickets, []);
  } finally {
    process.chdir(cwd);
    await rm(dir, {recursive:true,force:true});
  }
});

test('offline desk keeps replies separate for different tickets and later follow-ups', async () => {
  const cwd=process.cwd();
  const dir=await mkdtemp(join(tmpdir(),'zm-reply-preview-'));
  try {
    process.chdir(dir);
    await mkdir('.cache');
    const actor={id:'staff',username:'接待',isReviewer:false,isAdmin:true,isDesigner:false};
    const order={id:'o',userId:'buyer',orderNumber:'DP1',status:'delivered'} as PreviewDispatchOrder;
    const at=(n:number)=>`2026-12-21T01:00:0${n}.000Z`;
    const buyer=(n:number)=>({orderId:'o',id:`m${n}`,createdAt:at(n),role:'buyer'});
    const reply=(n:number,quotedTicket?:number)=>({...buyer(n),role:'admin',quotedTicket});
    const one={...buyer(1),ticketNo:1,ticketState:'open'};
    const two={...buyer(2),ticketNo:2,ticketState:'open'};
    const messages:object[]=[one,two,reply(3,1)];
    async function pending() {
      await writeFile('.cache/dispatch-revision-messages-preview.json',JSON.stringify({messages}));
      return (await previewDeskTickets([order],actor)).reply.has('o');
    }
    assert.equal(await pending(),true);
    messages.push(reply(4,2));
    assert.equal(await pending(),false);
    messages.push(buyer(5),{...reply(6),resolvesTicket:1});
    one.ticketState='resolved';
    assert.equal(await pending(),true);
    messages.push(reply(7,2));
    assert.equal(await pending(),false);
    messages.push({...buyer(8),quotedTicket:1},reply(9,2));
    assert.equal(await pending(),true);
    two.ticketState='resolved';
    order.status='completed';
    order.confirmedAt='2026-12-21T01:00:12.000Z';
    assert.equal(await pending(),false);
    messages.push({...buyer(10),createdAt:'2026-12-21T01:00:12.001Z',quotedTicket:1});
    assert.equal(await pending(),false);
    messages.push({...buyer(11),createdAt:'2026-12-21T01:00:12.002Z',quotedTicket:2,afterReceipt:true});
    assert.equal(await pending(),true);
    messages.push({...reply(12,2),createdAt:'2026-12-21T01:00:12.003Z',afterReceipt:true});
    assert.equal(await pending(),false);
    messages.push({...buyer(13),createdAt:'2026-12-21T01:00:13.001Z',quotedTicket:1});
    assert.equal(await pending(),true);
  } finally {
    process.chdir(cwd);
    await rm(dir,{recursive:true,force:true});
  }
});
