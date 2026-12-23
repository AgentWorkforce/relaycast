import type { FleetWireJsonValue } from '@relaycast/types';

/** A stored boolean is explicit; null/omission is unknown, never inferred. */
export function replyIntentField(value: boolean | null | undefined, negotiated: boolean): { reply_required?: boolean } {
  return negotiated && typeof value === 'boolean' ? { reply_required: value } : {};
}

/** Only the socket owner may project an additive field onto its negotiated frame. */
export function withReplyIntentPayload(payload: FleetWireJsonValue, value: boolean | null | undefined,
  negotiated: boolean): FleetWireJsonValue {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return payload;
  const data = payload.data;
  if (!data || typeof data !== 'object' || Array.isArray(data)) return payload;
  const { reply_required: _untrusted, ...baseline } = data;
  return { ...payload, data: { ...baseline, ...replyIntentField(value, negotiated) } };
}
