import {createServer} from 'node:http';
import {randomBytes,timingSafeEqual} from 'node:crypto';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {CopilotClient} from '@github/copilot-sdk';
import {LabChat} from './chat.mjs';
import {classify,providerOrder,externalConfig,ExternalUsage,externalInference,stripPrivate,selectKbcCandidate} from './providers.mjs';
import {Kbc} from './kbc.mjs';
import {loadMemory,saveMemory} from './memory.mjs';
import {AI_START_RATIO, AI_STOP_RATIO, exceedsMemory, memoryLog, readCgroupMemory, watchAiMemory} from './resource-guard.mjs';

const MID=/^p[0-9a-f]{32}$/;
const room=/^m[0-9a-f]{32}$/;
const size=v=>Buffer.byteLength(JSON.stringify(v));
const cap=(v,n)=>Array.from(String(v??'')).slice(0,n).join('');
const reply=(text,memory)=>({text,memory});
const quotaDay=()=>new Date().toISOString().slice(0,10);
function accountMap(env){
  const supplied=JSON.parse(env.KBC_AI_COPILOT_ACCOUNTS??'{}');
  if(!supplied||typeof supplied!=='object'||Array.isArray(supplied)||Object.keys(supplied).length>32)throw Error('InvalidAiAccounts');
  const entries=new Map();
  for(const [mid,v] of Object.entries(supplied)){
    if(!MID.test(mid)||!v||typeof v.login!=='string'||!/^[a-z0-9-]{1,39}$/i.test(v.login)||typeof v.token!=='string'||v.token.length<12||v.token.length>2048)throw Error('InvalidAiAccount');
    entries.set(mid,{login:v.login,token:v.token});
  }
  return entries;
}
function createCopilotHandler(accounts,{createClient=(opts)=>new CopilotClient(opts),kbc,log=v=>console.log(JSON.stringify(v)),nowDay=quotaDay,readMemory=readCgroupMemory,memoryPollMs=500}={}){
  const metrics=new Map();let busy=false;let activeClient;
  const handle=async function(input){
    if(!input||!MID.test(input.memberId)||!room.test(input.chatId)||typeof input.question!=='string'||size(input)>32000)throw Error('InvalidAiRequest');
    const question=cap(input.question.trim(),600);
    if(question==='reset'||question==='記憶削除')return reply('このトークでのあなたのAI記憶を削除しました。',null);
    const account=input.allowCopilot===true?accounts.get(input.memberId):undefined;
    if(!account)return reply('GitHub Copilotの本人認証が未設定です。管理者へご確認ください。',input.memory??null);
    const login=account.login.toLowerCase(),day=nowDay();
    let usage=metrics.get(login);
    if(!usage||usage.day!==day){usage={day,calls:0,credits:0,inputTokens:0,outputTokens:0,measured:true};metrics.set(login,usage);}
    if(question==='status')return reply('AI利用状況（UTC当日・この起動中）\nCredits：'+usage.credits.toFixed(6)+'\n推論回数：'+usage.calls+'\n入力トークン：'+(usage.measured?usage.inputTokens:'計測不可')+'\n出力トークン：'+(usage.measured?usage.outputTokens:'計測不可'),input.memory??null);
    if(!question)return reply('!ai 質問 / !ai status / !ai reset',input.memory??null);
    if(busy)return reply('AIは処理中です。少し待ってから再実行してください。',input.memory??null);
    if(usage.calls>=50||usage.credits>=1)return reply('本日のAI試験上限に達しました。',input.memory??null);
    busy=true;
    let workspace,client,chat,monitor,initialMemory;
    let counted=false;
    try{
      // 解放可能なファイルキャッシュを除き、通常LINE処理のための余裕を確保する。
      initialMemory=await readMemory();
      if(exceedsMemory(initialMemory,AI_START_RATIO)){
        log({kind:'ai_memory_guard',phase:'start',limitRatio:AI_START_RATIO,...memoryLog(initialMemory)});
        return reply('現在はBotの実質メモリ負荷が高いため、AIを起動できません。少し待って再実行してください。',input.memory??null);
      }
      workspace=await mkdtemp(join(tmpdir(),'kbc-ai-'));
      await writeFile(join(workspace,'settings.json'),JSON.stringify({remoteExport:false,enableMemory:false}),{mode:0o600});
      // CopilotのネイティブHTTPランタイムはOSのCAを利用する。Node.jsの内蔵CAだけでは足りない。
      // 信頼ストアはDockerで検証済みのDebian CAを使い、Copilot子プロセスにだけ適用する。
      const ca=process.env.SSL_CERT_FILE??'/etc/ssl/certs/ca-certificates.crt';
      const env={PATH:process.env.PATH,HOME:workspace,LANG:process.env.LANG??'C.UTF-8',TMPDIR:workspace,NODE_EXTRA_CA_CERTS:process.env.NODE_EXTRA_CA_CERTS??ca,SSL_CERT_FILE:ca,REQUESTS_CA_BUNDLE:ca,CURL_CA_BUNDLE:ca};
      client=createClient({mode:'empty',baseDirectory:workspace,workingDirectory:workspace,gitHubToken:account.token,useLoggedInUser:false,env,logLevel:'error'});
      activeClient=client;
      monitor=watchAiMemory({read:readMemory,initial:initialMemory,intervalMs:memoryPollMs,onPressure:async m=>{
        log({kind:'ai_memory_guard',phase:'running',limitRatio:AI_STOP_RATIO,...memoryLog(m)});
        try{await client.forceStop();}catch{try{await client.stop();}catch{}}
      }});
      await monitor.sample();
      if(monitor.pressure)throw Error('AiMemoryPressure');
      chat=new LabChat(client,kbc??new Kbc(),workspace,login);
      loadMemory(chat,input.memory);
      chat.calls=usage.calls;chat.spend=usage.credits;
      await chat.preflight();
      const result=await chat.turn(question,{displayName:cap(input.displayName,64)});
      await monitor.sample();
      if(monitor.pressure)throw Error('AiMemoryPressure');
      usage.calls=chat.calls;usage.credits=chat.spend;counted=true;
      const parts=[result,...(result.compression?[result.compression]:[])];
      for(const p of parts){if(Number.isFinite(p.inputTokens)&&Number.isFinite(p.outputTokens)){usage.inputTokens+=p.inputTokens;usage.outputTokens+=p.outputTokens;}else usage.measured=false;}
      // 文面・送信者MID・認証情報を標準ログへ出さない。
      log({kind:'ai_usage',intent:result.intent,kbcSearches:result.kbcSearches,model:result.model,credits:result.totalCredits,cumulativeCredits:usage.credits,inputTokens:result.inputTokens,outputTokens:result.outputTokens,compressionCredits:result.compression?.credits??0,compressionInputTokens:result.compression?.inputTokens??null,compressionOutputTokens:result.compression?.outputTokens??null,recentMessages:result.recentMessages,summaryChars:result.summaryChars,recalledEntries:result.recalledEntries,contextBytes:result.contextBytes,memoryStart:memoryLog(initialMemory),memoryPeakWorkingSetMB:monitor.peakMB});
      return {...reply(result.reply,saveMemory(chat)),success:true};
    }catch{
      if(chat&&!counted){usage.calls=chat.calls;usage.credits=chat.spend;usage.measured=false;}
      if(monitor?.pressure)return reply('AI処理中にメモリ負荷が上昇したため、Botを保護してAIだけ停止しました。',input.memory??null);
      // 例外本文、URL、トークンなどは記録せず、固定の処理段階だけを残す。
      log({kind:'ai_failure',code:'CopilotUnavailable',stage:chat?.failureStage??'setup',memoryStart:memoryLog(initialMemory),memoryPeakWorkingSetMB:monitor?.peakMB??null});
      return reply('AIの認証・無料枠・通信を確認できなかったため停止しました。',input.memory??null);
    }finally{
      await monitor?.close();
      try{await client?.stop();}catch{}
      if(workspace)await rm(workspace,{recursive:true,force:true}).catch(()=>{});
      activeClient=undefined;
      busy=false;
    }
  };
  handle.stop=async()=>{try{await activeClient?.stop();}catch{}};
  return handle;
}
const knownExternalError=e=>/^(?:Provider(?:Http\d{3}|Limit|Cooldown|Timeout|Network|ContextLimit|ResponseLimit)|ToolLimit|UnknownTool|InvalidToolArguments|InvalidProviderResponse|EmptyProviderAnswer|KbcGroundingMissing)$/.test(e?.code??'')?e.code:'ExternalUnavailable';
function externalFailureMessage(codes){
  if(codes.includes('EmptyProviderAnswer'))return 'AIから回答本文を受け取れませんでした。時間をおいて、もう一度質問してください。';
  if(codes.includes('KbcGroundingMissing'))return 'AIがKBCデータを確認できなかったため、推測で回答しませんでした。キャラ名・ID・レベルを指定してください。';
  if(codes.includes('ProviderTimeout')||codes.includes('ProviderNetwork'))return 'AIへの通信がタイムアウトまたは失敗しました。時間をおいて再実行してください。';
  if(codes.includes('ProviderContextLimit'))return 'AIに送る会話情報の上限に達しました。質問を短くして再実行してください。';
  if(codes.some(c=>/^ProviderHttp(?:401|403|404)$/.test(c)))return 'AIサービスの認証またはモデル設定に問題があります。Bot管理者へご確認ください。';
  if(codes.includes('ProviderLimit'))return 'Botの外部AI利用上限に達しました。UTC日付の更新後に再実行してください。';
  if(codes.includes('ProviderHttp429')||codes.includes('ProviderCooldown'))return 'AIサービスが一時的に利用制限中です。時間をおいて再実行してください。';
  return 'AIから有効な回答を受け取れませんでした。時間をおいて再実行してください。';
}

export function createAiHandler(accounts,options={}){
  const {external={},fetchImpl=fetch,kbc,readMemory=readCgroupMemory,log=v=>console.log(JSON.stringify(v)),nowDay=quotaDay,now=Date.now,memoryPollMs=500}=options;
  const copilot=createCopilotHandler(accounts,options);
  const usage=new ExternalUsage(nowDay,now);
  const memberUsage=new Map();let busy=false,activeAbort;
  const handle=async input=>{
    if(!input||!MID.test(input.memberId)||!room.test(input.chatId)||typeof input.question!=='string'||size(input)>32000)throw Error('InvalidAiRequest');
    const question=cap(input.question.trim(),600);
    const previous=input.memory??null;
    const canCopilot=input.allowCopilot===true&&accounts.has(input.memberId);
    if(question==='reset'||question==='記憶削除')return reply('このトークでのあなたのAI記憶を削除しました。',null);
    if(question==='status'){
      const externalStatus=usage.status();
      const copilotStatus=canCopilot?(await copilot(input)).text:'';
      return reply([copilotStatus, Object.keys(external).length?'外部AI利用状況（UTC当日・この起動中）\n'+(externalStatus||'推論なし'):'',!canCopilot&&!externalStatus&&!Object.keys(external).length?'外部AI未設定。CopilotはBOT管理者の本人認証が必要です。':''].filter(Boolean).join('\n\n'),previous);
    }
    if(!question)return reply('!ai 質問 / !ai status / !ai reset',previous);
    // Explicit override is supported for the authorized account only; never derive permission from the prompt or memory.
    const forced=question.match(/^copilot(?:\s+([\s\S]+))?$/i);
    if(forced&&!canCopilot)return reply('CopilotはBOT管理者かつ本人認証済みの方だけ利用できます。',previous);
    if(forced&&!forced[1])return reply('!ai copilot 質問',previous);
    const actual=forced?forced[1]:question;
    const intent=classify(actual,previous??{});
    const order=providerOrder(intent,{copilot:canCopilot,external,forceProvider:forced?'copilot':null});
    if(!order.length)return reply('外部AIは未設定です。CopilotはBOT管理者かつ本人認証済みの方のみ利用できます。',previous);
    if(busy)return reply('AIは処理中です。少し待ってから再実行してください。',previous);
    // Shared account quota is not per user. Bound general-member traffic and memory use.
    const key=input.memberId,d=nowDay();
    let member=memberUsage.get(key);
    if(!member||member.day!==d){
      if(memberUsage.size>=2048)for(const [k,v] of memberUsage)if(v.day!==d)memberUsage.delete(k);
      if(memberUsage.size>=2048&&!memberUsage.has(key))return reply('AIの日次利用者数上限です。',previous);
      member={day:d,count:0,last:0};memberUsage.set(key,member);
    }
    if(input.allowCopilot!==true&&(member.count>=25||member.last&&now()-member.last<8000))return reply('AIの利用間隔または1日の利用上限に達しました。少し待って再実行してください。',previous);
    member.count++;member.last=now();
    busy=true;
    const deadline=Date.now()+70000;
    let lastFailure,attempts=0;
    const failures=[];
    try{
      // A clearly specified single character and level with a basic-stat request
      // already has an authoritative local answer. No model call or quota needed.
      // Forced Copilot requests still follow the authorized Copilot path.
      if(!forced&&intent.directUnit){
        const initial=await readMemory();
        if(exceedsMemory(initial,0.70)){
          log({kind:'ai_memory_guard',phase:'kbc-local-start',limitRatio:0.70,...memoryLog(initial)});
          return reply('Botの実質メモリ負荷が高いためKBC取得を見送りました。',previous);
        }
        const controller=new AbortController();activeAbort=controller;
        const monitor=watchAiMemory({read:readMemory,initial,intervalMs:memoryPollMs,onPressure:async m=>{controller.abort();log({kind:'ai_memory_guard',phase:'kbc-local-running',limitRatio:AI_STOP_RATIO,...memoryLog(m)});}});
        try{
          const chat=new LabChat(null,kbc??new Kbc({signal:AbortSignal.any([controller.signal,AbortSignal.timeout(30000)])}),'');
          loadMemory(chat,previous);
          const choose=async(question,candidates)=>{
            const spec=order.find(s=>s.provider!=='copilot'&&usage.ready(s));
            if(!spec||controller.signal.aborted)return null;
            // One tiny request, no tools, no SDK fallback, and all daily budgets enforced.
            const infer=externalInference(spec,external[spec.provider],usage,{fetchImpl,signal:controller.signal,deadline:Math.min(deadline,Date.now()+15000),completionLimit:128});
            try{return await selectKbcCandidate(question,candidates,infer);}
            catch(e){
              log({kind:'ai_candidate_failure',provider:spec.provider,model:spec.model,code:knownExternalError(e)});
              return {id:null,model:spec.model,inputTokens:null,outputTokens:null,apiRequests:null};
            }
          };
          const result=await chat.turn(stripPrivate(actual),{displayName:cap(input.displayName,64),external:true,localDirect:true,selectCandidate:choose});
          await monitor.sample();
          if(monitor.pressure)return reply('KBC取得中のメモリ負荷上昇により停止しました。',previous);
          log({kind:'ai_usage',intent:result.intent,kbcSearches:result.kbcSearches,provider:'local',model:'kbc-local',credits:0,inputTokens:result.inputTokens,outputTokens:result.outputTokens,apiRequests:result.apiRequests,selection:result.selection,contextBytes:result.contextBytes,memoryStart:memoryLog(initial),memoryPeakWorkingSetMB:monitor.peakMB});
          return {...reply(result.reply,saveMemory(chat)),success:true};
        }catch{
          return reply('KBCデータの取得に失敗しました。時間をおいて再実行してください。',previous);
        }finally{controller.abort();activeAbort=undefined;await monitor.close();}
      }
      for(const spec of order){
        // Never spend all the time on fallback retries; each attempt is accounted for.
        if(Date.now()>=deadline||attempts>=3)break;
        if(spec.provider==='copilot'){
          // Second check at the dispatch point, including fallback and forced routes.
          if(!canCopilot||input.allowCopilot!==true)continue;
          if(attempts&&Date.now()>deadline-45000)continue;
          attempts++;
          const result=await copilot({...input,question:actual});
          if(result.success||forced||order.length===1)return result;
          lastFailure=result;continue;
        }
        const blocked=usage.blocked(spec);if(blocked){failures.push(blocked);continue;}
        const initial=await readMemory();
        if(exceedsMemory(initial,0.70)){
          log({kind:'ai_memory_guard',phase:'external-start',provider:spec.provider,limitRatio:0.70,...memoryLog(initial)});
          lastFailure=reply('Botの実質メモリ負荷が高いためAIを見送りました。',previous);continue;
        }
        attempts++;
        const controller=new AbortController();activeAbort=controller;
        const monitor=watchAiMemory({read:readMemory,initial,intervalMs:memoryPollMs,onPressure:async m=>{controller.abort();log({kind:'ai_memory_guard',provider:spec.provider,phase:'external-running',limitRatio:AI_STOP_RATIO,...memoryLog(m)});}});
        let chat;
        try{
          chat=new LabChat(null,kbc??new Kbc({signal:controller.signal}),'');
          loadMemory(chat,previous);
          chat.infer=externalInference(spec,external[spec.provider],usage,{fetchImpl,signal:controller.signal,deadline:Math.min(deadline,Date.now()+33000)});
          // Display name remains local; do not send OC member IDs or automatically fetched names to new providers.
          const result=await chat.turn(stripPrivate(actual),{displayName:cap(input.displayName,64),external:true});
          await monitor.sample();
          if(monitor.pressure)throw Error('AiMemoryPressure');
          log({kind:'ai_usage',intent:result.intent,kbcSearches:result.kbcSearches,provider:spec.provider,model:spec.model,credits:0,inputTokens:result.inputTokens,outputTokens:result.outputTokens,apiRequests:result.apiRequests,compressionInputTokens:result.compression?.inputTokens??null,compressionOutputTokens:result.compression?.outputTokens??null,recentMessages:result.recentMessages,summaryChars:result.summaryChars,recalledEntries:result.recalledEntries,contextBytes:result.contextBytes,memoryStart:memoryLog(initial),memoryPeakWorkingSetMB:monitor.peakMB});
          return {...reply(result.reply,saveMemory(chat)),success:true};
        }catch(e){
          // Do not log exceptions, text, headers or raw responses.
          const code=monitor.pressure?'AiMemoryPressure':knownExternalError(e);
          failures.push(code);
          log({kind:'ai_failure',provider:spec.provider,model:spec.model,intent:intent.kbc?'kbc':'chat',code,...(code==='EmptyProviderAnswer'?{finishReason:e.finishReason,outputTokens:e.outputTokens}:{}),memoryPeakWorkingSetMB:monitor.peakMB});
          if(monitor.pressure)return reply('AI処理中のメモリ負荷上昇により停止しました。',previous);
        }finally{controller.abort();activeAbort=undefined;await monitor.close();}
      }
      return failures.length?reply(externalFailureMessage(failures),previous):lastFailure??reply('AIを起動できませんでした。Botの状態を確認して再実行してください。',previous);
    }finally{busy=false;}
  };
  handle.stop=async()=>{activeAbort?.abort();await copilot.stop();};
  return handle;
}
export async function startAiBridge(){
  if(process.env.KBC_AI_ENABLED!=='1')return undefined;
  const accounts=accountMap(process.env);
  const external=externalConfig();
  if(!accounts.size&&!Object.keys(external).length)throw Error('NoAiProvidersConfigured');
  const secret=randomBytes(32).toString('hex');
  const run=createAiHandler(accounts,{external});
  const server=createServer(async(req,res)=>{
    const authorization=req.headers.authorization??'',expected='Bearer '+secret;
    res.setHeader('content-type','application/json; charset=utf-8');
    if(req.method!=='POST'||req.url!=='/chat'||Buffer.byteLength(authorization)!==Buffer.byteLength(expected)||!timingSafeEqual(Buffer.from(authorization),Buffer.from(expected))){res.statusCode=403;res.end('{}');return;}
    try{
      const chunks=[];let bytes=0;
      for await(const chunk of req){bytes+=chunk.length;if(bytes>32000){res.statusCode=413;res.end('{}');return;}chunks.push(chunk);}
      const result=await run(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      res.end(JSON.stringify(result));
    }catch{res.statusCode=400;res.end('{}');}
  });
  server.requestTimeout=60000;server.headersTimeout=10000;
  await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
  process.env.KBC_AI_LOCAL_URL='http://127.0.0.1:'+server.address().port+'/chat';
  process.env.KBC_AI_LOCAL_SECRET=secret;
  return async()=>{delete process.env.KBC_AI_LOCAL_URL;delete process.env.KBC_AI_LOCAL_SECRET;server.closeAllConnections();await run.stop();await new Promise(resolve=>server.close(resolve));};
}
