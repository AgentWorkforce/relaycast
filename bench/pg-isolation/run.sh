#!/usr/bin/env bash
set -euo pipefail
umask 077
test "${GITHUB_ACTIONS:-}" = true
engine=$PWD/node_modules/@relaycast/engine/dist/bin/serve.js
entry=$PWD/node_modules/@relaycast/engine/dist/entrypoints/node.js
sed -i "s/serve({ fetch: app.fetch, port });/serve({ fetch: app.fetch, port, hostname: '127.0.0.1' });/" "$entry"
grep -q "hostname: '127.0.0.1'" "$entry"
cd "$(dirname "$0")"
cp -R upstream/bench/relaycast/harness .
sed -i 's/signal: AbortSignal.timeout(timeoutMs),/redirect: "error", signal: AbortSignal.timeout(timeoutMs),/' harness/lib.mjs
sed -i "s/}).listen(PORT);/}).listen(PORT, '127.0.0.1');/" harness/sink.mjs
grep -q "listen(PORT, '127.0.0.1')" harness/sink.mjs
grep -q 'redirect: "error"' harness/lib.mjs
python3 - "$TIMING" <<'PYTHON'
import sys
from pathlib import Path
p = Path("harness/sink.mjs")
s = p.read_text()
before = 'setInterval(() => { for (const c of conns) c.heartbeat(); }, HEARTBEAT_MS).unref();'
assert s.count(before)==1
if sys.argv[1]=="stagger":
    after = '''conns.forEach((c,i) => {
      setTimeout(() => {
        c.heartbeat();
        setInterval(() => c.heartbeat(), HEARTBEAT_MS).unref();
      }, Math.round(HEARTBEAT_MS*(i+1)/conns.length)).unref();
    });'''
else:
    after = before.replace('for (const c of conns)', "console.log('pulse',Date.now()); for (const c of conns)")
p.write_text(s.replace(before,after))
PYTHON
here=$PWD
cd "$(mktemp -d /tmp/rc-probe-XXXXXXXX)"
cp "$here/setup-ab.sh" .
children=()
cleanup() {
  for pid in "${children[@]}"; do kill -TERM "$pid" 2>/dev/null || true; done
  if test -f db/postmaster.pid; then pg_ctl -D "$PWD/db" -m fast stop; fi
}
trap cleanup EXIT
echo 'Setting up scratch database'
bash setup-ab.sh >setup.log 2>&1
PGHOST=$PWD PGPORT=57863 psql -X -d relaycast -v ON_ERROR_STOP=1 -c 'create schema monitor; create extension pg_stat_statements with schema monitor;'
export RELAYCAST_DATABASE_CA_FILE=$PWD/db/server.crt
export RELAYCAST_INTERNAL_SECRET_FILE=$PWD/internal RELAYCAST_WORKSPACE_BOOTSTRAP_SECRET_FILE=$PWD/bootstrap
export RELAYCAST_PUBLIC_WORKSPACE_CREATE=false RELAYCAST_TELEMETRY_DISABLED=true DO_NOT_TRACK=1
echo 'Migrating scratch database'
RELAYCAST_DATABASE_URL_FILE=$PWD/owner-url node "$engine" migrate >migrate.log 2>&1
sed 's/127.0.0.1:57863/127.0.0.1:57864/' runtime-url >proxied
python3 "$here/proxy.py" >proxy.log 2>&1 &
children+=($!)
sleep 1
export RELAYCAST_DATABASE_URL_FILE=$PWD/proxied
node "$engine" verify-db >verify.log 2>&1
source "$here/fixture.sh"
test "$RCB_BASE_URL" = http://127.0.0.1:57971
node --max-old-space-size=768 "$engine" --port 57971 --base-url "$RCB_BASE_URL" >server.log 2>&1 &
engine_pid=$!
children+=("$engine_pid")
ready() {
  for i in {1..80}; do
    if curl --noproxy '*' -fs --max-time 2 "http://127.0.0.1:$1" | grep -q "$2"; then return; fi
    sleep 1
  done
  echo "Readiness timeout $1"
  return 1
}
ready 57971/health/ready '"database":"ok"'
echo 'Provisioning 168 sockets and quiet pair'
export RCB_CONNECT_CONCURRENCY=8
RCB_OUT=$PWD/provision.json node "$here/harness/provision.mjs" >provision.log 2>&1
node "$here/harness/sink.mjs" >sink.log 2>&1 &
children+=($!)
ready 57972/ready '"connected":168'
(
  export RCB_RUN=singlejob RCB_WORKSPACES=1 RCB_RECEIVERS=1 RCB_CHANNELS=1 RCB_CHANNEL_MEMBERS=1 RCB_FANOUT_MEMBERS=0 RCB_PORT=57973 RCB_FIXTURE=$PWD/tiny.json
  node "$here/harness/provision.mjs" >tinyp.log 2>&1
  exec node "$here/harness/sink.mjs" >tinys.log 2>&1
) &
children+=($!)
ready 57973/ready '"connected":2'
failed=0
[[ "$BROADCASTS" =~ ^[04]$ ]]
phases=(Normal Recovery Triple)
if [[ "$RELAYCAST_DATABASE_POOL_MAX" == 10 ]]; then phases=(Normal); fi
for phase in "${phases[@]}"; do
  sends=$BROADCASTS
  case "$phase" in
    Normal|Recovery) rate=82 ;;
    Triple) rate=246 ;;
    Five) rate=411 ;;
    Seven) rate=575 ;;
    Burst) rate=822 ;;
  esac
  before=$(awk '{print $14+$15}' "/proc/$engine_pid/stat")
  echo "Running $phase"
  PGHOST=$PWD PGPORT=57863 psql -X -d relaycast -v ON_ERROR_STOP=1 -c 'select monitor.pg_stat_statements_reset()' >/dev/null
  export BEGIN_MS=$(node -p 'Date.now()+800')
  node "$here/cold.mjs" "tiny$phase" >cold.log 2>&1 &
  quiet=$!
  node "$here/hot.mjs" "busy$phase" "$rate" 120 "$sends" >hot.log 2>&1 || failed=1
  wait "$quiet" || failed=1
  jq -c '{phase,errors,missing,reorders,dups,foreignOnCold,foreignOnHot,send,delivery}' "tiny$phase.json"
  jq -c '{run,offered,done,err,halt,missing,reorders,dups,send:.latency.send,delivery}' "busy$phase.json"
  if [[ "$TIMING" = sync ]]; then
    awk -v ms="$BEGIN_MS" '$1=="pulse" {last=$2} END{if(last)print "Last pulse offset ms",last-ms}' sink.log
  fi
  after=$(awk '{print $14+$15}' "/proc/$engine_pid/stat")
  jq -c --argjson ticks "$((after-before))" --argjson hz "$(getconf CLK_TCK)" '{stage:.run,cpu_ms:($ticks*1000/$hz),elapsed,maxActive,latency:(.latency|map_values(.p95))}' "busy$phase.json"
  status=0
  node "$here/drain.mjs" "$phase" || status=$?
  jq -c '{first:.samples[0],last:.samples[-1],advisory}' "$phase-drain.json"
  if [[ "$status" != 0 ]]; then exit "$status"; fi
  node "$here/count.mjs" "tiny$phase" caught
  PGHOST=$PWD PGPORT=57863 psql -X -At -d relaycast -v ON_ERROR_STOP=1 <<'SQL'
SELECT 'workload', sum(calls), round(sum(total_exec_time)::numeric),sum(wal_bytes)
FROM monitor.pg_stat_statements;
SELECT 'profile', case when query ilike '%advisory%' then 'lock' when query ilike '%workspace_events%' then 'event' when query ilike '%deliveries%' then 'delivery' when query ilike '%agents%' then 'agent' else 'other' end, sum(calls),round(sum(total_exec_time)::numeric),sum(wal_bytes)
FROM monitor.pg_stat_statements GROUP BY 2 ORDER BY 3 DESC;
SQL
  if ! jq -e '.halt=="" and .err==0' "busy$phase.json" >/dev/null; then exit 1; fi
  if [[ "$phase" = Normal && "${#phases[@]}" -gt 1 ]]; then
    # Only the dedicated PG fixture, after all expected receipts have settled.
    [[ "$PWD" = /tmp/rc-probe-* && -f "$PWD/db/postmaster.pid" ]]
    pg_ctl -D "$PWD/db" -m fast stop
    sleep 3
    pg_ctl -D "$PWD/db" -l "$PWD/pg.log" -o "-k $PWD -h 127.0.0.1 -p 57863 -c ssl=on -c max_connections=96 -c shared_buffers=96MB -c log_statement=none -c shared_preload_libraries=pg_stat_statements" start
    ready 57971/health/ready '"database":"ok"'
    ready 57972/ready '"connected":168'
    ready 57973/ready '"connected":2'
    echo "Scratch PG restarted and all clients ready"
  fi
  sleep 2
done
exit "$failed"
