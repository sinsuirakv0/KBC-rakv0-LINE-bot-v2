import test from 'node:test';
import assert from 'node:assert/strict';
import {calculate,Kbc} from './kbc.mjs';
const u={maxLevel:50,plusLevel:20,aliases:['テスト'],forms:[{name:'試験形態',code:'f',index:0,hp:100,attacks:[50,20],attackCycle:90,range:300,speed:10,knockbacks:3,attackType:'area',cost:200,respawn:600,targets:['red'],abilities:[{label:'試験能力'}]}],id:42,growth:0};
const g=Array.from({length:201},(_,i)=>100+(i-1)*20);
test('KBC検索標準条件の成長とお宝計算・多段攻撃・F→秒',()=>{
 const r=calculate(u,u.forms[0],g,30);assert.equal(r.hp,1700);assert.equal(r.attack,1190);assert.equal(r.dps,396.67);assert.equal(r.cost,300);assert.equal(r.rechargeFrames,336);
 assert.equal(calculate(u,u.forms[0],g,50).hp,2700);
 assert.equal(calculate(u,u.forms[0],g,71).status,'invalid_level');
});
test('KBC lookup resolves aliases, explicit form and invalid levels without misidentification',async()=>{
 const db={units:[u],growth:[g]};const k=new Kbc();k.read=async()=>db;k.source=()=>({version:'fixture'});let r=await k.lookup('unit',{query:'テスト',level:50,form:'f'});assert.equal(r.status,'ok');assert.equal(r.id,42);assert.equal(r.level,50);assert.equal(r.stats.hp,2700);assert.equal((await k.lookup('unit',{query:'テスト',form:'u'})).status,'invalid_form');assert.equal((await k.lookup('unit',{query:'存在しない'})).status,'not_found');
});
