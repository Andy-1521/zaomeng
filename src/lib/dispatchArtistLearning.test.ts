import assert from 'node:assert/strict';
import test from 'node:test';
import { artistCheckIds, type ArtistCheckId } from './dispatchArtistChecks';
import { inferArtistCheck } from './dispatchArtistLearning';

const returned = {version:3, source:'worker', submittedById:'worker-a', checks:{flatStage:'preview'}};
const adopted = {...returned, version:7, checks:{flatStage:'approved'}};
const review = {kind:'revise', version:returned.version, note:'文字有错别字。', checkArtistId:'worker-a', artistCheck:null};

test('a concrete return followed by the same artist’s adopted revision yields only a known reminder', () => {
  const cases: Record<ArtistCheckId, string[]> = {
    lettering: ['文字有错别字。', '底部英文拼写错误，请按原图修正。', '左上角的文字漏字了', '文字方向反了', '字母写错了'],
    orientation: ['主体朝向反了。', '画面左右颠倒', '人物左右画反了，请对照原图修改。', '主体方向错误'],
    edges: ['图案边缘有明显白边。', '拼接处错位了', '右下角边缘有毛刺', '镜头孔位偏移', '边缘断线了'],
    whiteInk: ['白墨通道缺失。', '白墨版黑白反了', '镂空区有白墨残留', '白墨通道反了，请修正。', '实印区被误镂空了'],
  };
  for (const id of artistCheckIds) {
    for (const note of cases[id]) {
      assert.equal(inferArtistCheck({...review,note},returned,adopted),id);
    }
  }
});

test('do not turn preferences, questions, corrections, quoted text or ambiguous issues into reminders', () => {
  for (const note of [
    '', '  ', '不要镂空', '这单做实底，白墨按客户要求来', '白墨太多', '保持白边', '请左右翻转', '边缘再调整一下',
    '文字没有错别字。', '不是文字错了', '边缘无白边', '不要出现白边', '没有说白墨反了', '文字有错别字？', '白墨通道反了吗',
    '请问边缘有白边', '可能主体朝向反了', '如果文字有错别字，请修正', '原图文字有错别字', '买家说“主体朝向反了”',
    '保留“文字有错别字”这行字', '文字有错别字，已核对无误。', '文字有错别字。\n上句发错了', '文字有错别字，拼接处错位',
    '白墨通道缺失，客户不需要白墨', '核对文字、边缘、方向和白墨', '主体有问题', '请复核原图', '字错了还是方向反了',
    '仅本单：文字有错别字', '私有备注：文字有错别字，联系 sample@example.test', '错别字'.repeat(1000),
  ]) assert.equal(inferArtistCheck({...review,note},returned,adopted),undefined);
});

test('only an explicit review return tied to the submitted version is eligible; manual selections win', () => {
  for (const kind of ['supplement','buyer','plate','reassign','unknown']) {
    assert.equal(inferArtistCheck({...review,kind},returned,adopted),undefined);
  }
  assert.equal(inferArtistCheck({...review,version:4},returned,adopted),undefined);
  assert.equal(inferArtistCheck({...review,artistCheck:'edges'},returned,adopted),undefined);
  for (const checkArtistId of [null,undefined,'','worker-b']) {
    assert.equal(inferArtistCheck({...review,checkArtistId},returned,adopted),undefined);
  }
  assert.equal(inferArtistCheck(review,undefined,adopted),undefined);
  assert.equal(inferArtistCheck(review,returned,null),undefined);
});

test('a prior selection, unreviewed draft, handoff, legacy upload or human correction is not evidence', () => {
  for (const version of [2,3,NaN,Infinity,7.5]) {
    assert.equal(inferArtistCheck(review,returned,{...adopted,version}),undefined);
  }
  for (const patch of [
    {source:'replacement'}, {source:'legacy'}, {source:'artist'}, {submittedById:null}, {submittedById:''},
    {submittedById:'worker-b'}, {checks:{supersededBeforeReview:true}},
  ]) {
    assert.equal(inferArtistCheck(review,{...returned,...patch},adopted),undefined);
    assert.equal(inferArtistCheck(review,returned,{...adopted,...patch}),undefined);
  }
  assert.equal(inferArtistCheck(review,returned,{...adopted,checks:{flatStage:'preview'}}),undefined);
});
