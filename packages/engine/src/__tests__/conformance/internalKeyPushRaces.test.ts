import { eq, getTableName, type Table } from 'drizzle-orm';
import { describe, expect, it, vi } from 'vitest';
import { workspaces } from '../../db/tables.js';
import { beginInternalWorkspaceDeletion, pushWorkspaceKey } from '../../engine/internalAdmin.js';
import type { EngineDb } from '../../ports/database.js';
import type { EngineSelectedFields } from '../../ports/engineDb.js';
import { makeNodeStack, type TestStack } from './harness.js';

const SECRET = 'internal-race-test-secret-0123456789abcdef';

// Let the first ownership query read its real result, then commit the competing
// operation before the push resumes. The atomic guard's subquery stays intact.
function raceOwnershipCheck(db: EngineDb, compete: (handle: EngineDb) => Promise<void> | void) {
  const race = vi.fn(compete);
  const racingDb = new Proxy(db, {
    get(target, property, receiver) {
      if (property !== 'select' || race.mock.calls.length) return Reflect.get(target, property, receiver);
      return (fields: EngineSelectedFields) => ({
        from(table: Table) {
          const query = target.select(fields).from(table);
          if (getTableName(table) === 'other_workspace') {
            const then = query.then.bind(query);
            query.then = (resolve, reject) => then(async rows => {
              await race(receiver);
              return rows;
            }).then(resolve, reject);
          }
          return query;
        },
      });
    },
  });
  return { racingDb, race };
}

async function expectKeyOwner(stack: TestStack, key: string, id: string) {
  const res = await stack.app.request('/v1/workspace', { headers: { authorization: `Bearer ${key}` } });
  expect(res.status).toBe(200);
  expect(await res.json()).toMatchObject({ data: { id } });
}

describe('internal workspace key push races', () => {
  it('does not create a workspace deleted during the ownership check', async () => {
    const stack = makeNodeStack();
    const db = stack.runtime.deps.db;
    const id = 'cloud-ws-fenced';
    const { racingDb, race } = raceOwnershipCheck(db, handle => {
      beginInternalWorkspaceDeletion(handle, id).commit();
    });

    await expect(pushWorkspaceKey(racingDb, id, {
      apiKey: `rk_${'live'}_fenced_during_check_0000000000000`,
    })).rejects.toMatchObject({ code: 'workspace_deleted' });
    expect(race).toHaveBeenCalledOnce();
    expect(await db.select({ id: workspaces.id }).from(workspaces).where(eq(workspaces.id, id))).toEqual([]);
  });

  it('rolls back creation if another workspace acquires the key in its grace slot', async () => {
    const stack = makeNodeStack();
    const db = stack.runtime.deps.db;
    const owner = 'cloud-ws-grace-owner';
    const id = 'cloud-ws-grace-thief';
    const key = `rk_${'live'}_grace_slot_raced_0000000000000000`;
    const { racingDb, race } = raceOwnershipCheck(db, async () => {
      await pushWorkspaceKey(db, owner, { apiKey: key, keyGeneration: 1 });
      await pushWorkspaceKey(db, owner, {
        apiKey: `rk_${'live'}_grace_slot_rotated_00000000000000`, keyGeneration: 2, graceMs: 60_000,
      });
    });

    // Only SQLite's guard violation is translated to api_key_conflict today.
    const conflict = db.engineDialect === 'pg'
      ? { cause: { code: '23502', table: 'channels', column: 'workspace_id' } }
      : { code: 'api_key_conflict' };
    await expect(pushWorkspaceKey(racingDb, id, { apiKey: key })).rejects.toMatchObject(conflict);
    expect(race).toHaveBeenCalledOnce();
    expect(await db.select({ id: workspaces.id }).from(workspaces).where(eq(workspaces.id, id))).toEqual([]);
    await expectKeyOwner(stack, key, owner);
  });

  it('raises the fence after losing the CAS to the same key at a lower generation', async () => {
    const stack = makeNodeStack({ internalSecret: SECRET });
    const db = stack.runtime.deps.db;
    const id = 'cloud-ws-cas';
    const first = `rk_${'live'}_cas_first_key_00000000000000000000`;
    const next = `rk_${'live'}_cas_same_key_000000000000000000000`;
    await pushWorkspaceKey(db, id, { apiKey: first, keyGeneration: 1 });
    const { racingDb, race } = raceOwnershipCheck(db, async () => {
      await pushWorkspaceKey(db, id, { apiKey: next, keyGeneration: 5 });
    });

    const result = await pushWorkspaceKey(racingDb, id, { apiKey: next, keyGeneration: 7 });
    expect(race).toHaveBeenCalledOnce();
    expect(result.apiKeyGeneration).toBe(7);
    const stale = await stack.app.request(`/internal/workspaces/${id}/api-key`, {
      method: 'POST',
      headers: { authorization: `Bearer ${SECRET}`, 'content-type': 'application/json' },
      body: JSON.stringify({ api_key: first, key_generation: 6 }),
    });
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({ error: { code: 'stale_key_generation' } });
    await expectKeyOwner(stack, next, id);
  });
});
