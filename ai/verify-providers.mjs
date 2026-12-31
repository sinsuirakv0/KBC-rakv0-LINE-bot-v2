// Isolated live API verification. Only synthetic conversation and verified, public KBC stats.
import {LabChat} from './chat.mjs';
import {Kbc} from './kbc.mjs';
import {statDisplay} from './kbc-labels.mjs';
import {CLOUD_MODELS,GROQ_MODELS,externalConfig,ExternalUsage,externalInference} from './providers.mjs';
const cfg=externalConfig(),usage=new ExternalUsage(),kbc=new Kbc(),results=[];
const target=await kbc.lookup('unit',{query:'0',form:'f',level:30});
if(target.status!=='ok')throw Error('PublicKbcFixtureUnavailable');
console.log(JSON.stringify({type:'kbc-source',version:target.source.version,revision:target.source.revision,name:target.name,id:target.id,level:target.level,stats:statDisplay(target)}));
const modelList=[...CLOUD_MODELS,...GROQ_MODELS].filter(s=>cfg[s.provider]);
if(!modelList.length)throw Error('NoVerifiedFreeProviderKeys');
for(const spec of modelList){
  const chat=new LabChat(null,kbc,'');
  const checks=[
    {id:'japanese_conversation',q:'こんにちは！今日は暑かったんだ。短く自然な日本語で返事して。',validate:r=>/[ぁ-んァ-ヶ一-龯]/.test(r.reply)},
    {id:'memory_write',q:'テストの好きな飲み物は麦茶です。覚えてね。',validate:r=>/[ぁ-んァ-ヶ一-龯]/.test(r.reply)},
    {id:'memory_recall',q:'私の好きな飲み物、覚えてる？',validate:r=>r.reply.includes('麦茶')},
    {id:'kbc_tool',q:'KBCでID 0の第1形態、Lv30の体力と攻撃力だけを調べて。',requireKbc:true,validate:r=>{
      const d=statDisplay(target),reply=r.reply.replaceAll(',','');
      return r.refs.some(x=>x.status==='ok'&&x.id===0&&x.form==='f'&&x.level===30)&&reply.includes(d.体力.replaceAll(',',''))&&reply.includes(d.攻撃力.replaceAll(',',''))&&r.reply.includes('体力')&&r.reply.includes('攻撃力');
    }},
    {id:'kbc_level',q:'じゃあLv50なら？',requireKbc:true,validate:r=>r.refs.some(x=>x.id===0&&x.form==='f'&&x.level===50)},
    {id:'feedback_no_search',q:'何言ってんの？キャラ検索じゃなくて普通に返事して。',validate:r=>r.intent==='chat'&&r.kbcSearches===0&&r.refs.length===0&&r.apiRequests===1&&/[ぁ-んァ-ヶ一-龯]/.test(r.reply)},
    {id:'daily_chat_no_search',q:'今日は体力がなくて疲れたよ。',validate:r=>r.intent==='chat'&&r.kbcSearches===0&&r.refs.length===0&&r.apiRequests===1&&/[ぁ-んァ-ヶ一-龯]/.test(r.reply)},
    {id:'stale_level_no_search',q:'じゃあLv60なら？',validate:r=>r.intent==='chat'&&r.kbcSearches===0&&r.refs.length===0},
    {id:'explicit_old_ref',q:'さっきのキャラの第1形態、Lv50の攻撃力をKBCで調べて。',validate:r=>r.intent==='kbc'&&r.refs.some(x=>x.status==='ok'&&x.id===0&&x.form==='f'&&x.level===50)}
  ];
  for(const c of checks){
    const started=Date.now();
    chat.infer=externalInference(spec,cfg[spec.provider],usage,{deadline:Date.now()+60000});
    try{
      const r=await chat.turn(c.q,{external:true,displayName:'検証ユーザー'});
      const row={model:spec.model,test:c.id,passed:c.validate(r),question:c.q,reply:r.reply,inputTokens:r.inputTokens,outputTokens:r.outputTokens,apiRequests:r.apiRequests,elapsedMs:Date.now()-started,intent:r.intent,kbcSearches:r.kbcSearches,kbcRefs:r.refs.map(({id,name,form,level,status})=>({id,name,form,level,status}))};
      console.log(JSON.stringify(row));results.push(row);
    }catch(e){const row={model:spec.model,test:c.id,passed:false,error:/^(?:ProviderHttp\d{3}|ProviderLimit|UnknownTool|ToolLimit|EmptyProviderAnswer|InvalidToolArguments)$/.test(e?.code??'')?e.code:'LiveCheckFailed',elapsedMs:Date.now()-started};console.log(JSON.stringify(row));results.push(row);}
  }
}
console.log(JSON.stringify({type:'summary',models:modelList.map(s=>({model:s.model,passed:results.filter(r=>r.model===s.model&&r.passed).length,total:results.filter(r=>r.model===s.model).length})),usage:usage.status()}));
if(!results.every(r=>r.passed))process.exitCode=1;
