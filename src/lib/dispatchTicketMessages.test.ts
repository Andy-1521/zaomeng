import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buyerTicketMessages, isBuyerChatNote, isServiceFollowUp, isTicketChat, latestResolvedTicket, notesAfterSubmission, requestsIntervention, serviceQuestion, ticketMessageSummary } from './dispatchTicketMessages';

test('the last resolved ticket follows the chosen delivery or closing reply, not the latest application', () => {
  const createdAt = '2026-12-21T03:00:00Z';
  const messages = [
    {createdAt,ticketNo:1,ticketState:'resolved',ticketDelivery:2},
    {createdAt,ticketNo:2,ticketState:'resolved'},
    {createdAt,ticketNo:3,ticketState:'working'},
    {createdAt,ticketNo:4,ticketState:'open'},
    {createdAt,ticketNo:5,ticketState:'resolved',beforeDelivery:true},
    {createdAt:'2026-12-21T03:04:00.001Z',resolvesTicket:2},
    {createdAt:'2026-12-21T03:06:00Z'},
  ] as const;
  const last = (at:string|null) => latestResolvedTicket(messages,[{version:2,at},{version:3,at:'2026-12-21T03:09:00Z'}]);
  assert.equal(last('2026-12-21 03:04:00.002')?.ticketNo, 1);
  assert.equal(last('2026-12-21 03:04:00.000')?.ticketNo, 2);
  assert.equal(last(null)?.count, 2);
  assert.equal(latestResolvedTicket(messages.slice(0,2),[])?.ticketNo, 2);
  assert.equal(latestResolvedTicket(messages.slice(2),[]), undefined);
});

test('only standalone reminders without artwork or attachments are service follow-ups', () => {
  for (const text of ['催单', '能不能再快一点？', '麻烦帮我催一下进度', '能快点吗？', '请问还需要多久？', '还没好吗', '麻烦催一下，谢谢！', '请快一点出图',
    '有 PSD 吗？','我这单交付哪些文件？','请问这单是实底还是镂空？','这张图画好了吗','修改稿到哪一步了？']) {
    assert.equal(isServiceFollowUp({text,attachments:[]},false),true,text);
    assert.equal(isServiceFollowUp({text,attachments:[{name:'图.png',size:12,url:'https://example.test/image.png'}]},true),false,text);
  }
  for (const text of ['能快点吗？红字要保留', '麻烦催一下，先不要镂空', '把“快点”改成黑色', '还没好吗这几个字不要了', '要加急', '快点改掉右下角的字',
    '这单是实底','是镂空的','有 PSD 吗？改成实底','不要镂空，修改稿画好了吗？','PSD 字样放大一点'])
    assert.equal(isServiceFollowUp({text,attachments:[]},true),false,text);
});

test('a bare acknowledgement is routine only after the production answer is known', () => {
  for (const text of ['好','好的！','好哒','收到','收到了','明白了','知道了。']) {
    assert.equal(isServiceFollowUp({text,attachments:[]},true),true,text);
    assert.equal(isServiceFollowUp({text,attachments:[]},false),false,text);
    assert.equal(isServiceFollowUp({text,attachmentCount:1},true),false,text);
  }
  assert.equal(isServiceFollowUp({text:'好的，右下角保留镂空',attachments:[]},true),false);
});

test('explicit requests to stop or speak with staff are not artwork directions', () => {
  for (const text of ['申请退款，停止制作','这单先别做了！','转人工','麻烦帮我转接人工客服，谢谢', '我要投诉','请先暂停修稿', '可以转人工吗？','取消这笔订单'])
    assert.equal(requestsIntervention(text),true,text);
  for (const text of ['不用退款','不需要转人工','先不要交付，去掉红字','取消镂空','退款两个字请保留','请问退款要多久？','把“退款”去掉','不要再画这个角落了','我想了解一下退款政策','还是要实底'])
    assert.equal(requestsIntervention(text),false,text);
});

test('informal progress and file questions do not answer the pending production question', () => {
  for (const text of ['请问这单还有多久','还有多久能做好？','多久能出图？','请问什么时候可以交稿？','请问画到哪了？',
    '修稿还要多久才能完成？','多久能画好？','多久能好？','画完了吗','请问画好没','修改稿做好了没有？',
    '这单有PSD么？','有 PSD 吗，麻烦回复','请问有分层文件吗呀？']) {
    assert.equal(serviceQuestion(text),/PSD|分层/.test(text) ? 'delivery' : 'progress',text);
    assert.equal(isServiceFollowUp({text,attachments:[]},false),true,text);
    assert.equal(isBuyerChatNote({text,clientId:null,attachments:[]}),false,text);
  }
  for (const text of ['这单有PSD么？我改成不要了','多久能出图？签名保留','还有多久能做好？不要镂空','请把“还有多久”去掉',
    '可以退款吗？现在先改成实底','PSD不用分层了']) {
    assert.equal(serviceQuestion(text),null,text);
    assert.equal(isServiceFollowUp({text,attachments:[]},false),false,text);
  }
});

test('asking about pickup, revisions, review or delivery is not a production answer',()=>{
  for (const text of ['画师接手了吗？','请问这单已经接单了吗？','开始画了吗','画师开始制作了没？',
    '改好了吗？','修改好了吗？','修改稿改好了吗？','什么时候能改好？','这单已经交付了吗？','交稿了吗？',
    '我的售后现在是什么进度？','画师接手了吗，改好了吗？','审核通过了吗？','这是第几次了？','这张工单提审了几次？']) {
    assert.equal(isServiceFollowUp({text,attachments:[]},false),true,text);
    assert.equal(isServiceFollowUp({text,attachmentCount:1},true),false,text);
    assert.equal(isBuyerChatNote({text,clientId:null,attachments:[]}),false,text);
  }
  for (const text of ['画师接手了吗？白字要保留','改好了吗，别镂空','请把“改好了吗”去掉','开始画吧','改好了',
    '还没改好，左上角要补上','请先别交稿','第几次了？要退款','审核通过了吗？请重新做']) {
    assert.equal(isServiceFollowUp({text,attachments:[]},false),false,text);
  }
});

test('one message with multiple questions is only chatter when every part is a question',()=>{
  for (const text of ['请问还要多久？这单包含 PSD 吗？','画好没？\n这单用的哪种模板？','还要多久？请问能不能退款？']) {
    assert.equal(isServiceFollowUp({text,attachmentCount:0},false),true,text);
    assert.equal(isServiceFollowUp({text,attachmentCount:1},false),false,text);
    assert.equal(isBuyerChatNote({text,clientId:null,attachments:[]}),false,text);
  }
  for (const text of ['还要多久？要实底。','有PSD吗？请换我的模板','画好没？不要镂空，字不变','画完了','好','？'])
    assert.equal(isServiceFollowUp({text,attachmentCount:0},false),false,text);
});

test('only questions about the selected template or format count as routine chat',()=>{
  for (const text of ['这单用的哪个 PSD 模板？','请问，选的是哪款模版？','是我上传的模板吗？','这单用的是通用 PSD 模板么？',
    '是全屏图还是非全屏图？','这单选的是非全屏图还是全屏图？','是全屏图模板吗？']) {
    assert.equal(serviceQuestion(text),text.includes('全屏') ? 'templateFormat' : 'template',text);
    assert.equal(isServiceFollowUp({text,attachments:[]},false),true,text);
    assert.equal(isBuyerChatNote({text,clientId:null,attachments:[]}),false,text);
  }
  for (const text of ['这单用的哪个模板？要改成全屏图','用我上传的模板','用我上传的模板吗？','请换成非全屏图',
    '已经套用我上传的模板了吗？','是按我上传的模板分层的吗？','这单是全屏图','可以改成全屏图吗？']) {
    assert.equal(serviceQuestion(text),null,text);
    assert.equal(isBuyerChatNote({text,clientId:null,attachments:[]}),true,text);
  }
});

test('whole-order stops and direct staff requests do not depend on formal phrasing', () => {
  for (const text of ['这单先停一下','画师先别画了','这张先别做了','不要再继续画了','先停止','请暂停一下这单',
    '请联系人工客服','麻烦转人工客服处理','马上给我转人工','能否转人工？','麻烦给我退款可以吗？','背景有问题，这单先别做了',
    '请问可以退款吗？请先停止制作','右下角有问题，转人工','右下角这个字，不要改了。请暂停制作',
    '我这单先不要继续做了','这单有PSD吗？要退款','这单我要求退款','帮我取消这单','这单请先暂停制作',
    '这个订单，先别做了','不要做了直接退款','这单麻烦帮我取消订单','这个订单请暂停一下'])
    assert.equal(requestsIntervention(text),true,text);
});

test('explicit work stops are distinct from status questions, copy and local edits', () => {
  for (const text of ['请先停工','先停工','请马上停工','请先终止制作','暂时先不要制作了','麻烦帮我停工一下',
    '这单先停工','背景有问题，请先停工','右下角先不改了，整单停工'])
    assert.equal(requestsIntervention(text),true,text);
  for (const text of ['不要停工','这单不用停工','请别终止制作','右下角这个字，暂时先不要制作了',
    '这个图案，先停工','仅背景暂停，其他继续','把“请先停工”改成红色','画上两行字：\n停工\n终止制作',
    '保留原图上的停工两个字','把「停工」两个字去掉','停工了','我没让你们停工','右下角的标志，终止制作',
    '画上两行字：\n请先停工\n马上停工','右下角的字保留，先不要制作了','右下角的字保留，暂时先不要制作了'])
    assert.equal(requestsIntervention(text),false,text);
  for (const text of ['请问停工了吗？','你们已经停工了么？','这单可以停工吗？','请问能不能终止制作？','是否停工？',
    '这单是否暂停制作？','请问可以停工吗？','画师停止制作了吗？','停工？','请问，停工？','这单，停工了吗？','能不能先停工？']) {
    assert.equal(requestsIntervention(text),false,text);
    assert.equal(serviceQuestion(text),'manual',text);
    assert.equal(isServiceFollowUp({text,attachments:[]},false),true,text);
  }
  assert.equal(isServiceFollowUp({text:'停工了吗？底部改成红色',attachments:[]},false),false);
});

test('local artwork instructions and quoted print copy do not pause the whole order', () => {
  for (const text of ['右下角这个字，不要改了','第一行保留，不用改了，第二行变红','左上角的标志，不要再画了，其他照旧',
    '这个图案，先别画了','请保留“暂停制作，退款，投诉”这几个字','画上两行字：\n退款\n投诉','这单不用改了，一切按原稿继续',
    '不要帮我取消这单','这个订单把“取消这单”改成黄色','这单请先暂停制作这几个字放大','这个订单，右下角这个字，先别做了']) {
    assert.equal(requestsIntervention(text),false,text);
    assert.equal(isBuyerChatNote({text,clientId:null,attachments:[]}),true,text);
  }
});

test('refund policy inquiries neither freeze production nor count as a buyer answer', () => {
  for (const text of ['请问，退款，需要等多久？','请问退款要多久？','可以退款吗？','能退款吗？','请问可以退款吗？','退款可以吗？','退款多久到账？',
    '请问能不能退款？','能不能申请退款？','这单能否退款','请问这单可不可以申请退款？']) {
    assert.equal(requestsIntervention(text),false,text);
    assert.equal(isServiceFollowUp({text,attachments:[]},false),true,text);
    assert.equal(serviceQuestion(text),null,text);
  }
  for (const text of ['我要退款','可以帮我退款吗？','申请退款，多久能到账？','我想退款可以吗？'])
    assert.equal(requestsIntervention(text),true,text);
});

test('buyer notes stay with the right ticket across quotes, older formats and concurrent applications', () => {
  const buyer = { role: 'buyer' } as const;
  const messages = [
    { ...buyer, id: 'before', beforeDelivery: true }, { ...buyer, id: 'old' },
    { ...buyer, id: 'a', ticketNo: 1 }, { ...buyer, id: 'a2' },
    { ...buyer, id: 'b', ticketNo: 2 }, { ...buyer, id: 'ticket-legacy' },
    { id: 'service', role: 'admin' as const, quotedTicket: 1 },
    { ...buyer, id: 'a3', quotedTicket: 1 }, { ...buyer, id: 'b2' },
  ];
  assert.deepEqual(buyerTicketMessages(messages, 1).map(m => m.id), ['a', 'a2', 'a3']);
  assert.deepEqual(buyerTicketMessages(messages, 2).map(m => m.id), ['b', 'b2']);
  assert.deepEqual(buyerTicketMessages(messages, 3), []);
});

test('only buyer supplements strictly later than a recorded submission are flagged', () => {
  const at = '2026-12-23T04:28:56.000Z';
  const messages = [
    {ticketNo:1,createdAt:'2026-12-23T04:30:00Z'}, {createdAt:at},
    {createdAt:'2026-12-23T12:28:55+08:00'}, {createdAt:'2026-12-23T04:28:56.001Z'}, {createdAt:'2026-12-23T04:28:57Z'},
  ];
  assert.deepEqual(notesAfterSubmission(messages,at),messages.slice(3));
  assert.deepEqual(notesAfterSubmission(messages,null),[]);
});

test('ticket summaries keep the application, mixed instructions and attachments, not routine follow-ups', () => {
  const submitted='2026-12-23T04:28:56.000Z';
  const messages=[
    {id:'request',ticketNo:2,text:'还没好吗？',attachmentCount:0},
    {id:'progress',text:'修改稿画好了吗？',attachmentCount:0},
    {id:'with-file',text:'请快一点',attachmentCount:1},
    {id:'mixed',text:'还没好吗？底部白字不要去掉',attachmentCount:0},
    {id:'thanks',text:'谢谢你！',attachmentCount:0},
  ].map(m=>({...m,createdAt:'2026-12-23T04:29:00Z'}));
  const file={name:'标注.png',url:'/file',size:100};
  const full=messages.map(({attachmentCount,...m})=>({...m,attachments:attachmentCount ? [file] : []}));
  for (const {notes,chat} of [ticketMessageSummary(messages),ticketMessageSummary(full)]) {
    assert.deepEqual(notes.map(m=>m.id),['request','with-file','mixed']);
    assert.deepEqual(chat.map(m=>m.id),['progress','thanks']);
    assert.deepEqual(notesAfterSubmission<typeof notes[number]>(notes,submitted).map(m=>m.id),['with-file','mixed']);
  }
});

test('an acknowledgement after dispatch is chat, not a new instruction after submission', () => {
  const submitted='2026-12-23T04:28:56.000Z';
  const application={ticketNo:1,text:'整单不要镂空',attachmentCount:0,createdAt:'2026-12-23T04:28:00Z'};
  const replies=['好的！','右下角保留镂空','收到了','好的，保留签名','收到'].map((text,index)=>
    ({text,attachmentCount:index===4 ? 1 : 0,createdAt:'2026-12-23T04:29:00Z'}));
  assert.equal([replies[0],replies[2]].every(isTicketChat),true);
  assert.equal(replies.every(isTicketChat),false);
  for (const ticketState of ['working','resolved'] as const) {
    const messages=[{...application,ticketState},...replies];
    const full=messages.map(({attachmentCount,...m})=>({...m,attachments:attachmentCount ? [{name:'标注.png',url:'/file',size:100}] : []}));
    for (const {notes,chat} of [ticketMessageSummary(messages),ticketMessageSummary(full)]) {
      assert.deepEqual(chat.map(m=>m.text),['好的！','收到了']);
      assert.deepEqual(notesAfterSubmission<typeof notes[number]>(notes,submitted).map(m=>m.text),['右下角保留镂空','好的，保留签名','收到']);
    }
  }
  assert.equal(ticketMessageSummary([{...application,ticketState:'open' as const},replies[0]]).notes.length,2);
  assert.equal(ticketMessageSummary([replies[0]]).notes.length,1);
});
