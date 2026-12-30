import test from 'node:test';
import assert from 'node:assert/strict';
import {recentContext,recall,archiveTurns,saveMemory,loadMemory} from './memory.mjs';
import {LabChat,modelInfo} from './chat.mjs';
import {createAiHandler} from './bridge.mjs';
test('直近50メッセージ候補から最大16件・3600バイトを渡す',()=>{
 const turns=Array.from({length:25},(_,i)=>({question:'質問'+i,reply:'回答'.repeat(80)}));
 const recent=recentContext(turns);assert.ok(recent.length<=8);assert.ok(Buffer.byteLength(JSON.stringify(recent))<=3600);
 assert.equal(recent.at(-1).question,'質問24');
});
test('過去の関連内容だけを最大2件取得',()=>{
 const a=archiveTurns([],Array.from({length:10},(_,i)=>({question:'キャラクター'+i,reply:i===5?'猫の名前はミント':'説明'+i})));
 assert.equal(a.length,8);assert.ok(recall('猫の名前は何？',a).some(x=>x.includes('ミント')));
 assert.equal(recall('気温の変化',a).length,0);
 const c=new LabChat(null,null,'/tmp');c.archive=a;c.memory='メモ';const state=saveMemory(c);
 const other=new LabChat(null,null,'/tmp');assert.equal(other.archive.length,0);loadMemory(other,state);assert.equal(other.archive.length,8);
});
test('SDKの実測トークンをモデル別に合算し、不明はnull',()=>{
 const m=modelInfo({modelMetrics:{a:{requests:{count:2},usage:{inputTokens:100,outputTokens:10}},b:{requests:{count:1},usage:{inputTokens:50,outputTokens:20}}}});
 assert.equal(m.inputTokens,150);assert.equal(m.outputTokens,30);assert.equal(m.cacheReadTokens,null);
});
test('未登録MIDは推論しない、リセットは個人のデータだけ',async()=>{
 const memberId='p'+'a'.repeat(32),chatId='m'+'b'.repeat(32);
 const handler=createAiHandler(new Map(),{createClient:()=>{throw Error('Unexpected model request')},log:()=>{}});
 const memory={turns:[{question:'質問',reply:'応答'}]};
 let r=await handler({memberId,chatId,question:'こんにちは',memory});assert.match(r.text,/未設定/);assert.deepEqual(r.memory,memory);
 r=await handler({memberId,chatId,question:'reset',memory});assert.equal(r.memory,null);
});
test('25ターン到達時に要約を作り、古い履歴の補助記憶を保持',async()=>{
 const c=new LabChat(null,null,'/tmp');c.turns=Array.from({length:25},(_,i)=>({question:'質問'+i,reply:'回答'+i}));
 c.infer=async()=>({reply:'短い要約',credits:.001,model:'fixture'});
 await c.compact();assert.equal(c.turns.length,12);assert.equal(c.archive.length,8);assert.equal(c.memory,'短い要約');
});
