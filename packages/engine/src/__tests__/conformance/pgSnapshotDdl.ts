import { readdirSync, readFileSync } from 'node:fs';

// PostgreSQL plan fixtures build their tables from the latest drizzle-kit
// snapshot of migrations-pg, so they plan against the real columns, unique
// constraints and indexes (partial predicates included), not a hand copy.
// `npm run check:pg-migrations` (CI) keeps the snapshot in step with
// schema.pg.ts. Foreign keys are left out: they do not change a read's plan,
// and fixtures seed rows whose nodes are missing.
type Column = { name: string; type: string; primaryKey: boolean; notNull: boolean; default?: string; identity?: unknown };
type Index = { name: string; columns: Array<{ expression: string; isExpression: boolean }>; isUnique: boolean; where?: string; method: string };
type Table = { columns: Record<string, Column>; indexes: Record<string, Index>; uniqueConstraints: Record<string, { name: string; columns: string[] }> };

const meta = new URL('../../db/migrations-pg/meta/', import.meta.url);
const latest = readdirSync(meta).filter(file => /^\d+_snapshot\.json$/.test(file)).sort().at(-1)!;
const tables = (JSON.parse(readFileSync(new URL(latest, meta), 'utf8')) as { tables: Record<string, Table> }).tables;

export function pgSnapshotTable(name: string): Table {
  const table = tables[`public.${name}`];
  if (!table) throw new Error(`no table ${name} in ${latest}`);
  return table;
}

/** CREATE TEMP TABLE (shadowing any real one) plus every index, from the snapshot. */
export function pgTempTableDdl(name: string): string {
  const table = pgSnapshotTable(name);
  const columns = Object.values(table.columns).map(column => [
    `"${column.name}" ${column.type}`,
    column.identity ? 'GENERATED ALWAYS AS IDENTITY' : '',
    column.primaryKey ? 'PRIMARY KEY' : '',
    column.notNull && !column.primaryKey ? 'NOT NULL' : '',
    column.default !== undefined ? `DEFAULT ${column.default}` : '',
  ].filter(Boolean).join(' '));
  const unique = Object.values(table.uniqueConstraints).map(constraint => `UNIQUE (${constraint.columns.map(c => `"${c}"`).join(', ')})`);
  const indexes = Object.values(table.indexes).map(index => `CREATE ${index.isUnique ? 'UNIQUE ' : ''}INDEX "${index.name}" ON "${name}" USING ${index.method} (${
    index.columns.map(column => column.isExpression ? column.expression : `"${column.expression}"`).join(', ')
  })${index.where ? ` WHERE ${index.where}` : ''}`);
  return [`CREATE TEMP TABLE "${name}" (${[...columns, ...unique].join(', ')})`, ...indexes].join(';\n');
}
