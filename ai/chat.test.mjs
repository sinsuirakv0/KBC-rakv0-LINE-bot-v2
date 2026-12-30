import test from 'node:test';
import assert from 'node:assert/strict';
import {LabChat,modelInfo} from './chat.mjs';
test('レベル変更時に同じIDと形態を検索し、会話ログを分離する',async()=>{
 const query=[];
 const kbc={lookup:async(kind,args)=>{query.push({kind,...args});return {kind,status:'ok',id:Number(args.query),name:'試験',level:args.level,form:args.form,stats:{hp:42},source:{version:'fixture'}};}};
 const chat=new LabChat(null,kbc,'/tmp');
 chat.infer=async(prompt,system,tools)=>({reply:'回答',credits:0.001,model:'fixture',elapsedMs:1,apiRequests:1});
 await chat.turn('ID42 第3形態 Lv30',{forced:[{query:'42',form:'s',level:30}]});
 const r=await chat.turn('じゃあLv50なら？');
 assert.deepEqual(query.map(q=>[q.query,q.level,q.form]),[['42',30,'s'],['42',50,'s']]);
 assert.equal(r.recentMessages,2);
 chat.reset();assert.deepEqual(chat.lastRefs,[]);assert.equal(chat.turns.length,0);
});
test('古い履歴は要約して短期コンテキストを50件以内へ制限',async()=>{
 const chat=new LabChat(null,null,'/tmp');chat.infer=async()=>({reply:'圧縮された記憶',credits:0.001,model:'fixture'});
 chat.turns=Array.from({length:30},(_,i)=>({question:'質問'+i,reply:'回答'+i,references:[]}));
 const r=await chat.compact();assert.equal(r.credits,0.001);assert.equal(chat.turns.length,12);assert.equal(chat.memory,'圧縮された記憶');
});

test('SDK の requests.count を合計し、Credits は nanoAIU から換算',()=>{
 const r=modelInfo({currentModel:'fixture',aiCreditsStatus:'complete',totalNanoAiu:91237000,modelMetrics:{a:{requests:{count:2,cost:0},usage:{}},b:{requests:{count:1,cost:0},usage:{}}}});
 assert.equal(r.apiRequests,3);assert.equal(r.credits,0.091237);
});
