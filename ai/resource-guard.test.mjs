import test from 'node:test';
import assert from 'node:assert/strict';
import {AI_START_RATIO,AI_STOP_RATIO,memorySnapshot,exceedsMemory,watchAiMemory} from './resource-guard.mjs';
import {createAiHandler} from './bridge.mjs';

const limit=512000000;
const memory=(current,reclaimable=0)=>memorySnapshot(String(current),String(limit),`inactive_file ${reclaimable}\nfile_dirty 0\nfile_writeback 0\n`);

test('実測値の再現: 解放可能な非アクティブキャッシュを除いて55%を評価',()=>{
  const m=memory(351800000,102900000);
  assert.equal(m.workingSet,248900000);
  assert.equal(exceedsMemory(m,AI_START_RATIO),false);
  assert.equal(exceedsMemory(memory(351800000),AI_START_RATIO),true);
});
test('キャッシュ情報不明や書込み中は安全側へ、無制限と異常値は無効',()=>{
  assert.equal(memorySnapshot('350000000','512000000').workingSet,350000000);
  assert.equal(memorySnapshot('350000000','512000000','inactive_file 100000000\nfile_dirty 20000000\nfile_writeback 5000000').workingSet,275000000);
  assert.equal(memorySnapshot('10','512','inactive_file 20').workingSet,10);
  assert.equal(memorySnapshot('350000000','max'),null);
  assert.equal(memorySnapshot('','512000000'),null);
});
test('稼働中85%を超えたらAIだけ停止、監視の重複なし',async()=>{
  const snapshots=[memory(440000000,90000000),memory(460000000,10000000)];
  let stopped=0;
  const watch=watchAiMemory({initial:memory(350000000,100000000),read:async()=>snapshots.shift(),onPressure:async()=>{stopped++},intervalMs:50000});
  try{
    await watch.sample();assert.equal(watch.pressure,null);assert.equal(stopped,0);
    assert.equal(watch.peakMB,350);
    await watch.sample();assert.equal(exceedsMemory(watch.pressure,AI_STOP_RATIO),true);
    assert.equal(stopped,1);assert.equal(watch.peakMB,450);
    await watch.sample();assert.equal(stopped,1);
  }finally{await watch.close();}
});
test('起動時55%超はSDKを起動せず、状態と記憶を保持',async()=>{
  const memberId='p'+'a'.repeat(32),chatId='m'+'b'.repeat(32);const logs=[];
  const handler=createAiHandler(new Map([[memberId,{login:'test',token:'fixture-only-token'}]]),{readMemory:async()=>memory(350000000,0),createClient:()=>{assert.fail('SDK must not start')},log:x=>logs.push(x)});
  const previous={turns:[]};const result=await handler({memberId,chatId,allowCopilot:true,question:'hello',memory:previous});
  assert.match(result.text,/実質メモリ負荷/);assert.deepEqual(result.memory,previous);
  assert.equal(logs[0].kind,'ai_memory_guard');assert.equal(logs[0].phase,'start');
});
test('キャッシュのある正常な起動を許可し、実行中圧迫時はChildを停止して返信',async()=>{
  const memberId='p'+'a'.repeat(32),chatId='m'+'b'.repeat(32),logs=[];let forced=0,started=0,stopped=0;
  const samples=[memory(351800000,102900000),memory(460000000,10000000)];
  const handler=createAiHandler(new Map([[memberId,{login:'test',token:'fixture-only-token'}]]),{readMemory:async()=>samples.shift(),createClient:()=>({start:async()=>{started++},forceStop:async()=>{forced++},stop:async()=>{stopped++}}), log:x=>logs.push(x),memoryPollMs:50000});
  const result=await handler({memberId,chatId,allowCopilot:true,question:'hello',memory:null});
  assert.match(result.text,/AIだけ停止/);assert.equal(forced,1);assert.equal(started,0);assert.equal(stopped,1);
  assert.equal(logs[0].phase,'running');
});

test('実測と同じキャッシュ量なら普通の会話を完了し、ピークを記録',async()=>{
  const memberId='p'+'a'.repeat(32),chatId='m'+'b'.repeat(32),logs=[];let sent=0,stopped=0,forced=0;
  const quota={chat:{hasQuota:true,isUnlimitedEntitlement:false,remainingPercentage:99.9,entitlementRequests:200,overageAllowedWithExhaustedQuota:false,usageAllowedWithExhaustedQuota:false}};
  const client={start:async()=>{},getAuthStatus:async()=>({isAuthenticated:true,login:'test'}),rpc:{account:{getQuota:async()=>({quotaSnapshots:quota})}},createSession:async()=>({rpc:{accounts:{get:async({query})=>query.kind==='status'?{status:{isAuthenticated:true,activeLogin:'test'}}:{authInfo:{copilotUser:{login:'test',access_type_sku:'free_limited_copilot'}}}},usage:{getMetrics:async()=>({currentModel:'test-model',aiCreditsStatus:'complete',totalNanoAiu:1000000,modelMetrics:{'test-model':{requests:{count:1},usage:{inputTokens:90,outputTokens:10}}}})}},sendAndWait:async()=>{sent++;return {data:{content:'こんにちは！'}}},disconnect:async()=>{}}),stop:async()=>{stopped++},forceStop:async()=>{forced++}};
  const samples=[memory(351800000,102900000),memory(405000000,90000000),memory(430000000,85000000)];
  const handler=createAiHandler(new Map([[memberId,{login:'test',token:'fixture-only-token'}]]),{readMemory:async()=>samples.shift(),createClient:()=>client,log:x=>logs.push(x),memoryPollMs:50000});
  const r=await handler({memberId,chatId,allowCopilot:true,question:'こんにちは',memory:null});
  assert.equal(r.text,'こんにちは！');assert.equal(sent,1);assert.equal(stopped,1);assert.equal(forced,0);
  assert.equal(logs[0].kind,'ai_usage');assert.equal(logs[0].memoryStart.workingSetMB,248.9);assert.equal(logs[0].memoryPeakWorkingSetMB,345);
});
