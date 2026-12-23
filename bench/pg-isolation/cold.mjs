import {readFixture,httpClient,marker,sleep,Hist} from './harness/lib.mjs';
import {writeFileSync} from 'node:fs';
import assert from 'node:assert/strict';
const f=readFixture('tiny.json'),other=readFixture('fixture.json');
assert.equal(f.baseUrl,'http://127.0.0.1:57971');assert.equal(f.workspaces.length,1);
const w=f.workspaces[0];assert.equal(w.receivers.length,1);
assert(other.workspaces.length===3 && other.workspaces.every(v=>v.id!==w.id));
const call=httpClient(f.baseUrl,{timeoutMs:4000});
const phase=process.argv[2];
assert(/^tiny[A-Za-z]+$/.test(phase));
const rate=3, seconds=120,count=rate*seconds;
const start=Number(process.env.BEGIN_MS);
assert(Math.abs(Date.now()-start)<2000);
const sink=async(port)=>await(await fetch('http://127.0.0.1:'+port+'/stats',{signal:AbortSignal.timeout(4000),redirect:'error'})).json();
const pre=await sink(57973);
assert(pre.connected===2&&pre.ready&&!pre.deliveryLatency[phase]);
const completions=[],stats={},send=new Hist(),wire=new Hist(),lag=new Hist();
let active=0,maxActive=0,errors=0;
const accepted=new Set();
for(let j=0;j<count;j++){
 const due=start+Math.floor((j+0.25)*1000/rate);
 if(Date.now()<due)await sleep(due-Date.now());
 lag.add(Date.now()-due);
 if(active>=15||Date.now()-due>1000)throw Error('cold driver behind');
 active++;maxActive=Math.max(active,maxActive);
 const seq=j+1;
 completions.push(call('POST','/v1/dm',w.producers[0].token,{to:'r0',text:marker(phase,phase+'-tiny','dm-r0',seq,due,240)}).then(r=>{
  active--;stats[r.status]=(stats[r.status]||0)+1;
  send.add(Date.now()-due);wire.add(r.ms);
  if(r.status!==201||r.body?.ok!==true||!r.body?.data?.id)errors++;
  else accepted.add(r.body.data.id);
 }));
}
await Promise.all(completions);
const elapsed=Date.now()-start;
let post;
for(let i=0;i<20;i++){await sleep(500);post=await sink(57973);if(i>=2&&post.deliveryLatency[phase]?.n>=count)break;}
const host=await sink(57972);
const stream=post.streams[phase+'-tiny|dm-r0|0/r0'];
const result={phase,rate,seconds,count,elapsed,errors,maxActive,http:stats,distinctIds:accepted.size,send:send.summary(),wire:wire.summary(),scheduleLag:lag.summary(),delivery:post.deliveryLatency[phase]?Hist.from(post.deliveryLatency[phase]).summary():null,distinct:stream?.distinct??0,last:stream?.last??0,missing:stream?.missingCount??count,dups:stream?.dups??0,redelivered:stream?.redelivered??0,reorders:stream?.ooo??0,drops:post.drops-pre.drops,sockets:post.connected,foreignOnCold:Object.keys(post.deliveryLatency).filter(k=>!k.startsWith('tiny')).length,foreignOnHot:Object.keys(host.deliveryLatency).filter(k=>k.startsWith('tiny')).length};
writeFileSync(phase+'.json',JSON.stringify(result,null,2));
console.log(phase,result);
assert.equal(errors,0);
assert.equal(result.distinctIds,count);
assert.equal(result.distinct,count);
assert.equal(result.last,count);
assert.equal(result.delivery.n,count);
assert.equal(result.sockets,2);
assert.equal(result.dups+result.redelivered+result.reorders+result.drops+result.foreignOnCold+result.foreignOnHot+result.missing,0);
