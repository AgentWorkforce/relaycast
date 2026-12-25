import { and, eq } from 'drizzle-orm';
import type { Db } from '../db/index.js';
import { mobilePushDevices } from '../db/tables.js';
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
export async function registerPushDevice(db: Db, owner: PushDeviceOwner, device: PushDevice): Promise<void> {
  const registration = {
    workspaceId: owner.workspaceId,
    agentId: owner.agentId,
    environment: device.environment,
    apnsTopic: device.apnsTopic,
    // Every write is a new registration, even one in the same second.
    registrationGeneration: randomHex(16),
    updatedAt: new Date(),
  };
  await db.insert(mobilePushDevices)
    .values({ deviceToken: device.deviceToken, ...registration })
    .onConflictDoUpdate({ target: mobilePushDevices.deviceToken, set: registration });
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
