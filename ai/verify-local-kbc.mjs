import assert from 'node:assert/strict';
import {Kbc} from './kbc.mjs';
import {LabChat} from './chat.mjs';
import {statDisplay} from './kbc-labels.mjs';
// Public verified DB only. No provider credentials, no LINE access, no external model inference.
const chat=new LabChat(null,new Kbc(),'');
chat.infer=async()=>assert.fail('The direct KBC path must never call an AI');
const r=await chat.turn('おはよう！ にゃんまのlv50、のせいのう。みたい',{external:true,localDirect:true});
assert.equal(r.intent,'kbc');assert.equal(r.apiRequests,0);assert.equal(r.kbcSearches,1);
if(r.refs[0]?.status!=='ok')console.log(JSON.stringify({status:r.refs[0]?.status,candidates:r.refs[0]?.candidates,total:r.refs[0]?.total}));
assert.equal(r.refs[0]?.status,'ok',r.refs[0]?.status);
assert.equal(r.refs[0].id,44);assert.equal(r.refs[0].name,'獄炎鬼にゃんま');assert.equal(r.refs[0].form,'s');assert.equal(r.refs[0].level,50);
const stats=statDisplay(r.refs[0]);assert.ok(stats.体力);assert.ok(stats.攻撃力);
assert.match(r.reply,/おはよう！/);assert.ok(r.reply.includes('体力：'+stats.体力));assert.ok(r.reply.includes('攻撃力：'+stats.攻撃力));
console.log(JSON.stringify({passed:true,version:r.refs[0].source.version,id:r.refs[0].id,name:r.refs[0].name,form:r.refs[0].form,level:r.refs[0].level,stats,apiRequests:r.apiRequests,reply:r.reply}));
