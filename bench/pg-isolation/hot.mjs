// Keep all load traffic on a synthetic loopback stack, never a public name.
import { readFixture, marker, Hist, sleep, httpClient } from './harness/lib.mjs';
import {writeFileSync} from 'node:fs';
const f=readFixture(process.env.RCB_FIXTURE);
const run=process.argv[2],rate=Number(process.argv[3]),sec=Number(process.argv[4]),sends=Number(process.argv[5]);
if(!/^\w{1,16}$/.test(run)||rate>822||sec>120||rate<1||sec<1||sends>12||sends<0||sends>=rate||![rate,sec,sends].every(Number.isInteger))throw Error('bounded labels and rates only');
if(!/^http:\/\/127\.0\.0\.1:\d+$/.test(f.baseUrl)||f.workspaces.length!==3)throw Error('use temporary isolated loopback fixture only');
const call=httpClient(f.baseUrl,{timeoutMs:4000});
const sink=async()=>await (await fetch('http://127.0.0.1:'+process.env.RCB_PORT+'/stats',{redirect:"error",signal:AbortSignal.timeout(3000)})).json();
const pre=await sink();
if(!pre.ready||pre.connected!==168||pre.deliveryLatency[run]) throw Error('missing receivers or stale label');
const routes=[[26,'agents',true],[20,'deliveries?limit=50'],[7,'dm/conversations'],[6,'workspace',true],[4,'agent'],[1,'inbox'],[8,'workspace/events?limit=50',true],[10,'channels/c0/messages?limit=50'],[16,'agents/p0',true],[2,'search?q=rcb1']];
const choices=routes.flatMap(([n,...rest])=>Array(n).fill(rest));
const slots=new Set(), counts={}, lat={},expected={},sequence={},failures={};
const add=(key,n)=>(lat[key]??=new Hist()).add(n);
let seed=17357;
const rnd=()=>((seed=(1664525*seed+1013904223)>>>0)/4294967296);
let offered=0,done=0,err=0,rejected=0,maxActive=0,writes=0,halt='';
const t0=Number(process.env.BEGIN_MS);if(!Number.isFinite(t0)||Math.abs(Date.now()-t0)>2000)throw Error("invalid launch");
async function one(i,due){
 const write=Math.floor(i*sends/rate)!==Math.floor((i-1)*sends/rate);
 const j=writes, wi=write ? 0 : (rnd()<.5?0:rnd()<.5?1:2);
 const w=f.workspaces[wi],p=w.producers[0];
 let kind,path,key,body,targets=[],stream,seq;
 if(write){
   writes++;
   kind='fanout';
   const target=kind==='dm'?'r'+(j%55):kind;
   path=kind==='dm'?'dm':'channels/'+kind+'/messages';
   targets=kind==='dm'?[target]:w.channels.find(c=>c.name===kind).members;
   stream=kind+'-'+target;
   const k=wi+'/'+stream; seq=sequence[k]=(sequence[k]||0)+1;
   body={text:marker(run,run+'-'+wi,stream,seq,due,240),...(kind==='dm'?{to:target}:{})};
 }else{ [path,key]=choices[Math.floor(rnd()*100)]; kind=path.split('?')[0]; }
 const r=await call(write?'POST':'GET','/v1/'+path,key?w.key:p.token,body);
 const ok=r.status>=200&&r.status<300&&r.body?.ok===true;
 const elapsed=Date.now()-due;
 add('all',elapsed);add(wi===0?'hot':'other',elapsed);add('route '+kind,elapsed);
 add(write?'send':'get',elapsed);add('wire',r.ms);
 counts[r.status]=(counts[r.status]||0)+1;
 if(!ok){err++;const code=kind+' '+r.status+' '+(r.body?.error?.code??r.error??'');failures[code]=(failures[code]||0)+1;}
 if(write&&ok)for(const name of targets){
    const id=run+'-'+wi+'|'+stream+'|'+wi+'/'+name;
    (expected[id]??=new Set()).add(seq);
 }
 done++;
}
for(let i=0;i<sec*rate;i++){
 const due=t0+Math.floor(i*1000/rate);
 if(due>Date.now())await sleep(due-Date.now());
 if(done>150&&err>Math.max(20,done*.03)){halt='error budget';break;}
 if(Date.now()-due>1000){halt='client behind';break;}
 if(slots.size>=96){rejected++;halt='96 in flight';break;}
 offered++;add('scheduleLate',Date.now()-due);
 const op=one(i,due).finally(()=>slots.delete(op));slots.add(op);maxActive=Math.max(maxActive,slots.size);
}
await Promise.all(slots);
const elapsed=Date.now()-t0;
const target=Object.values(expected).reduce((s,set)=>s+set.size,0);
let stats;
for(let n=0;n<20;n++){await sleep(500);stats=await sink();if(n>=2&&(stats.deliveryLatency[run]?.n??0)>=target)break;}
let missing=0,extra=0,dups=0,redelivered=0,reorders=0,distinct=0;
for(const [k,s] of Object.entries(stats.streams))if(s.phase===run){
  dups+=s.dups;redelivered+=s.redelivered;reorders+=s.ooo;distinct+=s.distinct;
  const absent=new Set(s.missing);
  for(let i=1;i<=s.last;i++)if(!absent.has(i)&&!expected[k]?.delete(i))extra++;
}
for(const set of Object.values(expected))missing+=set.size;
const result={run,rate,sec,sends,offered,done,writes,elapsed,err,halt,rejected,maxActive,counts,failures,target,distinct,missing,extra,dups,redelivered,reorders,sockets:stats.connected,drops:stats.drops-pre.drops,
 delivery:stats.deliveryLatency[run]?Hist.from(stats.deliveryLatency[run]).summary():null,latency:Object.fromEntries(Object.entries(lat).map(([k,h])=>[k,h.summary()]))};
writeFileSync(run+'.json',JSON.stringify(result,null,2),{mode:0o600});
console.log({...result,latency:undefined,all:result.latency.all,send:result.latency.send});
if(halt||missing||extra||dups||err||redelivered||reorders||result.drops)process.exitCode=1;
