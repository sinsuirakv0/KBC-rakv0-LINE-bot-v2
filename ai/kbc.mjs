import {createHash} from 'node:crypto';
const BASE='https://kbc-rakv0.pages.dev';
const MAX=24*1024*1024;
const sha=b=>createHash('sha256').update(b).digest('hex');
const hashPattern=/^[a-f0-9]{64}$/;
const revPattern=/^[a-f0-9]{40}$/;
const normalize=s=>String(s??'').normalize('NFKC').toLowerCase().replace(/[ァ-ヶ]/g,c=>String.fromCharCode(c.charCodeAt(0)-96)).trim();
// A documented nickname may overlap a seasonal variant. Resolve only the exact
// common nickname and verify the canonical unit against the published DB.
const preferredNickname=new Map([['にゃんま',{id:44,baseName:'鬼にゃんま'}]]);
const labels={red:'赤い敵',floating:'浮いてる敵',black:'黒い敵',metal:'メタル',angel:'天使',alien:'エイリアン',zombie:'ゾンビ',relic:'古代種',white:'属性を持たない敵',witch:'魔女',eva:'使徒',aku:'悪魔',base:'敵城'};
const tick=n=>Number.isFinite(n)?Math.round(n/30*1000)/1000:null;
const fail=message=>{throw new Error(message);};

async function get(path,limit=MAX,signal){
  const u=new URL(path,BASE);
  if(u.origin!==BASE)fail('KBC固定オリジン以外は許可しません');
  const res=await fetch(u,{redirect:'error',signal:AbortSignal.any([AbortSignal.timeout(25000),...(signal?[signal]:[])]),headers:{accept:'application/json'}});
  if(!res.ok)fail('KBC HTTP '+res.status);
  const size=Number(res.headers.get('content-length')??0);
  if(size>limit)fail('KBC応答サイズ上限');
  const reader=res.body.getReader();let total=0;const chunks=[];
  for(;;){const {done,value}=await reader.read();if(done)break;total+=value.byteLength;if(total>limit){await reader.cancel();fail('KBC応答サイズ上限');}chunks.push(Buffer.from(value));}
  return Buffer.concat(chunks);
}
function validateRegistry(r,live){
  if(!r||!/^\d+\.\d+\.\d+$/.test(r.gameVersion)||!/^jp-\d+-[a-f0-9]+-[a-f0-9]+$/.test(r.buildId)||!revPattern.test(r.revision)||!r.assets)fail('KBC公開版情報が不正');
  if(live&&(!revPattern.test(r.publicationRevision)||r.protocol!==1))fail('KBC公開リビジョンが不正');
  for(const name of ['units','enemies','stages']){
    const a=r.assets[name];if(!Array.isArray(a)||!hashPattern.test(a[1])||a[0]!=='/data/verified/'+name+'-'+a[1].slice(0,20)+'.json')fail('KBCデータパス・ハッシュ不正');
  }
  return r;
}
export class Kbc {
  constructor({signal}={}){this.signal=signal;}
  registry=null;
  cache=new Map();
  async init(){
    if(this.registry)return this.registry;
    let live, liveError;
    try{live=validateRegistry(JSON.parse(await get('/api/verified-db?op=registry',2*1024*1024,this.signal)),true);}
    catch(e){liveError=e.message;}
    if(live){this.registry=live;this.mode='runtime';}
    else{
      this.registry=validateRegistry(JSON.parse(await get('/data/verified/ready.json',128*1024,this.signal)),false);
      this.mode='bundled';
      this.fallbackReason=liveError;
    }
    return this.registry;
  }
  async read(name){
    if(!['units','enemies','stages'].includes(name))fail('未知のKBCデータ種別');
    const reg=await this.init();
    if(!this.cache.has(name)){
      const p=(async()=>{
        const [path,digest]=reg.assets[name];
        const fetchPath=this.mode==='runtime'?'/api/verified-db?revision='+reg.publicationRevision+'&file='+encodeURIComponent(path.split('/').at(-1)):path;
        const bytes=await get(fetchPath,MAX,this.signal);
        if(sha(bytes)!==digest)fail('KBCデータのSHA-256不一致');
        const data=JSON.parse(bytes);
        for(const field of ['buildId','gameVersion','revision'])if(data[field]!==reg[field])fail('KBCデータの世代不一致');
        if(data.region!=='jp'||!Array.isArray(data[name]))fail('KBCデータ形式不正');
        if(name==='units'&&(!Array.isArray(data.growth)||!data.units.every(u=>Array.isArray(u.forms)&&Array.isArray(data.growth[u.growth]))))fail('KBCキャラデータ形式不正');
        return data;
      })();
      this.cache.set(name,p);p.catch(()=>this.cache.delete(name));
    }
    return this.cache.get(name);
  }
  source(){
    const r=this.registry;
    return {version:r.gameVersion,buildId:r.buildId,revision:r.revision,publicationRevision:r.publicationRevision??null,publicationMode:this.mode,origin:BASE};
  }
  async lookup(kind,args){
    if(!args||typeof args.query!=='string'||args.query.length>80||!normalize(args.query))fail('検索語は1〜80文字');
    const query=normalize(args.query);const data=await this.read({unit:'units',enemy:'enemies',stage:'stages'}[kind]);
    const origin=this.source();
    if(kind==='unit'){
      const level=args.level??30,form=args.form??'auto';
      if(!Number.isSafeInteger(level)||level<1||level>200||!['auto','f','c','s','u','last'].includes(form))fail('レベル・形態指定不正');
      const units=data.units;
      let matches;
      if(/^\d+$/.test(query))matches=units.filter(u=>u.id===Number(query));
      else{
        matches=units.filter(u=>u.forms.some(f=>normalize(f.name)===query));
        if(!matches.length)matches=units.filter(u=>(u.aliases??[]).some(a=>normalize(a)===query));
        if(!matches.length)matches=units.filter(u=>[...u.forms.map(f=>f.name),...(u.aliases??[])].some(n=>normalize(n).includes(query)));
      }
      if(matches.length>1){
        const preferred=preferredNickname.get(query);
        const canonical=preferred&&matches.find(u=>u.id===preferred.id&&u.forms.some(f=>normalize(f.name)===normalize(preferred.baseName)));
        if(canonical)matches=[canonical];
      }
      if(matches.length!==1)return {kind,query:args.query,source:origin,status:matches.length?'ambiguous':'not_found',total:matches.length,candidates:matches.slice(0,8).map(u=>({id:u.id,names:u.forms.map(f=>f.name),forms:u.forms.map(f=>({code:f.code,name:f.name}))}))};
      const u=matches[0];const f=form==='auto'?(u.forms.find(f=>normalize(f.name)===query)??u.forms.at(-1)):form==='last'?u.forms.at(-1):u.forms.find(f=>f.code===form);
      if(!f)return {kind,query:args.query,source:origin,status:'invalid_form',id:u.id,forms:u.forms.map(f=>({code:f.code,name:f.name}))};
      const stats=calculate(u,f,data.growth[u.growth],level);
      if(stats.status)return {kind,source:origin,id:u.id,name:f.name,...stats};
      return {kind,status:'ok',source:origin,id:u.id,name:f.name,form:f.code,formNumber:f.index+1,level,stats,targets:(f.targets??[]).map(x=>data.targets?.find(y=>y.key===x)?.label??labels[x]??x),abilities:abilityList(f.abilities),
        talents:(u.talents??[]).slice(0,20).map(t=>({name:t.name,maxLevel:t.maxLevel,limit:t.limit})),
        settings:'KBC検索の標準条件: 日本編等のお宝最大・未来編(章2)コスト・研究力最大・本能/玉/コンボなし。検索参考値（詳細WASMの特殊条件は未対応）。',url:BASE+'/pages/unit-detail/?'+new URLSearchParams({id:String(u.id),form:f.code,level:String(level),setup:'1',calc:JSON.stringify({talents:false})})};
    }
    if(kind==='enemy'){
      const list=data.enemies;let found=/^\d+$/.test(query)?list.filter(e=>e.id===Number(query)):list.filter(e=>normalize(e.name)===query);
      if(!found.length&&!/^\d+$/.test(query))found=list.filter(e=>normalize(e.name).includes(query));
      if(found.length!==1)return {kind,status:found.length?'ambiguous':'not_found',source:origin,candidates:found.slice(0,8).map(e=>({id:e.id,name:e.name}))};
      const e=found[0],attack=e.attacks?.reduce((a,b)=>a+b,0);
      return {kind,status:'ok',source:origin,id:e.id,name:e.name,settings:'倍率100%・お宝/特性補正なしの検索基礎値',stats:{hp:e.hp,attack,range:e.range,speed:e.speed,knockbacks:e.knockbacks,dps:e.attackCycle>0?Math.round(attack*30/e.attackCycle*100)/100:null,attackFrequencyFrames:e.attackCycle,attackFrequencySeconds:tick(e.attackCycle),attackType:e.attackType,attacks:e.attacks,foreswingFrames:e.foreswings?.[0],foreswings:e.foreswings,backswingFrames:e.backswing,castleRange:e.castleRange,ranges:e.ranges,hitRanges:e.hitRanges??e.ranges,abilityHits:e.abilityHits,waitFrames:Number.isFinite(e.attackCycle)&&Number.isFinite(e.backswing)&&e.foreswings?.length?Math.max(0,e.attackCycle-Math.max(...e.foreswings)-e.backswing+1):null,attackWaitFrames:Number.isFinite(e.attackInterval)?Math.max(0,e.attackInterval-1):null},targets:[...(e.attributes??[]).map(x=>data.attributes?.find(y=>y.key===x)?.label??labels[x]??x),...(Array.isArray(e.species)?e.species:typeof e.species==='string'?[e.species]:[]).map(x=>data.species?.find(y=>y.key===x)?.label??x)],abilities:abilityList(e.abilities),url:BASE+'/pages/tunit-detail/?id='+e.id};
    }
    const found=data.stages.filter(s=>normalize(s.id)===query||normalize(s.name)===query||normalize(s.map)===query||normalize(s.name).includes(query));
    if(found.length!==1)return {kind,status:found.length?'ambiguous':'not_found',source:origin,total:found.length,candidates:found.slice(0,8).map(s=>({id:s.id,map:s.map,name:s.name}))};
    const s=found[0];
    return {kind,status:'ok',source:origin,id:s.id,map:s.map,name:s.name,energy:s.energy,difficulty:s.difficulty,width:s.width,enemyIds:Array.isArray(s.enemies)?s.enemies.slice(0,20):[],url:BASE+'/pages/stage-search/?q='+encodeURIComponent(String(s.name))};
  }
}
function abilityList(arr){return (arr??[]).slice(0,24).map(a=>Object.fromEntries(['label','key','probability','duration','value','resistance','level','support','range','amount','percent','health','power'].filter(k=>['string','number','boolean'].includes(typeof a[k])||(k==='range'&&Array.isArray(a[k])&&a[k].every(Number.isFinite))).map(k=>[k,a[k]])));}
export function calculate(u,f,g,level){
  const max=Math.min(200,(u.maxLevel??0)+(u.plusLevel??0));
  if(!Number.isSafeInteger(level)||level<1||level>max||!Number.isFinite(g[level]))return {status:'invalid_level',requestedLevel:level,maxLevel:max};
  if(!Number.isFinite(f.hp)||!Array.isArray(f.attacks)||!f.attacks.every(Number.isFinite))fail('KBC基礎値が不明');
  // KBC Web search calculateUnitStats: growth rounding first, then maximum HP/attack treasure.
  const scale=base=>{const grew=Math.floor((base*g[level]+50)/100);return grew+Math.floor(grew*150/100);};
  const attacks=f.attacks.map(scale),attack=attacks.reduce((a,b)=>a+b,0);
  return {hp:scale(f.hp),attack,attacks,dps:f.attackCycle>0?Math.round(attack*30/f.attackCycle*100)/100:null,range:f.range,speed:f.speed,knockbacks:f.knockbacks,attackFrequencyFrames:f.attackCycle,attackFrequencySeconds:tick(f.attackCycle),attackType:f.attackType,foreswingFrames:f.foreswings?.[0],foreswings:f.foreswings,backswingFrames:f.backswing,castleRange:f.castleRange,ranges:f.ranges,hitRanges:f.hitRanges,abilityHits:f.abilityHits,waitFrames:Number.isFinite(f.attackCycle)&&Number.isFinite(f.foreswings?.at(-1))?f.attackCycle-f.foreswings.at(-1):null,cost:u.isSpirit?null:Math.floor(f.cost*1.5),rechargeFrames:u.isSpirit?null:Math.trunc(Math.max(60,f.respawn-264)),rechargeSeconds:u.isSpirit?null:tick(Math.max(60,f.respawn-264))};
}
