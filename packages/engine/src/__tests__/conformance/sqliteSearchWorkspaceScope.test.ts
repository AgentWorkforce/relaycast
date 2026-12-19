import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SqliteSearchIndex, workspaceFtsMatch } from '../../adapters/sqlite/search.js';
import type { MessageSearchQuery } from '../../ports/search.js';
import { createWorkspace, makeNodeStack, registerAgent, type TestStack } from './harness.js';

/**
 * messages_fts has no workspace column, so `MATCH q AND m.workspace_id = ?`
 * read every tenant's hits (content lookup + messages probe per hit) before
 * the workspace filter. Search now drops foreign hits against the
 * workspace-scoped messages_mention_fts candidate set, ranked by the same
 * messages_fts bm25.
 */
describe('SQLite message search workspace scope', () => {
  let stack: TestStack;
  beforeEach(() => { stack = makeNodeStack(); });
  afterEach(() => stack.close());

  const FOREIGN_HITS = 3000;

  async function fixture() {
    const target = await createWorkspace(stack.app, 'search-scope-target');
    const foreign = await createWorkspace(stack.app, 'search-scope-foreign');
    const alice = await registerAgent(stack.app, target.workspaceKey, 'alice');
    const bob = await registerAgent(stack.app, target.workspaceKey, 'bob');
    const mallory = await registerAgent(stack.app, foreign.workspaceKey, 'mallory');
    const sqlite = stack.runtime.handle.sqlite;
    const channelOf = (workspaceId: string) => (sqlite
      .prepare("SELECT id FROM channels WHERE workspace_id = ? AND name = 'general'")
      .get(workspaceId) as { id: string }).id;
    const general = channelOf(target.workspaceId);
    const foreignGeneral = channelOf(foreign.workspaceId);
    sqlite.prepare("INSERT INTO channels (id, workspace_id, name) VALUES ('ch-ops', ?, 'ops')").run(target.workspaceId);
    const insert = sqlite.prepare(
      'INSERT INTO messages (id, workspace_id, channel_id, agent_id, body) VALUES (?, ?, ?, ?, ?)',
    );
    const words = ['alpha', 'beta', 'gamma', 'delta'];
    sqlite.transaction(() => {
      // Foreign hits outrank every target hit and far exceed any limit.
      for (let i = 0; i < FOREIGN_HITS; i++) {
        insert.run(`f${String(i).padStart(6, '0')}`, foreign.workspaceId, foreignGeneral, mallory.agentId,
          `needle needle needle ${words[i % 4]}`);
      }
      // Target hits vary in term frequency and length so bm25 orders them.
      for (let i = 0; i < 40; i++) {
        insert.run(`t${String(i).padStart(6, '0')}`, target.workspaceId, i % 3 === 0 ? 'ch-ops' : general,
          i % 2 ? alice.agentId : bob.agentId,
          `${'needle '.repeat(1 + (i % 3))}${words[i % 4]} ${'pad '.repeat(i % 7)}café "quoted"`);
      }
      for (let i = 0; i < 500; i++) {
        insert.run(`u${String(i).padStart(6, '0')}`, target.workspaceId, general, alice.agentId, `chatter ${words[i % 4]}`);
      }
    })();
    return { target, foreign, sqlite };
  }

  function captureStatements(sqlite: TestStack['runtime']['handle']['sqlite']) {
    const statements: string[] = [];
    const prepare = sqlite.prepare.bind(sqlite);
    sqlite.prepare = ((source: string) => {
      statements.push(source);
      return prepare(source);
    }) as typeof sqlite.prepare;
    return { statements, restore: () => { sqlite.prepare = prepare; } };
  }

  const setCursor = (sqlite: TestStack['runtime']['handle']['sqlite'], cursor: string) =>
    sqlite.prepare("UPDATE maintenance_cursors SET cursor = ? WHERE id = 'mention-fts-backfill'").run(cursor);

  it('filters foreign FTS hits before row lookups and bm25 without per-row FTS queries', async () => {
    const { target, sqlite } = await fixture();
    const index = new SqliteSearchIndex(stack.runtime.deps.db);
    const capture = captureStatements(sqlite);
    let results;
    try {
      results = await index.searchMessages({ workspaceId: target.workspaceId, q: 'needle', limit: 5 });
    } finally {
      capture.restore();
    }
    expect(results).toHaveLength(5);
    expect(results.every((r) => r.workspace_id === target.workspaceId)).toBe(true);

    const searchSql = capture.statements.find((source) => source.includes('bm25(messages_fts)'));
    expect(searchSql).toContain('+fts.rowid IN (SELECT rowid FROM messages_mention_fts');
    const params = (searchSql!.match(/\?/g) ?? []).map(() => 'x');
    const plan = (sqlite.prepare(`EXPLAIN QUERY PLAN ${searchSql}`).all(...params) as Array<{ detail: string }>)
      .map((step) => step.detail);
    // messages_fts is scanned once on MATCH alone (`M`, not `=M`: no rowid
    // equality pushed down, which would re-run FTS per workspace row).
    expect(plan).toContainEqual(expect.stringMatching(/^SCAN fts VIRTUAL TABLE INDEX \d+:M\d+$/));
    // The workspace candidates are one materialized list from the mention index.
    expect(plan).toContain('LIST SUBQUERY 1');
    expect(plan).toContainEqual(expect.stringMatching(/^SCAN messages_mention_fts VIRTUAL TABLE INDEX \d+:M\d+$/));
    // Surviving hits reach messages by rowid; no workspace index walk.
    expect(plan).toContain('SEARCH m USING INTEGER PRIMARY KEY (rowid=?)');
    expect(plan.join('\n')).not.toMatch(/idx_messages_workspace|SCAN m\b|INDEX \d+:=/);
  });

  it('returns exactly the unscoped ranking, limits and filters', async () => {
    const { target, sqlite } = await fixture();
    const index = new SqliteSearchIndex(stack.runtime.deps.db);
    const queries: Array<Omit<MessageSearchQuery, 'workspaceId'>> = [
      { q: 'needle', limit: 100 },
      { q: 'needle', limit: 3 },
      { q: 'needle alpha', limit: 20 },
      { q: '"needle needle"', limit: 20 },
      { q: 'CAFÉ', limit: 20 },
      { q: '"quoted"', limit: 20 },
      { q: 'needle', channel: 'ops', limit: 20 },
      { q: 'needle', from: 'alice', limit: 20 },
      { q: 'needle', before: 't000030', after: 't000005', limit: 20 },
      { q: 'needle', channel: 'missing', limit: 20 },
      { q: 'absentword', limit: 20 },
    ];
    const run = () => Promise.all(queries.map((query) => index.searchMessages({ ...query, workspaceId: target.workspaceId })));

    const scoped = await run();
    setCursor(sqlite, '0/1'); // backfill incomplete: the original unscoped statement
    const capture = captureStatements(sqlite);
    let unscoped;
    try {
      unscoped = await run();
    } finally {
      capture.restore();
    }
    expect(capture.statements.some((source) => source.includes('messages_mention_fts'))).toBe(false);

    expect(scoped).toEqual(unscoped);
    expect(scoped[0]).toHaveLength(40);
    expect(scoped[1].map((r) => r.id)).toEqual(scoped[0].slice(0, 3).map((r) => r.id));
    for (let i = 1; i < scoped[0].length; i++) {
      expect(scoped[0][i - 1].relevance_score).toBeLessThanOrEqual(scoped[0][i].relevance_score);
    }
    expect(new Set(scoped[0].map((r) => r.relevance_score)).size).toBeGreaterThan(1);
    expect(scoped[4]).toHaveLength(20);
    expect(scoped[6].every((r) => r.channel_name === 'ops')).toBe(true);
    expect(scoped[7].every((r) => r.agent_name === 'alice')).toBe(true);
    expect(scoped[8].every((r) => r.id > 't000005' && r.id < 't000030')).toBe(true);
    expect(scoped[9]).toEqual([]);
    expect(scoped[10]).toEqual([]);
    expect(scoped.flat().every((r) => r.workspace_id === target.workspaceId)).toBe(true);
  });

  it('keeps foreign workspaces isolated in both directions', async () => {
    const { target, foreign } = await fixture();
    const index = new SqliteSearchIndex(stack.runtime.deps.db);
    const foreignResults = await index.searchMessages({ workspaceId: foreign.workspaceId, q: 'needle', limit: 100 });
    expect(foreignResults).toHaveLength(100);
    expect(foreignResults.every((r) => r.workspace_id === foreign.workspaceId)).toBe(true);
    const targetOnly = await index.searchMessages({ workspaceId: foreign.workspaceId, q: 'café', limit: 100 });
    expect(targetOnly).toEqual([]);
    expect((await index.searchMessages({ workspaceId: target.workspaceId, q: 'needle', limit: 100 }))
      .every((r) => r.workspace_id === target.workspaceId)).toBe(true);
  });

  it('keeps FTS syntax errors identical to the unscoped statement', async () => {
    const { target, sqlite } = await fixture();
    const index = new SqliteSearchIndex(stack.runtime.deps.db);
    const scoped = await index.searchMessages({ workspaceId: target.workspaceId, q: 'needle "open', limit: 5 })
      .then(() => 'ok', (error: Error) => error.message);
    setCursor(sqlite, '0/1');
    const unscoped = await index.searchMessages({ workspaceId: target.workspaceId, q: 'needle "open', limit: 5 })
      .then(() => 'ok', (error: Error) => error.message);
    expect(scoped).toBe(unscoped);
  });

  it('quotes the workspace id as one FTS5 string', () => {
    expect(workspaceFtsMatch('ws1', 'needle "a b"')).toBe('workspace_id : "ws1" AND body : (needle "a b")');
    expect(workspaceFtsMatch('w"s', 'x')).toBe('workspace_id : "w""s" AND body : (x)');
  });
});
