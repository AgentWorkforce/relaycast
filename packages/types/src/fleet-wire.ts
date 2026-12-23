import { z } from 'zod';

export type FleetWireJsonValue =
  | string
  | number
  | boolean
  | null
  | FleetWireJsonValue[]
  | { [key: string]: FleetWireJsonValue };

export const FleetWireJsonValueSchema: z.ZodType<FleetWireJsonValue> = z.lazy(() =>
  z.union([
    z.string(),
    z.number().finite(),
    z.boolean(),
    z.null(),
    z.array(FleetWireJsonValueSchema),
    z.record(z.string(), FleetWireJsonValueSchema),
  ]),
);

export const FleetWireVersionSchema = z.literal(1);
export type FleetWireVersion = z.infer<typeof FleetWireVersionSchema>;

export const FleetDeliveryModeSchema = z.enum(['wait', 'steer']);
export type FleetDeliveryMode = z.infer<typeof FleetDeliveryModeSchema>;

/**
 * Negotiates an authoritative delivery cursor in `agent.register` replies.
 * It is a capacity capability so older engines never materialize it as an
 * invokable action.
 */
export const FLEET_DELIVERY_CURSOR_CAPABILITY = 'relay:delivery-cursor-v1';
/** Connection-negotiated additive sender reply-intent in delivery payloads. */
export const FLEET_REPLY_INTENT_CAPABILITY = 'relay:reply-intent-v1';

/**
 * Capability metadata opt-in for authenticated caller provenance on
 * `action.invoke`. Engines must omit the additive caller fields unless the
 * exact action capability advertises this value, keeping older strict wire
 * parsers compatible during rolling upgrades.
 */
export const FLEET_ACTION_CALLER_METADATA_KEY = 'relay.action-caller';
export const FLEET_ACTION_CALLER_METADATA_VERSION = 'v1';

const FleetWireEnvelopeFields = {
  v: FleetWireVersionSchema,
} as const;

const FleetRequestEnvelopeFields = {
  ...FleetWireEnvelopeFields,
  id: z.string().optional(),
} as const;

const FleetResponseEnvelopeFields = {
  ...FleetWireEnvelopeFields,
  id: z.string(),
} as const;

/**
 * Canonical capability kinds. `action` capabilities are invokable handlers the
 * engine materializes and dispatches to the registering provider; `capacity`
 * capabilities (`spawn:<harness>`, `release`) describe what a node can run and
 * feed placement and `ctx.spawnAgent` delegation without being materialized.
 * Registrations that omit `kind` (or carry a legacy value) are classified by
 * name: `spawn:*` and `release` are capacity, everything else is an action.
 */
export const FleetCapabilityKindSchema = z.enum(['action', 'capacity']);
export type FleetCapabilityKind = z.infer<typeof FleetCapabilityKindSchema>;

export const FleetCapabilitySchema = z
  .object({
    name: z.string(),
    kind: z.string().optional(),
    /** `action` capability opts into a workspace-global alias claiming this name. */
    global: z.boolean().optional(),
    /** `action` capability opts into the offline queue when its provider is down. */
    queue: z.boolean().optional(),
    /** Task handlers must accept an execution fence before starting work. */
    execution_mode: z.enum(['short', 'task']).optional(),
    metadata: z.record(z.string(), FleetWireJsonValueSchema).optional(),
  })
  .strict();
export type FleetCapability = z.infer<typeof FleetCapabilitySchema>;

/**
 * Provider identity carried on connection-scoped node frames. `name` is the
 * provider's stable identity — persistence, capability-conflict checks, and
 * routing key on it. `instance_id` is the connection epoch: re-registering the
 * same name with a new instance replaces the previous attachment (reconnect),
 * while a name whose current instance is still connected is rejected.
 */
export const FleetProviderIdentitySchema = z
  .object({
    name: z.string(),
    instance_id: z.string(),
  })
  .strict();
export type FleetProviderIdentity = z.infer<typeof FleetProviderIdentitySchema>;

/**
 * Placement-safe repository identity. Repository advertisements are public
 * owner/name keys, never filesystem paths or clone URLs.
 */
export const FleetRepoKeySchema = z
  .string()
  .min(3)
  .max(201)
  .regex(
    /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/,
    'repo key must use owner/name with no filesystem path or URL',
  )
  .refine(
    (repoKey) => repoKey.split('/').every((segment) => segment !== '.' && segment !== '..'),
    'repo key segments cannot be . or ..',
  );
export type FleetRepoKey = z.infer<typeof FleetRepoKeySchema>;

// Pre-repo_keys clients advertise either a single repository name or an
// owner/name key in tags. Keep that safe legacy shape without widening the new
// repo_keys field beyond its canonical owner/name contract.
const FleetLegacyRepoTagValueSchema = z
  .string()
  .min(1)
  .max(201)
  .regex(
    /^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)?$/,
    'legacy repo tag must use name or owner/name with no filesystem path or URL',
  )
  .refine(
    (repoKey) => repoKey.split('/').every((segment) => segment !== '.' && segment !== '..'),
    'legacy repo tag segments cannot be . or ..',
  );

export const FleetNodeTagSchema = z.string().superRefine((tag, ctx) => {
  if (!tag.startsWith('repo:')) return;
  const parsed = FleetLegacyRepoTagValueSchema.safeParse(tag.slice('repo:'.length));
  if (!parsed.success) {
    ctx.addIssue({
      code: 'custom',
      message: 'repo tag must use repo:<name> or repo:<owner/name> with no filesystem path or URL',
    });
  }
});

/** Per-capability outcome reported in a `node.register` reply. */
export const FleetCapabilityAcceptanceSchema = z
  .object({
    name: z.string(),
    kind: FleetCapabilityKindSchema,
    accepted: z.boolean(),
    reason: z.string().optional(),
  })
  .strict();
export type FleetCapabilityAcceptance = z.infer<typeof FleetCapabilityAcceptanceSchema>;

function forbidOwnProperty(property: string) {
  return (message: object, ctx: z.RefinementCtx): void => {
    if (Object.prototype.hasOwnProperty.call(message, property)) {
      ctx.addIssue({
        code: 'custom',
        path: [property],
        message: `action.result must omit ${property} for this variant`,
      });
    }
  };
}

export const FleetNodeRegisterMessageSchema = z
  .object({
    ...FleetRequestEnvelopeFields,
    type: z.literal('node.register'),
    name: z.string(),
    node_id: z.string(),
    // Absent means the synthetic `default` provider (the current broker), keyed
    // to the connection epoch — additive migration for pre-provider clients.
    provider: FleetProviderIdentitySchema.optional(),
    // The registering provider's own capabilities (fully replaces its prior set).
    capabilities: z.array(FleetCapabilitySchema),
    // Provider-level capacity; the node figure is the aggregate across providers.
    max_agents: z.number().int().nonnegative(),
    // `cloud:*` is reserved for control-plane lifecycle tags set at enrollment.
    // The engine ignores (and logs) any `cloud:*` entry here and keeps the
    // node's enrolled `cloud:*` tags instead.
    tags: z.array(FleetNodeTagSchema),
    // Placement-safe repository identities. The engine persists these as
    // `repo:<owner/name>` tags so existing node roster readers can consume them.
    repo_keys: z.array(FleetRepoKeySchema).optional(),
    version: z.string(),
    machine_id: z.string().optional(),
    // Absent and null both mean a fresh node with no resume cursor.
    resume_cursor: z.string().nullable().optional(),
  })
  .strict();
export type FleetNodeRegisterMessage = z.infer<typeof FleetNodeRegisterMessageSchema>;

export const FleetNodeHeartbeatMessageSchema = z
  .object({
    ...FleetRequestEnvelopeFields,
    type: z.literal('node.heartbeat'),
    // Heartbeats are provider-scoped by connection; absent provider means the
    // synthetic `default` provider. Load/active_agents/handlers_live describe
    // the sending provider, and the node figures aggregate across providers.
    provider: FleetProviderIdentitySchema.optional(),
    // Normalized utilization (0–1, including machine utilization for unlimited
    // providers) is absent/null until the provider has a genuine
    // measurement. Numeric values from legacy clients remain accepted for wire
    // compatibility but are only trusted when load_reported is explicitly true.
    load: z.number().finite().min(0).max(1).nullable().optional(),
    load_reported: z.boolean().optional(),
    active_agents: z.number().int().nonnegative(),
    handlers_live: z.boolean(),
    // Roster snapshot carried for liveness: lets the engine refresh a node's
    // descriptor (name/capabilities/max_agents/version) from the steady-state
    // heartbeat without waiting for a fresh node.register — important after an
    // engine restart where the broker keeps heartbeating an already-registered
    // node. All optional and backward-compatible: a minimal heartbeat
    // (load/active_agents/handlers_live only) is still valid.
    //
    // NOTE: the broker does NOT send last_heartbeat_at — receipt time is stamped
    // server-side by the engine as the single source of truth for liveness.
    name: z.string().optional(),
    node_id: z.string().optional(),
    capabilities: z.array(FleetCapabilitySchema).optional(),
    max_agents: z.number().int().nonnegative().optional(),
    version: z.string().optional(),
  })
  .superRefine((message, ctx) => {
    if (message.load_reported === true && typeof message.load !== 'number') {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['load'],
        message: 'load must be numeric when load_reported is true',
      });
    }
  })
  .strict();
export type FleetNodeHeartbeatMessage = z.infer<typeof FleetNodeHeartbeatMessageSchema>;

export const FleetNodeDeregisterMessageSchema = z
  .object({
    ...FleetRequestEnvelopeFields,
    type: z.literal('node.deregister'),
    // Removes this provider's attachment and persisted capability set; absent
    // provider means the synthetic `default` provider.
    provider: FleetProviderIdentitySchema.optional(),
  })
  .strict();
export type FleetNodeDeregisterMessage = z.infer<typeof FleetNodeDeregisterMessageSchema>;

/**
 * `node.spawn` — a provider's handler context delegating a spawn to its own
 * node's capacity executor (the broker provider). Capacity-direct: the engine
 * bypasses action dispatch, so a `spawn:<harness>` shadow handler that delegates
 * cannot re-enter itself. The target is always the connection's node — a node
 * credential cannot direct a spawn at another node (that is workspace-level
 * placement, which uses agent/workspace credentials).
 */
export const FleetNodeSpawnMessageSchema = z
  .object({
    ...FleetRequestEnvelopeFields,
    type: z.literal('node.spawn'),
    input: z.record(z.string(), FleetWireJsonValueSchema),
  })
  .strict();
export type FleetNodeSpawnMessage = z.infer<typeof FleetNodeSpawnMessageSchema>;

export const FleetAgentRegisterMessageSchema = z
  .object({
    ...FleetRequestEnvelopeFields,
    type: z.literal('agent.register'),
    auto_join_general: z.boolean().optional(),
    name: z.string(),
    invocation_id: z.string().optional(),
    session_ref: z.string().optional(),
    resumable: z.boolean().optional(),
  })
  .strict();
export type FleetAgentRegisterMessage = z.infer<typeof FleetAgentRegisterMessageSchema>;

/**
 * Explicit recovery of an identity already owned by this authenticated node.
 * `agent.register` is create-only; a broker must name recovery intent and bind
 * it to the immutable id it previously received.
 */
export const FleetAgentRecoverMessageSchema = z
  .object({
    ...FleetRequestEnvelopeFields,
    type: z.literal('agent.recover'),
    name: z.string(),
    expected_agent_id: z.string(),
    invocation_id: z.string().optional(),
    session_ref: z.string().optional(),
    resumable: z.boolean().optional(),
  })
  .strict();
export type FleetAgentRecoverMessage = z.infer<typeof FleetAgentRecoverMessageSchema>;

export const FleetAgentDeregisterMessageSchema = z
  .object({
    ...FleetRequestEnvelopeFields,
    type: z.literal('agent.deregister'),
    agent_id: z.string(),
    name: z.string().optional(),
  })
  .strict();
export type FleetAgentDeregisterMessage = z.infer<typeof FleetAgentDeregisterMessageSchema>;

/**
 * Consumption (broker / SDK -> relaycast). Cumulative by `up_to_seq`, or a
 * single row by `delivery_id` (an out-of-order success behind a row that is
 * still unconsumed); at least one is required. When `delivery_id` is given it
 * is applied to that row only and `up_to_seq` is ignored, so a watermark can
 * never be inferred past a gap.
 */
export const FleetDeliveryAckMessageSchema = z
  .object({
    ...FleetRequestEnvelopeFields,
    type: z.literal('delivery.ack'),
    agent: z.string(),
    up_to_seq: z.number().int().nonnegative().optional(),
    delivery_id: z.string().min(1).optional(),
  })
  .strict()
  .refine((frame) => frame.delivery_id !== undefined || frame.up_to_seq !== undefined, {
    message: 'delivery.ack requires delivery_id or up_to_seq',
    path: ['up_to_seq'],
  });
export type FleetDeliveryAckMessage = z.infer<typeof FleetDeliveryAckMessageSchema>;

/**
 * Receiver-software acceptance (broker / SDK -> relaycast): the receiving
 * client durably stored the delivery in its inbox, before any handler or model
 * ran. Cumulative by `up_to_seq` like `delivery.ack`, or a single row by
 * `delivery_id`; at least one is required. It moves the row to `delivered`
 * and stamps `accepted_at`; `delivery.ack` remains the consumed signal.
 */
export const FleetDeliveryAcceptedMessageSchema = z
  .object({
    ...FleetRequestEnvelopeFields,
    type: z.literal('delivery.accepted'),
    agent: z.string(),
    delivery_id: z.string().min(1).optional(),
    up_to_seq: z.number().int().nonnegative().optional(),
  })
  .strict()
  .refine((frame) => frame.delivery_id !== undefined || frame.up_to_seq !== undefined, {
    message: 'delivery.accepted requires delivery_id or up_to_seq',
    path: ['up_to_seq'],
  });
// When `delivery_id` is given it is applied to that row only and `up_to_seq`
// is ignored (see `FleetDeliveryAckMessageSchema`).
export type FleetDeliveryAcceptedMessage = z.infer<typeof FleetDeliveryAcceptedMessageSchema>;

export const FleetTaskContextSchema = z.object({
  run_id: z.string().min(1).max(512).refine(value => value.trim() === value),
  step_id: z.string().min(1).max(512).refine(value => value.trim() === value),
  dispatch_id: z.string().min(1).max(512).refine(value => value.trim() === value),
  timeout_ms: z.number().int().min(1).max(86_400_000),
}).strict();
export type FleetTaskContext = z.infer<typeof FleetTaskContextSchema>;

export const FleetTaskExecutionSchema = z.object({
  execution_id: z.string().min(1),
  run_id: z.string(),
  step_id: z.string(),
  dispatch_id: z.string(),
  deadline: z.string().datetime(),
}).strict();

export const FleetActionAcceptMessageSchema = z.object({
  ...FleetRequestEnvelopeFields,
  id: z.string().min(1),
  type: z.literal('action.accept'),
  invocation_id: z.string().min(1),
  execution_id: z.string().min(1),
  worker_generation: z.string().min(1).max(512),
}).strict();
export type FleetActionAcceptMessage = z.infer<typeof FleetActionAcceptMessageSchema>;

const taskResultFields = {
  final: z.boolean().optional(),
  execution_id: z.string().min(1).optional(),
  worker_generation: z.string().min(1).max(512).optional(),
  accounting: z.record(z.string(), z.number().finite().nonnegative()).optional(),
};

function requireTaskResultFence(message: {
  id?: string; final?: boolean; execution_id?: string; worker_generation?: string;
  accounting?: Record<string, number>;
}, context: z.RefinementCtx) {
  if (message.final === undefined && message.execution_id === undefined
    && message.worker_generation === undefined && message.accounting === undefined) return;
  for (const field of ['id', 'final', 'execution_id', 'worker_generation'] as const) {
    if (message[field] === undefined || message[field] === '') {
      context.addIssue({ code: 'custom', path: [field], message: 'Task results require a correlated execution fence and explicit final flag' });
    }
  }
}

export const FleetActionResultOutputMessageSchema = z
  .object({
    ...FleetRequestEnvelopeFields,
    ...taskResultFields,
    type: z.literal('action.result'),
    invocation_id: z.string(),
    output: FleetWireJsonValueSchema,
    error: z.never().optional(),
  })
  .strict()
  .superRefine(forbidOwnProperty('error'))
  .superRefine(requireTaskResultFence);
export type FleetActionResultOutputMessage = z.infer<typeof FleetActionResultOutputMessageSchema>;

export const FleetActionResultErrorMessageSchema = z
  .object({
    ...FleetRequestEnvelopeFields,
    ...taskResultFields,
    type: z.literal('action.result'),
    invocation_id: z.string(),
    error: z.string(),
    output: z.never().optional(),
  })
  .strict()
  .superRefine(forbidOwnProperty('output'))
  .superRefine(requireTaskResultFence);
export type FleetActionResultErrorMessage = z.infer<typeof FleetActionResultErrorMessageSchema>;

export const FleetActionResultMessageSchema = z.union([
  FleetActionResultOutputMessageSchema,
  FleetActionResultErrorMessageSchema,
]);
export type FleetActionResultMessage = z.infer<typeof FleetActionResultMessageSchema>;

export const FleetInventoryAgentSchema = z
  .object({
    agent_id: z.string(),
    name: z.string(),
    invocation_id: z.string().optional(),
    session_ref: z.string().optional(),
  })
  .strict();
export type FleetInventoryAgent = z.infer<typeof FleetInventoryAgentSchema>;

export const FleetInventorySyncMessageSchema = z
  .object({
    ...FleetRequestEnvelopeFields,
    type: z.literal('inventory.sync'),
    agents: z.array(FleetInventoryAgentSchema),
  })
  .strict();
export type FleetInventorySyncMessage = z.infer<typeof FleetInventorySyncMessageSchema>;

export const AgentRegisterReplyDataSchema = z
  .object({
    agent_id: z.string(),
    token: z.string(),
    name: z.string().optional(),
    // Returned only to nodes that advertise FLEET_DELIVERY_CURSOR_CAPABILITY.
    delivery_ack_seq: z.number().int().nonnegative().optional(),
  })
  .strict();
export type AgentRegisterReplyData = z.infer<typeof AgentRegisterReplyDataSchema>;

/**
 * `node.register` reply data. Carries the resolved provider identity and
 * per-capability acceptance alongside the node's public descriptor (which is
 * passed through as additional fields).
 */
/**
 * Server-authored admission contract, independent of client capabilities.
 * v1 guarantees create-only agent.register with request-ID echo, authenticated
 * provider/origin binding, auto_join_general:false, and token-hash-guarded release.
 * It does not make registration requests idempotent or recover lost replies.
 */
export const NODE_REGISTRATION_CONTRACT_V1 = 'relay:node-registration-v1' as const;

/**
 * Inbound frames (and frame forms) the engine understands beyond the v5
 * baseline, announced in the `node.register` reply so a node never parses
 * versions: send a listed frame only when the reply lists it. Older engines
 * omit the field.
 */
export const NODE_CAPABILITY_DELIVERY_ACCEPTED = 'delivery.accepted' as const;
/**
 * `delivery.ack { agent, delivery_id }`: one row consumed on its own, cursor
 * untouched. Older engines accept only the cumulative `{ agent, up_to_seq }`
 * form and reject the frame outright.
 */
export const NODE_CAPABILITY_DELIVERY_ACK_BY_ID = 'delivery.ack.delivery_id' as const;
export const NODE_CAPABILITIES = [NODE_CAPABILITY_DELIVERY_ACCEPTED, NODE_CAPABILITY_DELIVERY_ACK_BY_ID, FLEET_REPLY_INTENT_CAPABILITY] as const;
export type NodeCapability = (typeof NODE_CAPABILITIES)[number];

export const NodeRegisterReplyDataSchema = z
  .object({
    provider: FleetProviderIdentitySchema,
    accepted_capabilities: z.array(FleetCapabilityAcceptanceSchema),
    registration_contract: z.literal(NODE_REGISTRATION_CONTRACT_V1).optional(),
    /** Engine-supported inbound frame types (see `NODE_CAPABILITIES`); unknown entries are ignored. */
    capabilities: z.array(z.string()).optional(),
  })
  .passthrough();
export type NodeRegisterReplyData = z.infer<typeof NodeRegisterReplyDataSchema>;

export const FleetReplyMessageSchema = z
  .object({
    ...FleetResponseEnvelopeFields,
    type: z.literal('reply'),
    ok: z.literal(true),
    data: FleetWireJsonValueSchema,
  })
  .strict();
export type FleetReplyMessage = z.infer<typeof FleetReplyMessageSchema>;

export const FleetErrorMessageSchema = z
  .object({
    ...FleetResponseEnvelopeFields,
    type: z.literal('error'),
    ok: z.literal(false),
    code: z.string(),
    message: z.string(),
  })
  .strict();
export type FleetErrorMessage = z.infer<typeof FleetErrorMessageSchema>;

export const FleetDeliverMessageSchema = z
  .object({
    ...FleetWireEnvelopeFields,
    type: z.literal('deliver'),
    delivery_id: z.string(),
    agent_id: z.string(),
    agent: z.string(),
    msg_id: z.string(),
    seq: z.number().int().nonnegative(),
    mode: FleetDeliveryModeSchema,
    payload: FleetWireJsonValueSchema,
  })
  .strict();
export type FleetDeliverMessage = z.infer<typeof FleetDeliverMessageSchema>;

export const FleetActionInvokeMessageSchema = z
  .object({
    ...FleetWireEnvelopeFields,
    type: z.literal('action.invoke'),
    invocation_id: z.string(),
    action: z.string(),
    agent_id: z.string().optional(),
    agent_name: z.string().optional(),
    caller_id: z.string().optional(),
    caller_name: z.string().optional(),
    input: FleetWireJsonValueSchema,
    task_execution: FleetTaskExecutionSchema.optional(),
  })
  .strict();
export type FleetActionInvokeMessage = z.infer<typeof FleetActionInvokeMessageSchema>;

export const FleetContextUpdateMessageSchema = z
  .object({
    ...FleetWireEnvelopeFields,
    type: z.literal('context.update'),
    topic: z.enum(['presence', 'channel', 'thread', 'agent']),
    event: z.string(),
    channel_id: z.string().nullable().optional(),
    agent_ids: z.array(z.string()).optional(),
    data: FleetWireJsonValueSchema,
  })
  .strict();
export type FleetContextUpdateMessage = z.infer<typeof FleetContextUpdateMessageSchema>;

/**
 * Which node frame carries an event type. This is a statement about the wire
 * frame, not about durability: both frames can be best-effort.
 */
export const NodeFrameKindSchema = z.enum(['deliver', 'context']);
export type NodeFrameKind = z.infer<typeof NodeFrameKindSchema>;

/**
 * Event types nodes receive on the `deliver` frame.
 *
 * `message.created` and `thread.reply` are durable: each is a delivery row with
 * a per-agent `seq`, is acked, and is replayed when the node reconnects.
 * Every other type listed here rides the same frame as a synthetic `seq: 0`
 * send with no delivery row — best-effort, dropped when the node is not ready:
 * the channel receipts `message.read` and `message.reacted`, and the
 * caller-addressed notifications the engine sends to one agent's mailbox
 * (`action.completed`, `action.failed`, `action.denied`, `agent.exited`,
 * `node.status.online`, `node.status.offline`). Every type not listed is a
 * best-effort `context.update` frame (or, for `http_push` nodes, a best-effort
 * POST) — see {@link nodeFrameKindFor}.
 */
export const NODE_DELIVER_FRAME_EVENT_TYPES = [
  'message.created',
  'thread.reply',
  'message.read',
  'message.reacted',
  'action.completed',
  'action.failed',
  'action.denied',
  'agent.exited',
  'node.status.online',
  'node.status.offline',
] as const;
export type NodeDeliverFrameEventType = (typeof NODE_DELIVER_FRAME_EVENT_TYPES)[number];

const NODE_DELIVER_FRAME_EVENT_TYPE_SET: ReadonlySet<string> = new Set(NODE_DELIVER_FRAME_EVENT_TYPES);

/** Whether `type` reaches nodes on the `deliver` frame rather than `context.update`. */
export function isNodeDeliverFrameEventType(type: string): type is NodeDeliverFrameEventType {
  return NODE_DELIVER_FRAME_EVENT_TYPE_SET.has(type);
}

/** The node frame that carries `type`; unknown types travel as `context`. */
export function nodeFrameKindFor(type: string): NodeFrameKind {
  return isNodeDeliverFrameEventType(type) ? 'deliver' : 'context';
}

export const FleetPingMessageSchema = z
  .object({
    ...FleetWireEnvelopeFields,
    type: z.literal('ping'),
  })
  .strict();
export type FleetPingMessage = z.infer<typeof FleetPingMessageSchema>;

export const FleetBrokerToRelaycastNonActionResultMessageSchema = z.discriminatedUnion('type', [
  FleetActionAcceptMessageSchema,
  FleetNodeRegisterMessageSchema,
  FleetNodeHeartbeatMessageSchema,
  FleetNodeDeregisterMessageSchema,
  FleetNodeSpawnMessageSchema,
  FleetAgentRegisterMessageSchema,
  FleetAgentRecoverMessageSchema,
  FleetAgentDeregisterMessageSchema,
  FleetInventorySyncMessageSchema,
]);
export type FleetBrokerToRelaycastNonActionResultMessage = z.infer<
  typeof FleetBrokerToRelaycastNonActionResultMessageSchema
>;

export const FleetBrokerToRelaycastMessageSchema = z.union([
  FleetBrokerToRelaycastNonActionResultMessageSchema,
  FleetActionResultMessageSchema,
  // Refined (one of `delivery_id` / `up_to_seq`), so they cannot join the discriminated union.
  FleetDeliveryAcceptedMessageSchema,
  FleetDeliveryAckMessageSchema,
]);
export type FleetBrokerToRelaycastMessage = z.infer<typeof FleetBrokerToRelaycastMessageSchema>;
export type FleetBrokerToRelaycastMessageType = FleetBrokerToRelaycastMessage['type'];

export const FleetRelaycastToBrokerMessageSchema = z.discriminatedUnion('type', [
  FleetDeliverMessageSchema,
  FleetActionInvokeMessageSchema,
  FleetContextUpdateMessageSchema,
  FleetPingMessageSchema,
  FleetReplyMessageSchema,
  FleetErrorMessageSchema,
]);
export type FleetRelaycastToBrokerMessage = z.infer<typeof FleetRelaycastToBrokerMessageSchema>;
export type FleetRelaycastToBrokerMessageType = FleetRelaycastToBrokerMessage['type'];

export function parseFleetBrokerToRelaycastMessage(
  value: unknown,
): FleetBrokerToRelaycastMessage {
  return FleetBrokerToRelaycastMessageSchema.parse(value);
}

export function parseFleetRelaycastToBrokerMessage(
  value: unknown,
): FleetRelaycastToBrokerMessage {
  return FleetRelaycastToBrokerMessageSchema.parse(value);
}
