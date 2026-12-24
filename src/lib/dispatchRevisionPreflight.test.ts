import assert from 'node:assert/strict';
import test from 'node:test';
import { revisionPreflight } from './dispatchRevisionPreflight';
import { notesAfterSubmission, type ReviewBuyerMessage } from './dispatchTicketMessages';

const time=(n:number)=>new Date(1_800_000_000_000+n*1000).toISOString();
const file=(name:string)=>`https://files.invalid/dispatch-review/job/${name}?signature=first`;
const draft=(version:number, status='review')=>({
  version,status,source:'worker',createdAt:time(version),effectUrl:file(`effect-${version}.png`),
  psdUrl:file(`psd-${version}.psd`),comparisonUrl:file(`comparison-${version}.jpg`),
  checks:{photoshopReopened:true,templateApplied:true,hollow:true},
});
const note=(text:string):ReviewBuyerMessage=>({id:'n',role:'buyer',text,createdAt:time(8),attachmentCount:0});
const work={version:5,deliveryVersion:1};
const order={hollow:true,imageOnly:false,templateKind:'preset',decisions:[{selected:2,deliveryVersion:1}],
  drafts:[draft(2,'approved'),draft(4,'returned'),draft(5,'returned')]};

test('PSD and manual PSD-only replacement preserve the actual picture submission time',()=>{
  const flat={...draft(7,'approved'),psdUrl:null,flatApprovedAt:time(7),checks:{flatStage:'preview'}};
  const approved={...draft(10),effectUrl:flat.effectUrl.replace('first','renewed'),
    checks:{...draft(10).checks,flatStage:'approved',flatVersion:7}};
  const item={...order,drafts:[...order.drafts,flat,approved]};
  for (const shown of [approved,{...approved,version:12,source:'replacement',psdUrl:file('psd-replacement.psd')}]) {
    const result=revisionPreflight(item,work,shown);
    assert.equal(result.picture.version,7);
    assert.deepEqual(notesAfterSubmission([note('笔画保留')],result.picture.createdAt),[note('笔画保留')]);
    assert.deepEqual(result.warnings,[]);
  }
  const changed=revisionPreflight(item,work,{...approved,effectUrl:file('effect-changed.png')});
  assert.match(changed.warnings.join(''),/无法对应已确认的平面稿/);
});

test('matches the actual delivery choice and returned draft only, not another ticket or an unseen upload',()=>{
  const recent=draft(10);
  const obsolete={...draft(8,'returned'),checks:{supersededBeforeReview:true}};
  const review={...order,drafts:[...order.drafts,obsolete,recent]};
  const [delivered,other,returned]=order.drafts;
  assert.deepEqual(revisionPreflight(review,work,{...recent,effectUrl:other.effectUrl,psdUrl:obsolete.psdUrl}).warnings,[]);
  const reused={...recent,effectUrl:returned.effectUrl,psdUrl:delivered.psdUrl.replace('first','renewed')};
  const report=revisionPreflight(review,work,reused).warnings;
  assert.match(report[0],/效果图与退回稿 V5 相同/);
  assert.match(report[1],/PSD 沿用已交付稿 V2/);
  assert.deepEqual(revisionPreflight(review,work,returned).warnings,[]);
  assert.deepEqual(revisionPreflight(review,work,{...recent,effectUrl:returned.effectUrl,psdUrl:returned.psdUrl}).warnings,
    ['效果图和 PSD 与退回稿 V5 相同']);
});

test('different uploads can have identical flat file digests, empty metadata is not evidence',()=>{
  for (const digest of ['a'.repeat(64),'',undefined,'invalid']) {
    const checks={flatSha256:digest};
    const result=revisionPreflight({...order,imageOnly:true,drafts:[{...draft(5,'returned'),checks}]},work,{...draft(6),checks});
    assert.equal(result.warnings.length,digest?.length===64 ? 1 : 0);
  }
  const effectUrl='/api/dispatch/orders/1/approved-effect?version=';
  assert.deepEqual(revisionPreflight({...order,drafts:[{...draft(5,'returned'),effectUrl:effectUrl+1}]},work,
    {...draft(6),effectUrl:effectUrl+2}).warnings,[]);
});

test('PSD-only work calls for a layer check, while an unchanged PSD and legacy exceptions still warn',()=>{
  const base=order.drafts[2];
  const shown={...draft(10),effectUrl:base.effectUrl,checks:{...base.checks,singleReview:true,layersOnlyRevision:true,
    revisionException:'原画不变，仅按要求核对或修改 PSD 分层：单独拆出文字'}};
  const expected='画师标注画面不变，请核对 PSD 分层';
  assert.deepEqual(revisionPreflight(order,work,shown).warnings,[expected]);
  assert.deepEqual(revisionPreflight(order,work,{...shown,psdUrl:base.psdUrl}).warnings,
    ['效果图和 PSD 与退回稿 V5 相同',expected]);
  assert.deepEqual(revisionPreflight(order,work,{...shown,checks:{...shown.checks,singleReview:false}}).warnings,
    ['效果图与退回稿 V5 相同','返修未能原位对照，请核对改动范围']);
});

test('only changing the effect calls out the retained PSD; image-only and unrelated uploads stay quiet',()=>{
  const previous=draft(7,'superseded');
  const shown={...draft(10),source:'replacement',psdUrl:previous.psdUrl};
  const item={...order,drafts:[previous]};
  assert.match(revisionPreflight(item,work,shown).warnings.join(''),/PSD 仍是 V7/);
  assert.deepEqual(revisionPreflight({...item,imageOnly:true},work,shown).warnings,[]);
  assert.deepEqual(revisionPreflight(item,work,{...shown,psdUrl:file('psd-new.psd')}).warnings,[]);
});

test('latest explicit finish outranks prior instructions, but neither chat nor local edits redefine it',()=>{
  const shown=draft(10);
  const notes=[note('整单不要镂空'),note('修改稿画好了吗？'),note('文字不要镂空')];
  assert.match(revisionPreflight(order,work,shown,notes).warnings.join(''),/买家要求实底，稿件标注镂空/);
  assert.deepEqual(revisionPreflight(order,work,shown,[...notes,note('恢复镂空')]).warnings,[]);
  assert.match(revisionPreflight(order,work,shown,[note('整单不要镂空，整单恢复镂空')]).warnings.join(''),/冲突/);
  assert.deepEqual(revisionPreflight(order,work,shown,[note('效果图不要镂空，印刷仍镂空')]).warnings,[]);
});

test('preflight follows the visible proposal, not the superseded finish or a stale PSD proposal',()=>{
  const shown=draft(10);
  const checks={hollow:true,proposedHollow:false,flatStage:'preview'};
  const noteText=note('整单不要镂空');
  assert.deepEqual(revisionPreflight(order,work,{...shown,checks,psdUrl:null},[noteText]).warnings,[]);
  assert.deepEqual(revisionPreflight(order,work,{...shown,checks:{...shown.checks,singleReview:true,proposedHollow:false}},[noteText]).warnings,[]);
  assert.match(revisionPreflight(order,work,{...shown,checks:{...checks,flatStage:'approved'}},[noteText]).warnings[0],/买家要求实底，稿件标注镂空/);
  assert.match(revisionPreflight(order,work,{...shown,checks:{hollow:true,revisionHollow:false}},[noteText]).warnings[0],/本轮标注实底，画师自检记录为镂空/);
});

test('final worker evidence cannot be inferred from a flat preview or from manual submissions',()=>{
  const shown={...draft(10),comparisonUrl:null,checks:{templateApplied:false}};
  assert.deepEqual(revisionPreflight(order,work,shown).warnings,['缺少内部对比图','缺少 Photoshop 重开记录','制版记录显示未套用订单模板']);
  assert.deepEqual(revisionPreflight(order,work,{...shown,source:'artist'}).warnings,[]);
  assert.deepEqual(revisionPreflight(order,work,{...shown,psdUrl:null}).warnings,['缺少内部对比图']);
});
