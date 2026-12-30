// AIに渡す履歴と補助記憶は、現在のトーク・本人だけの保存データ。
const cap=(v,n)=>Array.from(String(v??'')).slice(0,n).join('');
const bytes=v=>Buffer.byteLength(JSON.stringify(v));
export function recentContext(turns){
  const selected=[];
  for(const t of turns.slice(-25).reverse()){
    const item={question:cap(t.question,340),reply:cap(t.reply,430),formattedStatus:t.formattedStatus??false};
    if(selected.length>=8||bytes([item,...selected])>3600)break;
    selected.unshift(item);
  }
  return selected;
}
export function archiveTurns(archive,old){
  const next=[...archive];
  for(const t of old)next.push(cap(t.question,100)+' → '+cap(t.reply,140));
  return next.slice(-8);
}
const grams=str=>new Set(Array.from(String(str).normalize('NFKC').toLowerCase().replace(/[\p{P}\p{Z}]/gu,'')).map((_,i,a)=>a.slice(i,i+2).join('')).filter(s=>s.length===2));
export function recall(question,archive){
  const q=grams(question);
  const scored=archive.map((v,i)=>({v,i,score:[...grams(v)].filter(x=>q.has(x)).length})).filter(x=>x.score>=2).sort((a,b)=>b.score-a.score||b.i-a.i);
  const matches=scored.slice(0,2).map(x=>x.v);
  if(!matches.length&&/前|以前|覚え|記憶|昔|思い出/.test(question))return archive.slice(-1);
  return matches;
}
export function loadMemory(chat,stored){
  if(!stored||typeof stored!=='object')return;
  chat.turns=Array.isArray(stored.turns)?stored.turns.slice(-25).filter(t=>t&&typeof t.question==='string'&&typeof t.reply==='string'):[];
  while(bytes(chat.turns)>9500)chat.turns.shift();
  chat.memory=cap(stored.memory,600);
  chat.displayName=cap(stored.displayName,64);
  chat.archive=Array.isArray(stored.archive)?stored.archive.slice(-8).map(x=>cap(x,250)):[];
  chat.lastRefs=Array.isArray(stored.lastRefs)?stored.lastRefs.slice(-4).filter(r=>r&&r.status==='ok'):[];
}
export function saveMemory(chat){
  const state={displayName:cap(chat.displayName,64),turns:chat.turns.slice(-25),memory:cap(chat.memory,600),archive:chat.archive.slice(-8),lastRefs:chat.lastRefs.slice(-4).map(({kind,status,id,name,form,level})=>({kind,status,id,name,form,level}))};
  while(bytes(state)>16000&&state.turns.length>1)state.turns.shift();
  return state;
}
