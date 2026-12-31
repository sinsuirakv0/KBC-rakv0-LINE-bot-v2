// HTTP inference only. No SDK child, arbitrary endpoints, paid model fallback or provider-side actions.
export const CLOUD_MODELS=[
  {provider:'cloudflare',model:'@cf/zai-org/glm-4.7-flash',inRate:5500,outRate:36400},
  {provider:'cloudflare',model:'@cf/google/gemma-4-26b-a4b-it',inRate:9091,outRate:27273}
];
export const GROQ_MODELS=[
  {provider:'groq',model:'qwen/qwen3.8-27b',options:{reasoning_effort:'none'}},
  {provider:'groq',model:'openai/gpt-oss-20b',options:{reasoning_effort:'low'}}
];
const day=()=>new Date().toISOString().slice(0,10);
const size=v=>Buffer.byteLength(JSON.stringify(v));
const validCount=v=>Number.isSafeInteger(v)&&v>=0;
const CRED_LIMIT=8500, GROQ_CALL_LIMIT=85, GROQ_TOKEN_LIMIT=170000;
const failure=code=>Object.assign(Error(code),{code});
export function externalConfig(env=process.env){
  // Enable only once the operator independently verifies both accounts are on providers' Free plans.
  if(env.KBC_AI_EXTERNAL_FREE_ONLY!=='1')return {};
  const result={};
  if(/^[a-f0-9]{32}$/i.test(env.KBC_AI_CF_ACCOUNT_ID??'')&&env.KBC_AI_CF_TOKEN?.length>=16)
    result.cloudflare={endpoint:'https://api.cloudflare.com/client/v4/accounts/'+env.KBC_AI_CF_ACCOUNT_ID+'/ai/v1/chat/completions',key:env.KBC_AI_CF_TOKEN};
  if(env.KBC_AI_GROQ_KEY?.length>=16)
    result.groq={endpoint:'https://api.groq.com/openai/v1/chat/completions',key:env.KBC_AI_GROQ_KEY};
  return result;
}
export function classify(question,lastRefs=[]){
  const q=String(question).normalize('NFKC');
  const kbc=/\/unit\b|にゃんこ|KBC|キャラ|ステータス|能力値|体力|攻撃力|DPS|射程|コスト|再生産|攻撃頻度|攻撃発生|第[1234一二三四]形態|敵キャラ|ステージ|本能|妨害|特性|KB|\bLv\.?\s*\d|レベル\s*\d|ID\s*\d/i.test(q)
    || (lastRefs.length>0&&/それ|そっち|その|さっき|じゃあ|では|比較|強い|弱い|性能|どっち/.test(q));
  const complex=/比較|考察|詳しく|計算|検証|根拠|分析|理由|なぜ|長所|短所|最適|戦略|どうして|どっち|差分/.test(q)||q.length>190;
  const greeting=/^(?:おはよ[う〜ー]*|こんにちは|こんばんは|おやすみ|ありがと[う〜ー]*|了解|やあ|はい|うん|お疲れ(?:様|さま)?)[！!？?。〜ー\s]*$/u.test(q);
  const requireKbc=kbc&&!/作って|名前を考え|創作|KBCとは|KBCって何|にゃんこ(?:大戦争)?(?:とは|って何)/i.test(q);
  return {kbc,complex,greeting,requireKbc};
}
// No model call for routing; both alternatives can use the same context and KBC tools.
export function providerOrder(intent,{copilot=false,external={},forceProvider=null}={}){
  const cloud=external.cloudflare?CLOUD_MODELS:[];
  const detailedCloud=intent.kbc||intent.complex?[...cloud].reverse():cloud;
  const groq=external.groq?GROQ_MODELS:[];
  const cop=copilot?[{provider:'copilot',model:'auto'}]:[];
  if(forceProvider)return [...cloud,...groq,...cop].filter(x=>x.provider===forceProvider);
  if(intent.complex&&copilot)return [...cop,...groq,...detailedCloud];
  if(intent.kbc||intent.complex)return [...groq,...detailedCloud,...cop];
  return [...cloud,...groq,...cop];
}
export function stripPrivate(text){
  return String(text).replace(/\b[psmu][0-9a-f]{32}\b/gi,'[ID非送信]')
    .replace(/(?:github_pat_|gh[pousr]_|gsk_)[A-Za-z0-9_]+/g,'[REDACTED]')
    .replace(/\bBearer\s+[\w.-]+/gi,'[REDACTED]')
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g,'[メール非送信]');
}
function estimateNeuron(spec,inp,out){return Math.ceil((inp*spec.inRate+out*spec.outRate)/1e6);}
function safeJson(s){try{return JSON.parse(s);}catch{throw failure('InvalidToolArguments');}}
const cap=(s,n)=>Array.from(String(s??'')).slice(0,n).join('');
// Daily counters are local safety estimates, not the provider's account-wide authoritative billing counters.
export class ExternalUsage {
  constructor(nowDay=day,now=Date.now){this.nowDay=nowDay;this.now=now;this.entries=new Map();this.cooldowns=new Map();}
  get(spec){
    const key=spec.provider==='cloudflare'?'cloudflare':spec.model,d=this.nowDay();
    let x=this.entries.get(key);
    if(!x||x.day!==d){x={day:d,calls:0,input:0,output:0,reservedTokens:0,neurons:0,unknown:0};this.entries.set(key,x);}
    return x;
  }
  ready(spec){return (this.cooldowns.get(spec.provider+':'+spec.model)??0)<=this.now()&&(spec.provider!=='cloudflare'||this.get(spec).neurons<CRED_LIMIT)&&(spec.provider!=='groq'||(this.get(spec).calls<GROQ_CALL_LIMIT&&this.get(spec).reservedTokens<GROQ_TOKEN_LIMIT));}
  reserve(spec,inputEstimate,maxOutput){
    if(!this.ready(spec))throw failure('ProviderLimit');
    const x=this.get(spec),tokens=inputEstimate+maxOutput,neurons=spec.provider==='cloudflare'?estimateNeuron(spec,inputEstimate,maxOutput):0;
    if(spec.provider==='cloudflare'&&x.neurons+neurons>CRED_LIMIT)throw failure('ProviderLimit');
    if(spec.provider==='groq'&&x.reservedTokens+tokens>GROQ_TOKEN_LIMIT)throw failure('ProviderLimit');
    x.calls++;x.reservedTokens+=tokens;x.neurons+=neurons;
    let settled=false;
    return usage=>{
      if(settled)return;settled=true;
      const i=usage?.prompt_tokens,o=usage?.completion_tokens;
      if(!validCount(i)||!validCount(o)){x.unknown++;return;}
      x.input+=i;x.output+=o;x.reservedTokens+=i+o-tokens;
      if(spec.provider==='cloudflare')x.neurons+=estimateNeuron(spec,i,o)-neurons;
    };
  }
  cool(spec,status,retryAfter){
    // 429/paid-only or bad credential: stop retrying this model for the indicated interval.
    const ms=status===429?Math.max(60_000,Math.min(86_400_000,Number(retryAfter||0)*1000)):status===401||status===403||status===404?3_600_000:15_000;
    this.cooldowns.set(spec.provider+':'+spec.model,this.now()+ms);
  }
  status(){
    const rows=[];
    for(const [k,v] of this.entries)if(v.day===this.nowDay()&&v.calls)rows.push(k+'：'+v.calls+'回 / '+v.input+'入力 / '+v.output+'出力'+(k==='cloudflare'?' / 約'+v.neurons+' Neurons':'')+(v.unknown?'（未計測'+v.unknown+'回）':''));
    return rows.join('\n');
  }
}
async function boundedJson(response){
  const reader=response.body?.getReader();if(!reader)throw failure('EmptyResponse');
  let bytes=0;const parts=[];
  for(;;){const {done,value}=await reader.read();if(done)break;bytes+=value.byteLength;if(bytes>160000){await reader.cancel();throw failure('ProviderResponseLimit');}parts.push(Buffer.from(value));}
  return safeJson(Buffer.concat(parts).toString('utf8'));
}
export function externalInference(spec,config,usage,{fetchImpl=fetch,signal,deadline=Date.now()+45000}={}){
  return async function infer(prompt,system,tools=[]){
    const started=Date.now();
    const messages=[{role:'system',content:stripPrivate(system)},{role:'user',content:stripPrivate(prompt)}];
    const definitions=tools.map(t=>({type:'function',function:{name:t.name,description:t.description,parameters:t.parameters}}));
    const toolMap=new Map(tools.map(t=>[t.name,t]));
    let totalInput=0,totalOutput=0,apiRequests=0,measured=true,toolCount=0;
    // At most 3 requests / 4 application lookups. No parallel network search, no model-side side effects.
    for(let pass=0;pass<3;pass++){
      if(signal?.aborted||Date.now()>=deadline)throw failure('ProviderTimeout');
      const maxOutput=tools.length?768:512;
      const body={model:spec.model,messages,stream:false,temperature:0.3,max_tokens:maxOutput,...spec.options};
      if(definitions.length&&pass<2)body.tools=definitions;
      // Bytes are a conservative estimate when no tokenizer is installed; leave room for chat framing.
      if(size(body)>24000)throw failure('ProviderContextLimit');
      const settle=usage.reserve(spec,size(body)+128,maxOutput);
      let response;
      try{
        response=await fetchImpl(config.endpoint,{method:'POST',redirect:'error',headers:{authorization:'Bearer '+config.key,'content-type':'application/json'},body:JSON.stringify(body),signal:AbortSignal.any([AbortSignal.timeout(Math.min(16000,Math.max(1,deadline-Date.now()))),...(signal?[signal]:[])])});
        apiRequests++;
        if(!response.ok){usage.cool(spec,response.status,response.headers.get('retry-after'));await response.body?.cancel();throw failure('ProviderHttp'+response.status);}
        const data=await boundedJson(response);
        settle(data.usage);
        const i=data.usage?.prompt_tokens,o=data.usage?.completion_tokens;
        if(validCount(i)&&validCount(o)){totalInput+=i;totalOutput+=o;}else measured=false;
        const msg=data.choices?.[0]?.message;
        if(!msg||typeof msg!=='object')throw failure('InvalidProviderResponse');
        if(Array.isArray(msg.tool_calls)&&msg.tool_calls.length){
          if(pass>=2||msg.tool_calls.length>4-toolCount)throw failure('ToolLimit');
          const calls=[];
          for(const c of msg.tool_calls){
            if(typeof c.id!=='string'||c.id.length>160||typeof c.function?.name!=='string'||typeof c.function.arguments!=='string'||c.function.arguments.length>1024||!toolMap.has(c.function.name))throw failure('UnknownTool');
            calls.push({id:c.id,type:'function',function:{name:c.function.name,arguments:c.function.arguments}});
          }
          messages.push({role:'assistant',content:null,tool_calls:calls});
          for(const c of calls){
            const args=safeJson(c.function.arguments);
            if(!args||typeof args!=='object'||Array.isArray(args)||typeof args.query!=='string'||args.query.length>80||!args.query.trim()||(args.level!=null&&(!Number.isInteger(args.level)||args.level<1||args.level>200))||(args.form!=null&&!['auto','f','c','s','u','last'].includes(args.form))||Object.keys(args).some(k=>!['query','level','form'].includes(k)))throw failure('InvalidToolArguments');
            if(signal?.aborted)throw failure('ProviderTimeout');
            const result=await toolMap.get(c.function.name).handler(args);
            const safe=stripPrivate(JSON.stringify(result));
            const content=size(safe)<=12000?safe:JSON.stringify({status:'error',message:'KBC検索結果が長すぎます。検索語や対象を絞ってください。'});
            messages.push({role:'tool',tool_call_id:c.id,content});
            toolCount++;
          }
          continue;
        }
        // Never expose any chain-of-thought fields.
        const reply=typeof msg.content==='string'?msg.content.replace(/<think>[\s\S]*?<\/think>/gi,'').trim():'';
        if(!reply||/<think>/i.test(reply))throw failure('EmptyProviderAnswer');
        return {reply:cap(stripPrivate(reply),1000),model:spec.model,provider:spec.provider,credits:0,creditsStatus:'not-applicable',inputTokens:measured?totalInput:null,outputTokens:measured?totalOutput:null,apiRequests,elapsedMs:Date.now()-started};
      }catch(e){settle(null);throw e;}
    }
    throw failure('ToolLimit');
  };
}
