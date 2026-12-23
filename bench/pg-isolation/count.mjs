import pg from 'pg';
import {readFixture} from './harness/lib.mjs';
import {writeFileSync} from 'node:fs';
import assert from 'node:assert/strict';
const label=process.argv[2];
assert(/^tiny[A-Za-z]+$/.test(label));
const w=readFixture('tiny.json').workspaces[0];
const client=new pg.Client({host:process.cwd(),database:'relaycast',port:57863});await client.connect();
const snapshot=(await client.query(`select count(*)::int total,
 count(*) filter (where status='acked')::int settled,
 (select count(*)::int from workspace_events where workspace_id=$1 and type='delivery.acked')::int receipts
 from deliveries where workspace_id=$1`,[w.id])).rows[0];
const counts=(await client.query(`select count(*)::int messages,
 count(distinct m.id)::int unique_messages,count(distinct d.id)::int unique_deliveries,
 count(*) filter(where d.status='acked')::int acked,
 count(*) filter(where a.name='r0' and a.workspace_id=$1 and m.agent_id=$3 and d.workspace_id=$1)::int correct_route
 from messages m left join deliveries d on d.message_id=m.id left join agents a on a.id=d.agent_id
 where m.workspace_id=$1 and m.body like $2`,[w.id,'rcb1 '+label+' %',w.producers[0].id])).rows[0];
const result={snapshot,counts};
writeFileSync(label+'-'+process.argv[3]+'.json',JSON.stringify(result,null,2));
console.log(label,process.argv[3],result);
await client.end();
if(process.argv[3]==='caught'){
 assert.equal(snapshot.total,snapshot.settled);assert.equal(snapshot.total,snapshot.receipts);
 for(const n of Object.values(counts))assert.equal(n,360);
}
