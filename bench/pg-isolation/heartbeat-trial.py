"""Benchmark-only patch of the ephemeral checkout, never a release artifact."""
from pathlib import Path
from os import environ
limit=int(environ['PULSE_LIMIT'])
assert limit in (0,12,20)
if limit:
    p=Path('packages/engine/src/engine/node.ts')
    s=p.read_text()
    start='  await serializeNodeOp(args.workspaceId, args.nodeId, async () => {'
    end='  });\n  if (postLockDeviceDisconnect !== null)'
    assert s.count(start)==s.count(end)==1
    s=s.replace(start,start+'''
  const limited = message.type === 'node.heartbeat' && args.db.engineDialect === 'pg';
  if (limited) await acquirePulse();
  try {''').replace(end,'''  } finally {
    if (limited) releasePulse();
  }
'''+end)
    p.write_text(s+'''
let pulseActive = 0;
const pulseQueue: (() => void)[] = [];
async function acquirePulse() {
  if (pulseActive < LIMIT) { pulseActive++; return; }
  await new Promise<void>(resolve => pulseQueue.push(resolve));
}
function releasePulse() {
  const next = pulseQueue.shift();
  if (next) next();
  else pulseActive--;
}
'''.replace('LIMIT',str(limit)))
