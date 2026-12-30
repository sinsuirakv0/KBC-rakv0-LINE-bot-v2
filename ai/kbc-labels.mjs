// Match the current KBC Web detail sheet labels (units/sheet.js, enemies/view.js).
// Raw machine values remain available internally; only canonical display fields go to AI.
const number=new Intl.NumberFormat('ja-JP',{maximumFractionDigits:0});
const decimal=new Intl.NumberFormat('ja-JP',{maximumFractionDigits:2});
const numeric=v=>Number.isFinite(v)?number.format(v):null;
const time=(frames,seconds,useFrames)=>Number.isFinite(frames)?(useFrames?frames+'F':decimal.format(frames/30)+'秒'):
  (!useFrames&&Number.isFinite(seconds)?decimal.format(seconds)+'秒':null);
const typeLabel=v=>v==='area'?'範囲':v==='single'?'単体':typeof v==='string'&&v?v:null;
const attackKeys=new Set(['omni','long-range','multi-hit']);
const rangeText=rs=>Array.isArray(rs)?rs.filter(r=>Array.isArray(r)&&r.length===2&&r.every(Number.isFinite)).map(r=>r.join('〜')).join(' / '):'';
const grouping=a=>a.resistance>=100||(a.resistance==null&&a.key?.endsWith('-immune'))?'無効':a.resistance>0||a.key?.endsWith('-resist')?'耐性':'特性';
export function statDisplay(ref,{frames=false}={}){
  if(ref?.status!=='ok'||!ref.stats)return {};
  const s=ref.stats,result={};
  const set=(label,value)=>{if(value!=null&&value!=='')result[label]=value;};
  const num=(label,key)=>set(label,numeric(s[key]));
  num('体力','hp');num('KB','knockbacks');num('攻撃力','attack');num('速度','speed');num('DPS','dps');
  if(Number.isFinite(s.castleRange)&&Number.isFinite(s.range)&&s.castleRange!==s.range)set('射程/城感知',numeric(s.range)+'/'+numeric(s.castleRange));
  else num('射程','range');
  num('コスト','cost');
  set('攻撃頻度',time(s.attackFrequencyFrames,s.attackFrequencySeconds??s.attackSeconds,frames));
  set('攻撃発生',time(s.foreswingFrames,null,frames));
  set('再生産',time(s.rechargeFrames,s.rechargeSeconds,frames));
  set('待機時間',time(s.waitFrames,null,frames));
  set('攻撃後',time(s.backswingFrames,null,frames));
  const abilities=ref.abilities??[];
  set('攻撃特性',[typeLabel(s.attackType),...abilities.filter(a=>attackKeys.has(a.key)).map(a=>a.label),
    s.attacks?.length>1?'連続攻撃 '+s.attacks.length+'回':null].filter(Boolean).join(' / '));
  set(ref.kind==='enemy'?'属性・種族':'対象',(ref.targets??[]).join('、'));
  const groups={特性:[],耐性:[],無効:[]};
  for(const a of abilities){
    if(!a.label||attackKeys.has(a.key))continue;
    const group=grouping(a),label=group==='耐性'?a.label.replace(/無効$/,'耐性'):a.label;
    const details=[];
    if(group==='耐性'&&a.resistance>0&&a.resistance<100)details.push(a.resistance+'%カット');
    if(Number.isFinite(a.probability))details.push('発動'+a.probability+'%');
    if(a.duration>0)details.push(time(a.duration,null,frames));
    if(Number.isFinite(a.level))details.push('Lv'+a.level);
    if(Number.isFinite(a.percent)&&a.key!=='weaken')details.push(a.percent+'%');
    if(a.key==='weaken'&&Number.isFinite(a.percent))details.push('相手の攻撃'+decimal.format(a.percent/100)+'倍');
    if(Number.isFinite(a.power)&&a.support!=='unsupported')details.push('攻撃'+decimal.format(a.power/100)+'倍');
    if(Number.isFinite(a.health))details.push('体力'+a.health+'%以下');
    if(Array.isArray(a.range)&&a.range.length===2&&a.range.every(Number.isFinite))details.push('範囲 '+a.range.join('〜'));
    if(a.support==='unsupported')details.push('効果の計算未対応');
    groups[group].push(label+(details.length?'（'+details.join('・')+'）':''));
  }
  for(const [label,items] of Object.entries(groups))set(label,items.join('、'));
  const hits=Array.isArray(s.attacks)&&s.attacks.length>1;
  if(!hits||!s.hitRanges?.some(Boolean))set('攻撃範囲',rangeText(s.ranges));
  if(hits)set('連続攻撃',s.attacks.map((damage,i)=>[numeric(damage),Number.isFinite(s.foreswings?.[i])?'発生 '+time(s.foreswings[i],null,frames):null,
    rangeText([s.hitRanges?.[i]])?'範囲 '+rangeText([s.hitRanges[i]]):null,
    s.abilityHits?.[i]!=null?'攻撃時の特性 '+(s.abilityHits[i]?'有効':'無効'):null].filter(Boolean).join(' / ')).map((t,i)=>(i+1)+'段 '+t).join('、'));
  set('攻撃待機',time(s.attackWaitFrames,null,frames));
  if(!Object.values(groups).some(a=>a.length))set('特性','なし');
  return result;
}
export function modelKbc(ref,frames=false){
  if(ref?.status!=='ok'||!ref.stats)return ref;
  const {stats,abilities,targets,...rest}=ref;
  return {...rest,表示項目:statDisplay(ref,{frames}),特性詳細参照:abilities};
}
export function wantsFrames(question){
  return /(?:フレーム|(?:^|[^a-z])[fF](?:表記|単位|で|を|値)|(?:何|\d)F)/.test(String(question).normalize('NFKC'));
}
const broadStatus=q=>/(?:ステータス|基本性能|基本ステータス|能力値)/.test(q)&&!/(?:だけ|のみ|比較|違い|差分|より|ランキング|評価|強い|弱い|おすすめ|解説|説明|なぜ|どっち)/.test(q);
export function renderStatus(question,refs){
  if(!broadStatus(question))return null;
  const valid=refs.filter(r=>r.status==='ok'&&r.stats);
  const unique=new Map(valid.map(r=>[[r.kind,r.id,r.form,r.level].join(':'),r]));
  if(unique.size!==1||refs.some(r=>r.status!=='ok'))return null;
  const r=unique.values().next().value;
  const display=statDisplay(r,{frames:wantsFrames(question)});
  if(!Object.keys(display).length)return null;
  let message=r.name+(r.formNumber?'（第'+r.formNumber+'形態・Lv'+r.level+'）':'')+'\n';
  for(const [label,value] of Object.entries(display)){
    const line='\n'+label+'：'+value;
    if(Array.from(message+line).length>465){message+='\n※その他はKBC詳細を参照。';break;}
    message+=line;
  }
  return message+'\n\n※KBC検索参考値・'+(r.kind==='enemy'?'倍率100%':'お宝最大・本能等なし');
}
// Prose stays conversational. Resolve obvious legacy synonyms only in KBC-related answers;
// range and actual attack hit ranges must never be conflated.
export function canonicalizeReply(reply,refs){
  const found=refs.filter(r=>r.status==='ok'&&r.stats);
  if(!found.length)return reply;
  let out=String(reply).replace(/\bHP\b/gi,'体力')
    .replace(/移動速度/g,'速度').replace(/ノックバック(?:回数)?/g,'KB')
    .replace(/生産コスト/g,'コスト').replace(/再生産時間/g,'再生産')
    .replace(/攻撃(?:タイプ|形式)/g,'攻撃特性');
  // These are only changed as a numeric field label, not as phrases in ordinary prose.
  out=out.replace(/攻撃(?:速度|時間|間隔)(?=[：:]\s*\*{0,2}[\d０-９])/g,'攻撃頻度');
  if(found.every(r=>!rangeText(r.stats.ranges))){
    const ranges=new Set(found.map(r=>r.stats.range));
    out=out.replace(/攻撃範囲([：:]\s*\*{0,2})([\d,]+)(?![\d,〜～~])/g,(all,sep,value)=>ranges.has(Number(value.replaceAll(',','')))?'射程'+sep+value:all);
  }
  return out;
}
