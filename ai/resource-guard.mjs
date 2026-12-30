import {readFile} from 'node:fs/promises';

export const AI_START_RATIO=0.55;
export const AI_STOP_RATIO=0.85;
const CGROUP='/sys/fs/cgroup/';
const positiveNumber=value=>{const raw=String(value??'').trim();return /^\d+$/.test(raw)&&Number.isSafeInteger(Number(raw))?Number(raw):null;};

// Linux charges reclaimable page cache to memory.current. Use the conservative
// working-set estimate (only clean inactive file pages are subtracted).
export function memorySnapshot(currentRaw,maxRaw,stat=''){
  const current=positiveNumber(currentRaw),limit=positiveNumber(maxRaw);
  if(current===null||!limit)return null;
  const values=new Map(String(stat??'').split('\n').flatMap(line=>{
    const [key,value]=line.trim().split(/\s+/);const n=positiveNumber(value);return n===null?[]:[[key,n]];
  }));
  const inactive=values.get('inactive_file')??0;
  // The counters are sampled independently; an inconsistent value must not fake free space.
  const reclaimable=inactive<=current?Math.max(0,inactive-(values.get('file_dirty')??0)-(values.get('file_writeback')??0)):0;
  return {current,limit,reclaimable,workingSet:current-reclaimable};
}
export async function readCgroupMemory(){
  const safe=name=>readFile(CGROUP+name,'utf8').catch(()=>null);
  const [current,max,stat]=await Promise.all([safe('memory.current'),safe('memory.max'),safe('memory.stat')]);
  return memorySnapshot(current,max,stat);
}
export const exceedsMemory=(memory,ratio)=>!!memory&&memory.workingSet>memory.limit*ratio;
const mb=n=>n==null?null:Math.round(n/1e5)/10;
export const memoryLog=m=>({currentMB:mb(m?.current),workingSetMB:mb(m?.workingSet),reclaimableMB:mb(m?.reclaimable),limitMB:mb(m?.limit)});

// Poll only during one AI request. Stop the SDK child, never the LINE process.
export function watchAiMemory({read=readCgroupMemory,initial,onPressure,intervalMs=500}){
  let closed=false,pending,pressure=null,peak=initial?.workingSet??null;
  const sample=()=>{
    if(closed)return Promise.resolve();
    if(pending)return pending;
    pending=(async()=>{
      const m=await read().catch(()=>null);
      if(closed||!m)return;
      peak=Math.max(peak??0,m.workingSet);
      if(exceedsMemory(m,AI_STOP_RATIO)){
        pressure=m;closed=true;clearInterval(timer);
        await onPressure(m);
      }
    })().finally(()=>{pending=undefined;});
    return pending;
  };
  const timer=setInterval(()=>{void sample().catch(()=>{});},intervalMs);
  timer.unref?.();
  return {sample,get pressure(){return pressure;},get peakMB(){return mb(peak);},async close(){closed=true;clearInterval(timer);await pending?.catch(()=>{});}};
}
