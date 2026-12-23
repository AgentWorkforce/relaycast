import pg from 'pg';
import {setTimeout as wait} from 'node:timers/promises';
import {writeFileSync} from 'node:fs';
import assert from 'node:assert/strict';
const label=process.argv[2];
assert(/^\w+$/.test(label));
const c=new pg.Client({host:process.cwd(),port:57863,database:'relaycast'});
await c.connect();
const q=async s=>(await c.query(s)).rows;
const t=Date.now(), samples=[];
for(let i=0;i<=180;i++){
 const [r]=await q("select count(*)::int total,count(*) filter(where status='acked')::int acked,(select count(*)::int from workspace_events where type='delivery.acked') receipts, (select count(*)::int from pg_stat_activity where wait_event='advisory') waiting from deliveries");
 samples.push({elapsed:Date.now()-t,...r});
 if(i%15===0 || i===55){
   const states=await q("select status,count(*)::int as n from deliveries group by status order by status");
   console.log(JSON.stringify({drain:label,second:i,...r,states}));
 }
 if(r.total===r.receipts&&r.acked===r.total)break;
 await wait(1000);
}
const stats=await q(`select queryid::text id, substring(regexp_replace(lower(query),'[^a-z ._]', '', 'g'),1,85) shape, calls::int,rows::int,round(total_exec_time::numeric,1)::float total_ms from monitor.pg_stat_statements where userid='relaycast_runtime'::regrole order by calls desc limit 18`);
const [advisory]=await q("select sum(calls)::int calls,round(sum(total_exec_time)::numeric,2)::float total_ms from monitor.pg_stat_statements where userid='relaycast_runtime'::regrole and query ilike '%pg_advisory_xact_lock%'");
const end=samples.at(-1);
console.log(label,end);
writeFileSync(label+'-drain.json',JSON.stringify({samples,stats,advisory},null,2));
await c.end();
if(end.total!==end.receipts||end.total!==end.acked)process.exitCode=1;
