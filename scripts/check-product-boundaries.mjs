// Cap legacy product references in production code. Tests, documentation and
// examples remain free to describe compatibility behavior. Use --record only
// after reviewing a boundary change, and shrink the baseline as v1 retires.
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';

const baseline = new URL('./product-boundaries.json', import.meta.url);
const files = execFileSync('git', ['ls-files', '-z', '--',
  'packages/engine/src', 'packages/types/src', 'packages/sdk-typescript/src', 'packages/mcp/src',
], { encoding: 'utf8' }).split('\0');
const product = /(?:agent[ -]?relay(?:\.com)?|owner[_-]approval|owner[_-]inbox|cloud_user_id|cloud_workspace_id|apns|com\.agentworkforce|needs your input|ios_native)/gi;
const counts = {};
for (const file of files) {
  if (!/\.[cm]?tsx?$/.test(file) || /(__tests__|fixtures|\.(test|spec)\.)/.test(file)) continue;
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (/^\s*(\/\/|\*|\/\*)/.test(line)) continue;
    for (const match of line.match(product) ?? []) {
      const key = file + ' ' + match.toLowerCase();
      counts[key] = (counts[key] ?? 0) + 1;
    }
  }
}
if (process.argv[2] === '--record') {
  writeFileSync(baseline, JSON.stringify(counts, null, 2) + '\n');
} else {
  const allowed = JSON.parse(readFileSync(baseline, 'utf8'));
  for (const [key, count] of Object.entries(counts)) {
    if (count > (allowed[key] ?? 0)) {
      console.error('New product dependency. See AGENTS.md.', key);
      process.exitCode = 1;
    }
  }
}
