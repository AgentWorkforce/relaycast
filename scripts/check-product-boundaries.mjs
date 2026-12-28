// Ratchet legacy product vocabulary across file moves. Scope this to production
// sources. Contract examples and adapter conformance fixtures belong in tests.
import { execFileSync } from 'node:child_process';
const base = process.argv[2];
if (!base || !/^[0-9a-f]{40}$/.test(base)) throw Error('Pass the full base commit SHA');
const diff = execFileSync('git', ['diff', '--no-renames', '--unified=0', base, '--',
  'packages/engine/src', 'packages/types/src', 'packages/sdk-typescript/src', 'packages/mcp/src',
], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
const product = /\b(?:agent[ -]?relay(?:\.com)?|owner[_-]approval|owner[_-]inbox|cloud_user_id|cloud_workspace_id|apns|com\.agentworkforce|needs your input|ios_native)\b/i;
const counts = new Map();
let file;
for (const line of diff.split('\n')) {
  if (line.startsWith('diff --git ')) file = line.split(' b/').at(-1);
  if (!file || !/\.[cm]?tsx?$/.test(file) || /(__tests__|fixtures|\.(test|spec)\.)/.test(file)) continue;
  if (!/^[+-]/.test(line) || !product.test(line) || /^(\+\+\+|---)/.test(line)) continue;
  const source = line.slice(1).trim();
  if (/^(\/\/|\*|\/\*)/.test(source)) continue;
  const row = counts.get(source) ?? { count: 0, file };
  row.count += line[0] === '+' ? 1 : -1;
  if (line[0] === '+') row.file = file;
  counts.set(source, row);
}
for (const [source, row] of counts) {
  if (row.count <= 0) continue;
  console.error(row.file, 'New product dependency. See AGENTS.md.', source.slice(0, 120));
  process.exitCode = 1;
}
