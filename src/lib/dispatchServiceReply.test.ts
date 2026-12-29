import assert from 'node:assert/strict';
import test from 'node:test';
import { suggestServiceReply, type ServiceReplyFacts } from './dispatchServiceReply';

const facts:ServiceReplyFacts={status:'in_progress',hollow:false,delivery:'psd',stage:'working',revision:'a'.repeat(64)};
const message=(text:string)=>({id:'latest',role:'buyer' as const,isOwn:false,text,attachments:[],beforeDelivery:true});
function conversation(text:string,changes:Partial<ServiceReplyFacts>={}) {
  return {canSend:true,workingTask:null,replyFacts:{...facts,...changes},messages:[message(text)]};
}

test('suggests only the confirmed order selection, not a promise about the final artwork',()=>{
  const psd=suggestServiceReply(conversation('请问，这单包含 PSD 吗？'),'in_progress');
  assert.deepEqual(psd,{text:'这单选的是高清成稿和分层 PSD。',replyToMessageId:'latest',replyFactsRevision:facts.revision});
  assert.match(suggestServiceReply(conversation('有分层文件吗？',{delivery:'image'}),'in_progress')!.text,/不含分层 PSD/);
  assert.equal(suggestServiceReply(conversation('有PSD吗',{delivery:null}),'in_progress'),null);
  assert.match(suggestServiceReply(conversation('这张图是镂空的吗？'),'in_progress')!.text,/实底/);
  assert.match(suggestServiceReply(conversation('这单是实底还是镂空？',{hollow:true}),'in_progress')!.text,/镂空/);
});

test('states the template selection without guessing the format of an uploaded PSD or promising its use',()=>{
  const source='这单用的哪个 PSD 模板？', format='这单是全屏图还是非全屏图？';
  const answer=(text:string,changes:Partial<ServiceReplyFacts>)=>suggestServiceReply(conversation(text,changes),'in_progress');
  for (const text of [source,'是我上传的模板吗？']) {
    assert.equal(answer(text,{template:'custom'})?.text,'订单里选的是您上传的 PSD 模板。');
    assert.equal(answer(text,{template:'通用'})?.text,'订单里选的是非全屏图通用 PSD 模板。');
  }
  assert.equal(answer(format,{template:'全屏图'})?.text,'订单里选的是全屏图（菲林壳）通用 PSD 模板。');
  assert.equal(answer(format,{template:'custom'}),null);
  for (const text of [source,format]) {
    assert.equal(answer(text,{}),null);
    assert.equal(answer(text,{template:'通用',delivery:'image'}),null);
    assert.equal(answer(text,{template:'通用',delivery:null}),null);
  }
  for (const text of ['模板套好了吗？','已按模板分层了吗？','是我上传的模板吗？请重新分层'])
    assert.equal(answer(text,{template:'custom'}),null,text);
  const ctx=conversation(source,{template:'custom'});
  assert.equal(suggestServiceReply({...ctx,messages:[...ctx.messages,{...message(format),id:'more'}]},'in_progress'),null);
});

test('progress follows the recorded stage, without an ETA or a claim of delivery',()=>{
  for (const [stage,expected] of [['assigned',/需求已收到/],['working',/正在制作/],['review',/还在处理中/]] as const) {
    const proposed=suggestServiceReply(conversation('请问还需要多久？',{stage}),'in_progress');
    assert.match(proposed!.text,expected);
    assert.doesNotMatch(proposed!.text,/审核|提审|队列|接手|马上|小时|分钟|已经交付|已通过|保证|今天|明天/);
  }
  assert.equal(suggestServiceReply(conversation('进度怎么样？',{stage:null}),'in_progress'),null);
});

test('only the current unambiguous after-sale ticket can get a progress suggestion',()=>{
  const ticket={...message('保留原字'),id:'ticket',beforeDelivery:false,ticketNo:2,ticketState:'working' as const};
  const last={...message('修改稿做好了吗？'),beforeDelivery:false,quotedTicket:2};
  const ctx={canSend:true,messages:[ticket,last],workingTask:{ticketNo:2,status:'review'},
    replyFacts:{...facts,status:'completed',stage:'review' as const},ticketProgress:{ticketNo:2,stage:'review' as const,reviewCount:1}};
  assert.match(suggestServiceReply(ctx,'completed')!.text,/修改稿.*处理中/);
  assert.equal(suggestServiceReply({...ctx,messages:[ticket,{...last,text:'有 PSD 吗？'}]},'completed'),null);
  assert.equal(suggestServiceReply({...ctx,messages:[ticket,{...last,quotedTicket:1}]},'completed'),null);
  assert.equal(suggestServiceReply({...ctx,messages:[{...ticket,ticketNo:1},ticket,last]},'completed'),null);
  assert.equal(suggestServiceReply({...ctx,ticketProgress:{...ctx.ticketProgress,stage:'paused'}},'completed'),null);
  assert.equal(suggestServiceReply({...ctx,workingTask:null},'completed'),null);
});

test('repair replies do not disclose internal submissions or imply delivery',()=>{
  const ticket={...message('保留原字'),id:'ticket',beforeDelivery:false,ticketNo:2,ticketState:'working' as const};
  const ctx={canSend:true,workingTask:{ticketNo:2,status:'review'},replyFacts:{...facts,status:'completed',stage:'review' as const}};
  const answer=(text:string,reviewCount=2,quotedTicket=2)=>suggestServiceReply({...ctx,
    messages:[ticket,{...message(text),beforeDelivery:false,quotedTicket}],ticketProgress:{ticketNo:2,stage:'review',reviewCount}},'completed');
  const question='这张工单提审了几次？';
  assert.equal(answer(question+'改好了吗？')?.text,'您可以在订单里查看已收到的稿件。修改稿还在处理中，完成后会发给您。');
  assert.equal(answer(question,0)?.text,answer(question,2)?.text);
  assert.equal(answer(question,2,1),null);
  assert.equal(suggestServiceReply(conversation(question),'in_progress'),null);
  for (const text of ['第几次了？','画师改了几次？','审核通过了吗？','已经交付了几次？','改好了吗？不要镂空'])
    assert.equal(answer(text),null,text);
  assert.match(answer('修改稿已交付了吗？')!.text,/处理中/);
  assert.match(suggestServiceReply(conversation('画师接手了吗？',{stage:'assigned'}),'in_progress')!.text,/还没开始制作/);
});

test('mixed requests suppress suggestions and recommendations never repeat the previous answer',()=>{
  for (const text of ['这单有PSD吗？要退款','什么时候交付，能改成实底吗？','不要镂空','要镂空吗？','请暂停制作',
    '能不能转人工','我想投诉','要实底。这单有PSD吗？','快一点','有PSD吗，保留签名','取消订单','好的','做得太慢了'])
    assert.equal(suggestServiceReply(conversation(text),'in_progress'),null,text);
  const ctx=conversation('有 PSD 吗？');
  const last=ctx.messages[0];
  const prior=suggestServiceReply(ctx,'in_progress')!;
  const admin={...message(prior.text),id:'answered',role:'admin' as const};
  for (const messages of [[admin],[admin,last],[{...message('右下角要改'),id:'older'},last],
    [{...last,isOwn:true}],[{...last,attachments:[{name:'稿.png',url:'img',size:4}]}]])
    assert.equal(suggestServiceReply({...ctx,messages},'in_progress'),null);
});

test('missing or stale facts, blocked work and read-only access suppress suggestions',()=>{
  const ctx=conversation('有 PSD 吗？');
  assert.equal(suggestServiceReply(ctx,'delivered'),null);
  for (const change of [{canSend:false},{workingTask:undefined},{replyFacts:undefined},{intervention:{}},
    {cancellationPending:true},{productionWait:{until:'2026-12-23T07:00:00Z'}},{replyFacts:{...facts,revision:''}}])
    assert.equal(suggestServiceReply({...ctx,...change},'in_progress'),null);
});

test('combines up to three consecutive answerable buyer questions, once per answer and in question order',()=>{
  const ctx=conversation('这单是实底还是镂空？');
  const progress={...message('请问画到哪了？'),id:'progress'};
  const files={...message('有PSD吗？'),id:'files'};
  const latest=ctx.messages[0];
  const recommend=(messages:typeof ctx.messages)=>suggestServiceReply({...ctx,messages},'in_progress');
  const two=recommend([progress,files]);
  assert.deepEqual(two,{text:'这张图正在制作中。这单选的是高清成稿和分层 PSD。',
    replyToMessageId:'files',replyFactsRevision:facts.revision});
  assert.deepEqual(recommend([progress,files,latest]),{text:two.text+'工艺选的是实底，不镂空。',
    replyToMessageId:'latest',replyFactsRevision:facts.revision});
  assert.deepEqual(recommend([progress,files,message('多久能出图？')]),{...two,replyToMessageId:'latest'});
  assert.deepEqual(recommend([message('请问还要多久？这单包含 PSD 吗？')]),{...two,replyToMessageId:'latest'});
  assert.equal(recommend([message('是实底吗？这单有PSD吗？')])?.text,'工艺选的是实底，不镂空。这单选的是高清成稿和分层 PSD。');
  assert.deepEqual(recommend([progress,message('画好没？有PSD吗？')]),{...two,replyToMessageId:'latest'});
  for (const text of ['画好没？有PSD吗？改成全屏图','画完了吗？请问能不能退款？','画完了吗？有PSD吗？是实底吗？还有多久？'])
    assert.equal(recommend([message(text)]),null,text);
  assert.equal(recommend([progress,files,latest,{...message('多久能出图？'),id:'fourth'}]),null);
  const admin={...message(two.text),role:'admin' as const,id:'answered'};
  for (const turn of [[progress,files],[files,progress],[files,latest],[files]])
    assert.equal(suggestServiceReply({...ctx,messages:[admin,...turn]},'in_progress'),null);
  assert.deepEqual(suggestServiceReply({...ctx,messages:[message('改成蓝色'),{...admin,text:'已记录。'},progress,files]},'in_progress'),two);
});

test('never skips a buyer instruction, attachment, unknown fact or context change to answer the rest',()=>{
  const ctx=conversation('这单有PSD么？');
  const first={...message('还有多久能做好？'),id:'first'};
  const last=ctx.messages[0];
  for (const change of [{text:'右下角不要改了'},{text:'要镂空'},{text:'有分层吗？不要镂空'},{text:'请问能退款吗？'},
    {text:'暂停制作'},{text:'你们几点上班？'},{text:'收到'},{id:'ticket-old'},{id:''},{isOwn:true},
    {attachments:[{name:'细节.png',url:'img',size:3}]},{beforeDelivery:false},{quotedTicket:1},{ticketNo:1}]) {
    const messages=[first,{...message('这张图是实底吗？'),id:'second',...change},last];
    assert.equal(suggestServiceReply({...ctx,messages},'in_progress'),null,JSON.stringify(change));
  }
  for (const change of [{replyFacts:{...facts,stage:null}},{replyFacts:{...facts,delivery:null}},{intervention:{}},
    {cancellationPending:true},{productionWait:{until:'2026-12-23T07:00:00Z'}}])
    assert.equal(suggestServiceReply({...ctx,...change,messages:[first,last]},'in_progress'),null);
});

test('after-sale progress can only combine buyer questions on the same active ticket and receipt stage',()=>{
  const ticket={...message('补上底色'),id:'ticket',beforeDelivery:false,ticketNo:2,ticketState:'working' as const};
  const first={...message('修稿进度怎么样？'),id:'first',beforeDelivery:false,quotedTicket:2};
  const latest={...message('修改稿做好了吗？'),beforeDelivery:false,quotedTicket:2};
  const ctx={canSend:true,workingTask:{ticketNo:2,status:'review'},replyFacts:{...facts,status:'delivered',stage:'review' as const},
    ticketProgress:{ticketNo:2,stage:'review' as const,reviewCount:1}};
  const expected={text:'修改稿还在处理中，完成后会发给您。',replyToMessageId:latest.id,replyFactsRevision:facts.revision};
  assert.deepEqual(suggestServiceReply({...ctx,messages:[ticket,first,latest]},'delivered'),expected);
  assert.deepEqual(suggestServiceReply({...ctx,messages:[ticket,{...first,quotedTicket:null},latest]},'delivered'),expected);
  for (const change of [{quotedTicket:1},{text:'含PSD吗？'},{beforeDelivery:true},{afterReceipt:true},{text:'请把字放大些'}])
    assert.equal(suggestServiceReply({...ctx,messages:[ticket,{...first,...change},latest]},'delivered'),null);
  const other={...ticket,id:'old',ticketNo:3,ticketState:'resolved' as const};
  const admin={...message('已处理'),role:'admin' as const,id:'answered',beforeDelivery:false};
  assert.equal(suggestServiceReply({...ctx,messages:[ticket,other,admin,{...first,quotedTicket:null},latest]},'delivered'),null);
  assert.equal(suggestServiceReply({...ctx,messages:[ticket,first,other,latest]},'delivered'),null);
});
