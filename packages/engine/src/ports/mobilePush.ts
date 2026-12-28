/**
 * Mobile push, provided by hosts that send APNs notifications themselves (the
 * Node self-host server). Present: the engine serves
 * `/v1/mobile/push-device` and `/v1/notifications/owner-inbox`. Omitted (the
 * hosted product serves both paths ahead of the engine): both are 404.
 */
export interface MobilePush {
  /**
   * Start delivering accepted owner-inbox alerts, without waiting for them.
   * Undefined when the host has no APNs signing key: the receiver then answers
   * 503 instead of accepting alerts nothing would send.
   */
  wakeOwnerInbox?: () => void;
}

/** App bundles a device may register for; each push goes to the device's own topic. */
export const APNS_TOPICS = ['com.agentworkforce.relayipad', 'com.agentworkforce.relayipad.alpha'] as const;
export type ApnsTopic = (typeof APNS_TOPICS)[number];
export type ApnsEnvironment = 'production' | 'sandbox';
/** Lease held while a worker sends a notification and records its result. */
export const APNS_SEND_LEASE_SECONDS = 60;

/** One APNs notification to one device. */
export interface ApnsNotification {
  deviceToken: string;
  environment: ApnsEnvironment;
  topic: ApnsTopic;
  payload: Record<string, unknown>;
  /** At most 64 bytes; pushes sharing it show as one notification. */
  collapseId?: string;
  /** Unix seconds after which APNs stops trying. */
  expiresAt?: number;
}

/**
 * - `unregistered`: the token is dead; remove that registration.
 * - `retry`: nothing is wrong with this device; try again later.
 * - `rejected`: APNs refused this push for good.
 */
export type ApnsOutcome =
  | { result: 'delivered' }
  | { result: 'unregistered' | 'retry' | 'rejected'; reason: string };

/** Sends one notification. Never throws, and never puts a device token in `reason`. */
export type ApnsSend = (notification: ApnsNotification) => Promise<ApnsOutcome>;
