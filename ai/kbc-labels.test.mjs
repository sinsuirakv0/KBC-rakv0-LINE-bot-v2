import test from 'node:test';
import assert from 'node:assert/strict';
import {statDisplay,renderStatus,canonicalizeReply,modelKbc} from './kbc-labels.mjs';
import {LabChat} from './chat.mjs';
function almis(){
 // Numerical fixture from the previous chat-lab answer (JP 16.1.1, Lv60).
 return {kind:'unit',status:'ok',id:99999,name:'神獣アルミス',form:'s',formNumber:3,level:60,
   stats:{hp:192000,attack:28800,attacks:[28800],dps:10666.67,range:350,speed:20,knockbacks:4,
     attackFrequencyFrames:81,rechargeFrames:3336,attackType:'範囲',cost:4950},abilities:[],targets:[]};
}
test('前回のLv60の数値をKBCの項目名・桁区切り・秒表記で表示',()=>{
 const ref=almis(),d=statDisplay(ref);
 for(const [k,v] of Object.entries({'体力':'192,000','攻撃力':'28,800','DPS':'10,667','射程':'350','速度':'20','KB':'4',
   'コスト':'4,950','攻撃頻度':'2.7秒','再生産':'111.2秒','攻撃特性':'範囲'}))assert.equal(d[k],v,k);
 assert.ok(!('攻撃範囲'in d));assert.ok(!('攻撃発生'in d));
 const reply=renderStatus('アルミスのLv60のステータス教えて！',[ref]);
 assert.match(reply,/体力：192,000/);assert.match(reply,/DPS：10,667/);
 assert.doesNotMatch(reply,/HP|移動速度|攻撃速度|生産コスト|再生産時間|ノックバック/);
 assert.equal(ref.stats.dps,10666.67);
 assert.equal(statDisplay(ref,{frames:true})['攻撃頻度'],'81F');
 assert.match(renderStatus('ステータスをF表記で',[ref]),/再生産：3336F/);
});
test('射程・城感知・攻撃範囲・攻撃発生は独立した項目',()=>{
 const r=almis();Object.assign(r.stats,{castleRange:500,ranges:[[200,650]],foreswingFrames:17});
 const d=statDisplay(r);
 assert.equal(d['射程/城感知'],'350/500');
 assert.equal(d['攻撃範囲'],'200〜650');
 assert.equal(d['攻撃発生'],'0.57秒');
 assert.equal(canonicalizeReply('攻撃範囲：200〜650',[r]),'攻撃範囲：200〜650');
 assert.equal(canonicalizeReply('攻撃範囲：350',[almis()]),'射程：350');
 assert.equal(canonicalizeReply('攻撃範囲：350〜650',[almis()]),'攻撃範囲：350〜650');
});
test('連続攻撃の各段と耐性をKBCの対応する項目に分類',()=>{
 const r=almis();Object.assign(r.stats,{attacks:[100,200],foreswings:[15,45],hitRanges:[[200,400],[300,600]],abilityHits:[true,false]});
 r.abilities=[{key:'slow-immune',label:'動きを遅くする無効',resistance:50},{key:'stop-immune',label:'動きを止める無効',resistance:100}];
 const d=statDisplay(r,{frames:true});
 assert.match(d['連続攻撃'],/1段 100 \/ 発生 15F \/ 範囲 200〜400 \/ 攻撃時の特性 有効/);
 assert.match(d['連続攻撃'],/2段 200 \/ 発生 45F/);
 assert.match(d['耐性'],/耐性（50%カット）/);
 assert.match(d['無効'],/動きを止める無効/);
 assert.ok(!('攻撃範囲'in d));
});
test('AIのコンテキストにも正式項目を送り、通常会話・未確定検索は改変しない',()=>{
 const ref=almis(),m=modelKbc(ref);
 assert.equal(m.表示項目.体力,'192,000');assert.ok(!('stats'in m));
 assert.equal(renderStatus('ステータスを比較',[ref]),null);
 assert.equal(renderStatus('ステータス教えて',[ref,{...ref,id:1}]),null);
 assert.equal(renderStatus('ステータス教えて',[ref,{status:'ambiguous'}]),null);
 assert.equal(canonicalizeReply('HPとは何か',[]),'HPとは何か');
 assert.equal(canonicalizeReply('HP：192,000、攻撃速度：2.7秒',[ref]),'体力：192,000、攻撃頻度：2.7秒');
});
test('モデルの言い換えに依存せずステータスとLv変更を整形・ログ保存',async()=>{
 const chat=new LabChat(null,{lookup:async(kind,args)=>({...almis(),kind,level:args.level})},'/tmp');
 chat.infer=async(prompt)=>{const p=JSON.parse(prompt);assert.equal(p.kbcData[0].表示項目.体力,'192,000');return {reply:'HP：192000、移動速度：20、攻撃速度：2.7秒',credits:0,model:'fixture'};};
 const r=await chat.turn('Lv60のステータス',{forced:[{query:'99999',level:60,form:'s'}]});
 assert.equal(r.formattedStatus,true);assert.match(r.reply,/体力：192,000/);assert.doesNotMatch(r.reply,/HP|移動速度|攻撃速度/);
 const follow=await chat.turn('じゃあLv50なら？');
 assert.equal(follow.formattedStatus,true);assert.match(follow.reply,/Lv50/);
 assert.equal(chat.turns.at(-1).references[0].表示項目.体力,'192,000');
});
