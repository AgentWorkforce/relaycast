import { and, eq, sql, type SQL } from 'drizzle-orm';
import type { Db } from '../db/index.js';
import { mobilePushDevices } from '../db/tables.js';
import * as sqlx from '../db/sqlx.js';
import { randomHex } from '../lib/crypto.js';
import type { ApnsEnvironment, ApnsTopic } from '../ports/mobilePush.js';

export interface PushDevice {
  deviceToken: string;
  environment: ApnsEnvironment;
  apnsTopic: ApnsTopic;
}

interface PushDeviceOwner {
  workspaceId: string;
  agentId: string;
}

/** Register (or renew, or move here from another workspace or agent) one device. */
export async function registerPushDevice(db: Db, owner: PushDeviceOwner, device: PushDevice, credentialHash: string): Promise<void> {
  const registration = {
    workspaceId: owner.workspaceId,
    agentId: owner.agentId,
    environment: device.environment,
    apnsTopic: device.apnsTopic,
    credentialHash,
    // Every write is a new registration, even one in the same second.
    registrationGeneration: randomHex(16),
    updatedAt: new Date(),
  };
  await db.insert(mobilePushDevices)
    .values({ deviceToken: device.deviceToken, ...registration })
    .onConflictDoUpdate({ target: mobilePushDevices.deviceToken, set: registration });
}

/** Correlated predicate for a registration whose exact accepted credential is still live. */
export function livePushRegistration(db: Db): SQL {
  const now = sqlx.now(db);
  return sql`(
    EXISTS (
      SELECT 1 FROM agent_device_tokens d
      WHERE d.workspace_id = ${mobilePushDevices.workspaceId} AND d.agent_id = ${mobilePushDevices.agentId}
        AND d.token_hash = ${mobilePushDevices.credentialHash}
        AND (d.expires_at IS NULL OR d.expires_at > ${now})
    ) OR EXISTS (
      SELECT 1 FROM agents a
      LEFT JOIN credential_upgrades u ON u.legacy_hash = ${mobilePushDevices.credentialHash}
        AND u.workspace_id = a.workspace_id AND u.principal_id = a.id
        AND u.kind = 'agent' AND u.expires_at > ${now}
      WHERE a.workspace_id = ${mobilePushDevices.workspaceId} AND a.id = ${mobilePushDevices.agentId}
        AND (
          a.token_hash IN (${mobilePushDevices.credentialHash}, u.ar_hash) OR
          (a.previous_token_expires_at > ${now} AND a.previous_token_hash = ${mobilePushDevices.credentialHash})
        )
    )
  )`;
}

/** Remove exactly the registration the app describes, only from its own agent. */
export async function unregisterPushDevice(db: Db, owner: PushDeviceOwner, device: PushDevice): Promise<void> {
  await db.delete(mobilePushDevices).where(and(
    eq(mobilePushDevices.deviceToken, device.deviceToken),
    eq(mobilePushDevices.workspaceId, owner.workspaceId),
    eq(mobilePushDevices.agentId, owner.agentId),
    eq(mobilePushDevices.environment, device.environment),
    eq(mobilePushDevices.apnsTopic, device.apnsTopic),
  ));
}

/** Drop a registration APNs reported dead, unless the device registered again since. */
export async function removeDeadPushDevice(db: Db, deviceToken: string, generation: string): Promise<void> {
  await db.delete(mobilePushDevices).where(and(
    eq(mobilePushDevices.deviceToken, deviceToken),
    eq(mobilePushDevices.registrationGeneration, generation),
  ));
}
