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

const freeQuota={chat:{hasQuota:true,isUnlimitedEntitlement:false,remainingPercentage:99.9,entitlementRequests:200,overageAllowedWithExhaustedQuota:false,usageAllowedWithExhaustedQuota:false}};
function metadataClient({failAt='',login='sinsuirakv0',sku='free_limited_copilot',quotas=freeQuota}={}){
  const fail=stage=>{if(failAt===stage)throw Error('fixture internal details');};
  return {start:async()=>fail('runtime-start'),getAuthStatus:async()=>{fail('auth-status');return {isAuthenticated:true,login};},createSession:async()=>{fail('account-session');return {rpc:{accounts:{get:async({query})=>{fail('account-metadata');return query.kind==='status'?{status:{isAuthenticated:true,activeLogin:login}}:{authInfo:{copilotUser:{login,access_type_sku:sku}}};}}},disconnect:async()=>{}};},rpc:{account:{getQuota:async()=>{fail('quota-request');return {quotaSnapshots:quotas};}}}};
}
test('Copilot事前検査の処理段階を識別し、無料枠を確認できなければ停止',async()=>{
  for(const stage of ['runtime-start','auth-status','account-session','account-metadata','quota-request']){
    const c=new LabChat(metadataClient({failAt:stage}),null,'/tmp');await assert.rejects(c.preflight());assert.equal(c.failureStage,stage);
  }
  for(const [options,stage] of [[{login:'another-account'},'account-identity'],[{sku:'paid'},'account-plan'],[{quotas:{}},'quota-safety'],[{quotas:{chat:{...freeQuota.chat,overageAllowedWithExhaustedQuota:true}}},'quota-safety']]){
    const c=new LabChat(metadataClient(options),null,'/tmp');await assert.rejects(c.preflight());assert.equal(c.failureStage,stage);
  }
  assert.deepEqual(await new LabChat(metadataClient(),null,'/tmp').preflight(),freeQuota);
});
