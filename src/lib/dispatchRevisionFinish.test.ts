import assert from 'node:assert/strict';
import test from 'node:test';
import { automaticRepairBrief, completionRevisionText, revisionFinish, revisionHollow, requestedHollow, suggestedRepair } from './dispatchRevisionFinish';

test('automatic briefs require a whole-print instruction or an exact known repair',()=>{
  const brief=(text:string,attachments:unknown[]=[])=>automaticRepairBrief({text,attachments});
  for (const text of ['整单不要镂空','这单改成实底','请整张图改成镂空','请补齐镜头遮挡的图案','清理边缘白边']) assert.ok(brief(text),text);
  for (const text of ['不要镂空','背景镂空','整单背景不要镂空','整单改为实底吗？','整单不要镂空，右下角改一下','整单不要镂空，退款','“整单不要镂空”'])
    assert.equal(brief(text),'',text);
  assert.equal(brief('整单不要镂空',[{}]),'');
});

test('the occlusion shortcut preserves a separate whole-print decision in either order', () => {
  for (const [instruction, expected] of [
    ['整单不要镂空。',false], ['这单不要镂空，保留红字',false], ['请整张图改为实底',false],
    ['整单恢复镂空。',true], ['整张图要镂空',true], ['这单改成镂空，去掉白边',true],
  ] as const) {
    for (const note of [`${instruction}\n${completionRevisionText}`,`${completionRevisionText}\r\n${instruction}`]) {
      assert.equal(requestedHollow(note),expected,note);
      assert.deepEqual(revisionFinish({revisionHollow:!expected},note),{revisionHollow:expected},note);
      assert.equal(suggestedRepair([{text:note,attachments:[]}]),'',note);
    }
  }
  const conflict=`整单不要镂空。\n${completionRevisionText}\n整单恢复镂空。`;
  assert.equal(requestedHollow(conflict),'conflict');
  assert.throws(()=>revisionFinish({revisionHollow:true},conflict),/工艺冲突/);
});

test('a shortcut alone, local edit, quote or modified shortcut does not override the print', () => {
  const completion=completionRevisionText;
  for (const note of [completion,`左下角不要镂空\n${completion}`,`这单文字不要镂空\n${completion}`,
    `“整单不要镂空”\n${completion}`,`整张图不要镂空吗？\n${completion}`,`效果图不要镂空\n${completion}`,
    `整单不要镂空。\n${completion}印刷另说`, `整单不要镂空。${completion}`]) {
    assert.equal(requestedHollow(note),undefined,note);
    assert.deepEqual(revisionFinish({revisionHollow:true},note),{revisionHollow:true},note);
  }
});

test('full-canvas backing and no transparency are print instructions, not a colour-only repair',()=>{
  for (const text of ['把原图的绿色底铺满整张，别再留透明区域。','请把底色铺满整个画布，不要留透明的地方。',
    '全图不留透明区域','请把原来的浅绿背景铺满全图，保留左下角的字']) {
    assert.equal(requestedHollow(`${text}\n${completionRevisionText}`),false,text);
    assert.equal(suggestedRepair([{text,attachments:[]}]),'',text);
  }
  assert.equal(requestedHollow('整单恢复镂空，整张不要留透明区域'),'conflict');
  for (const text of ['请把绿色底铺满左下角','只改效果图，把绿色底铺满整张','绿色底铺满整张吗？',
    '把绿色底铺满整张，文字要镂空','别再留透明区域','不要把背景铺满整张','文字写上“绿色底铺满整张”'])
    assert.equal(requestedHollow(text),undefined,text);
});

test('only a single complete, unambiguous buyer request can prefill an editable repair', () => {
  const message = (text:string) => ({text,attachments:[]});
  const suggest = (text:string) => suggestedRepair([message(text)]);
  assert.equal(requestedHollow(suggest('不用镂空了，谢谢')), false);
  assert.equal(requestedHollow(suggest('请整单恢复镂空。')), true);
  assert.match(suggest('麻烦帮我补全摄像头挡住的图案'), /镜头遮挡/);
  assert.match(suggest('去掉边缘的白边。'), /保留原有白色图案/);
  assert.equal(suggestedRepair([]),'');
  assert.equal(suggestedRepair([message('改为实底'),message('谢谢')]),'');
  assert.equal(suggestedRepair([{text:'改为实底',attachments:[{}]}]),'');
  for (const note of ['不要镂空，恢复镂空','不要镂空？','左下角改实底','文字不镂空','整单实底，保留原字',
    '不要镂空，补上底色','加一层底色，不要镂空','不要镂空，效果图也不要镂空','要加上原图上的底色',
    '不要镂空\n其他不动','补全镜头\n遮挡的部分','改成绿色','帮我去掉白色图案','']) assert.equal(suggest(note),'',note);
});

test('a full-background correction survives subsequent unrelated notes and can be reversed', () => {
  const feedback = [
    '要加上原图上 的底色',
    '就在原本做好的文件上加一层底色上去就行了，',
    '效果图就不要镂空的透明的就带原图底色',
    '就加一次底色层',
    '加一层底色图。不要镂空的',
    '就不需要镂空来，效果图也不需要镂空',
  ];
  let checks = {};
  for (const note of feedback) {
    checks = revisionFinish(checks, note);
    assert.equal(revisionHollow(checks), false, note);
  }
  for (const note of ['不要镂空', '不镂空', '整单不镂空', '不用镂空的了', '背景不用镂空了', '改成实底',
    '不要镂空了，效果图也不要镂空', '不要镂空，补上底色', '加一层底色，不要镂空，其他不动',
    '不要镂空，谢谢！', '实底', '保留原字，整单不要镂空', '请做实底', ...feedback.slice(4)]) {
    assert.equal(revisionHollow(revisionFinish(null, note)), false, note);
  }
  assert.deepEqual(revisionFinish(checks, '左下角再加一个字'), {revisionHollow:false});
  assert.deepEqual(revisionFinish(checks, '恢复镂空'), {revisionHollow:true});
  assert.equal(requestedHollow('请整单恢复镂空。'), true);
  assert.equal(requestedHollow('要镂空，谢谢'), true);
  assert.equal(requestedHollow('镂空'), true);
  assert.equal(requestedHollow('保留上次的字，背景用实拍里那一整片浅绿。'), undefined);
});

test('a leading print instruction survives independent artwork edits without losing their text',()=>{
  for (const note of ['整单不要镂空\n保留左下角','整单改成实底，左下角文字保留','请整张不要镂空。去掉右下角的小字',
    '不要镂空，保留红字','整单改成实底，补齐镜头遮挡的图案，去掉白边']) {
    assert.equal(requestedHollow(note),false,note);
    assert.deepEqual(revisionFinish({revisionHollow:true},note),{revisionHollow:false},note);
    assert.equal(suggestedRepair([{text:note,attachments:[]}]),'',note);
  }
  assert.equal(requestedHollow('全图恢复镂空，保留签名和花纹'),true);
  assert.equal(requestedHollow('整单改成实底，保留文字，整单恢复镂空'),'conflict');
  for (const note of ['整单实底，保留镂空的部分','整单不要镂空，保留文字可以吗？','如果方便，整单不要镂空，保留红字',
    '右下角不要镂空，保留文字','整单实底，去掉这行字就行，不要改工艺','整单实底，保留文字里的“不要镂空”'])
    assert.equal(requestedHollow(note),undefined,note);
});

test('do not infer a whole-print change from a local edit, question, quote or preview', () => {
  for (const note of [undefined, '', '加一层底色', '文字不要镂空', '右下角，别镂空', '不要改镂空', '不要改成实底',
    '文字不镂空', '请不要改镂空', '效果图不镂空', '只改效果图，不要镂空', '效果图不要镂空，印刷仍镂空', '如果能做到，就不要镂空', '不要镂空？',
    '“不要镂空”这句取消', '不要镂空，背景还是要镂空', '底色图层要隐藏', '底色先不要镂空，其他不动',
    '保留原字，不要镂空', '如果方便，整单不要镂空', '实底？', '只是问下，整单不要镂空？']) {
    assert.deepEqual(revisionFinish({hollow:false}, note), {}, note);
    assert.deepEqual(revisionFinish({revisionHollow:true}, note), {revisionHollow:true}, note);
  }
  assert.equal(revisionHollow({revisionHollow:'false'}), undefined);
  assert.throws(() => revisionFinish(null, '整单不要镂空\n整单恢复镂空'), /工艺/);
  assert.throws(() => revisionFinish(null, '不要镂空，恢复镂空。'), /工艺/);
  assert.throws(() => revisionFinish(null, '整单恢复镂空。整单不镂空。'), /工艺/);
});
