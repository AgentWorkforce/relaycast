import { describe, expectTypeOf, it } from 'vitest';
import type { RelayCast, SpawnAgentRequest } from '../index.js';

describe('spawn CLI types', () => {
  it('accepts any string harness ID through the public SDK', () => {
    expectTypeOf<SpawnAgentRequest['cli']>().toEqualTypeOf<string>();
    expectTypeOf<Parameters<RelayCast['agents']['spawn']>[0]['cli']>().toEqualTypeOf<string>();
  });
});
