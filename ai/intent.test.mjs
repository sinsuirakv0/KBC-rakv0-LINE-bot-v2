import test from 'node:test';
import assert from 'node:assert/strict';
import {classify} from './intent.mjs';
const ref={kind:'unit',status:'ok',id:0,name:'ネコ',form:'f',level:30};
const active={lastRefs:[ref],turns:[{question:'ネコのステータス',reply:'体力：1,700',references:[ref]}]};
const inactive={lastRefs:[ref],turns:[...active.turns,{question:'おはよ',reply:'おはよう',references:[]}]};
const reactions=[
  'え？','何言ってんの？','なんでキャラ検索したん？','それ違うよ','そんなこと聞いてない',
  'ねえ、それどういう意味？','今日、体力がない','体力ないよな？','キャラ濃いねw',
  '今日のステージ楽しかった！','自分のキャラの性格教えて','AIのステータスを教えて',
  'ネコちゃんのこと教えて','スマホの性能を比較して','KBCって何？','にゃんこ大戦争って面白い？',
  '雑談して','キャラ設定を考えて','キャラ検索しないで','それは違う、本能じゃない',
  'ゲームのレベル50になったよ','なんでそのステータスを回答したん？','何でネコの射程を検索した？',
  'なんで？','どうして？','ステータスじゃなくて普通に返事して','へぇ、すごい','それ強いね',
  'キャラ検索じゃなくて、ただ雑談したい','前のキャラの回答おかしいよ',
  'トランプのキャラってどんな性格？','体力は大丈夫？','AIの返答の特性を教えて','自分ってどんなキャラ？','KBCでキャラ検索じゃないってw','KBCのキャラを検索してって言ってない','それはステータスじゃないよね？','検索しなくていいよ','ID 1234って何？'
];
const queries=[
  'ネコのステータス','KBCでID 0の第1形態、Lv30の体力と攻撃力だけを調べて。',
  'ネコムートってどんなキャラ？','ルーノスってどんなキャラ？','黒キャスの射程','ネコムートの攻撃力',
  '敵キャラの基本性能を教えて','ステージの敵構成を調べて','にゃんこ大戦争のキャラの能力値',
  '/unit ネコ lv30 f','/enemy わんこ','ID 42 第3形態 Lv30','ネコの性能を比較して'
];
for(const q of reactions)test('雑談/反応は検索しない: '+q,()=>{
  for(const ctx of [{},active,inactive]){
    const r=classify(q,ctx);assert.equal(r.kbc,false,q);assert.equal(r.requireKbc,false,q);assert.deepEqual(r.contextRefs,[]);
  }
});
for(const q of queries)test('明示的なKBC質問は検索: '+q,()=>{
  assert.equal(classify(q).kbc,true,q);
});
test('直前の成功した検索のみ短い追加質問の対象にする',()=>{
  for(const q of ['じゃあLv50なら？','じゃあ攻撃力は？','それ強い？','射程は？']){
    assert.equal(classify(q,active).kbc,true,q);assert.equal(classify(q,inactive).kbc,false,q);assert.equal(classify(q,{}).kbc,false,q);
  }
  assert.equal(classify('じゃあLv50なら？',active).levelFollow,true);
  const r=classify('さっきのキャラのLv50の体力教えて',inactive);
  assert.equal(r.kbc,true);assert.equal(r.contextRefs[0].id,0);
  assert.equal(classify('何言ってるの？',active).complex,false);
});

test('挨拶・ひらがな・途中の句読点を含むレベル指定は正しい名前で検索する',()=>{
  for(const q of ['おはよう！ にゃんまのlv50、のせいのう。みたい','にゃんまのＬｖ５０ の性能を見たい','こんにちは、にゃんまレベル50 すてーたす','にゃんまLv50 能力値']){
    const r=classify(q);
    assert.equal(r.kbc,true,q);
    assert.deepEqual({query:r.directUnit.query,level:r.directUnit.level,form:r.directUnit.form},{query:'にゃんま',level:50,form:'auto'},q);
  }
  assert.equal(classify('にゃんまLv50 攻撃力').kbc,true);
  assert.equal(classify('にゃんまLv50 攻撃力').directUnit,null);
  for(const q of ['おはよう！ 体力がない','自分のLv50の性能みたい','ゲームのレベル50になったよ','スマホの性能を教えて','AIのLv50の性能を見たい','にゃんまのLv50の性能なんて聞いてない','にゃんまのLv50の性能を検索しないで','今日レベル50だけど体力ない']){
    assert.equal(classify(q,active).kbc,false,q);
    assert.equal(classify(q,active).directUnit,null,q);
  }
});
