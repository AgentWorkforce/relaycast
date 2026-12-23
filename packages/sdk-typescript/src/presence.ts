import type { HttpClient } from './client.js';
import { RelayError } from './errors.js';
import type { AgentPresenceInfo, AgentPresenceQuery } from './types.js';

export async function listPresence(client: HttpClient, query?: AgentPresenceQuery): Promise<AgentPresenceInfo[]> {
  const path = '/v1/agents/presence';
  if (query?.skill === undefined) return client.get(path);

  const skill = query.skill.trim();
  if (!skill) throw new Error('skill must not be blank');
  const rows = await client.get<AgentPresenceInfo[]>(path, { skill });
  // Older engines ignore unknown filters and return the whole roster.
  const target = skill.toLowerCase();
  for (const { matchedSkill } of rows) {
    if (!matchedSkill || (matchedSkill.id.toLowerCase() !== target && matchedSkill.name.toLowerCase() !== target)) {
      throw new RelayError('transport_error', 'Server did not apply the presence skill filter', { retryable: false });
    }
  }
  return rows;
}
