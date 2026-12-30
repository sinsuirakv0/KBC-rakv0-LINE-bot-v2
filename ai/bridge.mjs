import {createServer} from 'node:http';
import {randomBytes,timingSafeEqual} from 'node:crypto';
import {mkdtemp,rm,writeFile,readFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {CopilotClient} from '@github/copilot-sdk';
import {LabChat} from './chat.mjs';
import {Kbc} from './kbc.mjs';
import {loadMemory,saveMemory} from './memory.mjs';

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
export function createAiHandler(accounts,{createClient=(opts)=>new CopilotClient(opts),kbc,log=v=>console.log(JSON.stringify(v)),nowDay=quotaDay}={}){
  const metrics=new Map();let busy=false;let activeClient;
  const handle=async function(input){
    if(!input||!MID.test(input.memberId)||!room.test(input.chatId)||typeof input.question!=='string'||size(input)>32000)throw Error('InvalidAiRequest');
    const question=cap(input.question.trim(),600);
    if(question==='reset'||question==='記憶削除')return reply('このトークでのあなたのAI記憶を削除しました。',null);
    const account=accounts.get(input.memberId);
    if(!account)return reply('GitHub Copilotの本人認証が未設定です。管理者へご確認ください。',input.memory??null);
    const login=account.login.toLowerCase(),day=nowDay();
    let usage=metrics.get(login);
    if(!usage||usage.day!==day){usage={day,calls:0,credits:0,inputTokens:0,outputTokens:0,measured:true};metrics.set(login,usage);}
    if(question==='status')return reply('AI利用状況（UTC当日・この起動中）\nCredits：'+usage.credits.toFixed(6)+'\n推論回数：'+usage.calls+'\n入力トークン：'+(usage.measured?usage.inputTokens:'計測不可')+'\n出力トークン：'+(usage.measured?usage.outputTokens:'計測不可'),input.memory??null);
    if(!question)return reply('!ai 質問 / !ai status / !ai reset',input.memory??null);
    if(busy)return reply('AIは処理中です。少し待ってから再実行してください。',input.memory??null);
    if(usage.calls>=50||usage.credits>=1)return reply('本日のAI試験上限に達しました。',input.memory??null);
    busy=true;
    let workspace,client,chat;
    let counted=false;
    try{
      // コンテナの残余メモリが少ないときは、通常のLINE動作を優先する。
      const current=Number(await readFile('/sys/fs/cgroup/memory.current','utf8').catch(()=>0));
      const max=Number(await readFile('/sys/fs/cgroup/memory.max','utf8').catch(()=>0));
      if(Number.isFinite(max)&&max>0&&current>max*0.55)return reply('現在はBotのメモリ負荷が高いため、AIを起動できません。',input.memory??null);
      workspace=await mkdtemp(join(tmpdir(),'kbc-ai-'));
      await writeFile(join(workspace,'settings.json'),JSON.stringify({remoteExport:false,enableMemory:false}),{mode:0o600});
      // CopilotのネイティブHTTPランタイムはOSのCAを利用する。Node.jsの内蔵CAだけでは足りない。
      // 信頼ストアはDockerで検証済みのDebian CAを使い、Copilot子プロセスにだけ適用する。
      const ca=process.env.SSL_CERT_FILE??'/etc/ssl/certs/ca-certificates.crt';
      const env={PATH:process.env.PATH,HOME:workspace,LANG:process.env.LANG??'C.UTF-8',TMPDIR:workspace,NODE_EXTRA_CA_CERTS:process.env.NODE_EXTRA_CA_CERTS??ca,SSL_CERT_FILE:ca,REQUESTS_CA_BUNDLE:ca,CURL_CA_BUNDLE:ca};
      client=createClient({mode:'empty',baseDirectory:workspace,workingDirectory:workspace,gitHubToken:account.token,useLoggedInUser:false,env,logLevel:'error'});
      activeClient=client;
      chat=new LabChat(client,kbc??new Kbc(),workspace,login);
      loadMemory(chat,input.memory);
      chat.calls=usage.calls;chat.spend=usage.credits;
      await chat.preflight();
      const result=await chat.turn(question,{displayName:cap(input.displayName,64)});
      usage.calls=chat.calls;usage.credits=chat.spend;counted=true;
      const parts=[result,...(result.compression?[result.compression]:[])];
      for(const p of parts){if(Number.isFinite(p.inputTokens)&&Number.isFinite(p.outputTokens)){usage.inputTokens+=p.inputTokens;usage.outputTokens+=p.outputTokens;}else usage.measured=false;}
      // 文面・送信者MID・認証情報を標準ログへ出さない。
      log({kind:'ai_usage',model:result.model,credits:result.totalCredits,cumulativeCredits:usage.credits,inputTokens:result.inputTokens,outputTokens:result.outputTokens,compressionCredits:result.compression?.credits??0,compressionInputTokens:result.compression?.inputTokens??null,compressionOutputTokens:result.compression?.outputTokens??null,recentMessages:result.recentMessages,summaryChars:result.summaryChars,recalledEntries:result.recalledEntries,contextBytes:result.contextBytes});
      return reply(result.reply,saveMemory(chat));
    }catch{
      if(chat&&!counted){usage.calls=chat.calls;usage.credits=chat.spend;usage.measured=false;}
      // 例外本文、URL、トークンなどは記録せず、固定の処理段階だけを残す。
      log({kind:'ai_failure',code:'CopilotUnavailable',stage:chat?.failureStage??'setup'});
      return reply('AIの認証・無料枠・通信を確認できなかったため停止しました。',input.memory??null);
    }finally{
      try{await client?.stop();}catch{}
      if(workspace)await rm(workspace,{recursive:true,force:true}).catch(()=>{});
      activeClient=undefined;
      busy=false;
    }
  };
  handle.stop=async()=>{try{await activeClient?.stop();}catch{}};
  return handle;
}
export async function startAiBridge(){
  if(process.env.KBC_AI_ENABLED!=='1')return undefined;
  const accounts=accountMap(process.env);
  if(!accounts.size)throw Error('NoAiAccountsConfigured');
  const secret=randomBytes(32).toString('hex');
  const run=createAiHandler(accounts);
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
