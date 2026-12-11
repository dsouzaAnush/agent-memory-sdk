// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

import type { Entry, EntryType } from './api-types.ts';

/**
 * Normalized event every adapter emits. Mirrors the Python `Record`
 * (src/agentic_context/models.py) field-for-field, snake_case included, so the
 * shared conformance fixtures load into either language unchanged.
 */
export interface AceRecord {
  event_id: string;
  session_id: string;
  agent_id: string;
  event_type: EntryType;
  participant_id?: string | null;
  content?: string | null;
  category?: 'Message' | 'Trace';
  interaction_id?: string | null;
  variable?: Record<string, unknown> | null;
  /** Beacon `contentType`, e.g. "markdown" or "text". Message entries only. */
  content_type?: string | null;
  /** Beacon `attachments`: `[{contentType, contentUrl}]`. Message entries only. */
  attachments?: Array<{ contentType: string; contentUrl: string }> | null;
  /** Date, or an ISO 8601 string. A string without an offset is UTC (as in Python), never local time. */
  timestamp: Date | string;
  /** Adapter-internal extras. Never sent to Beacon. */
  metadata?: Record<string, unknown>;
}

const HAS_OFFSET = /(Z|[+-]\d{2}:?\d{2})$/i;

/** UTC, millisecond precision, `Z` suffix. The only form the Data Cloud transform accepts. */
export function toAceTimestamp(value: Date | string = new Date()): string {
  const date =
    typeof value === 'string' ? new Date(HAS_OFFSET.test(value) ? value : `${value}Z`) : value;
  if (Number.isNaN(date.getTime())) {
    throw new TypeError(`Invalid timestamp: ${String(value)}`);
  }
  return date.toISOString();
}

// Beacon reads InputValueText/OutputValueText; copy legacy names across when
// the new key is absent (new keys win).
const TRACE_KEY_ALIASES = [
  ['InputValue', 'InputValueText'],
  ['OutputValue', 'OutputValueText'],
] as const;

function normalizeTraceVariable(variable: Record<string, unknown>): Record<string, unknown> {
  const out = { ...variable };
  for (const [legacy, current] of TRACE_KEY_ALIASES) {
    if (!(current in out) && legacy in out) out[current] = out[legacy];
  }
  return out;
}

/** A wire entry: the generated `Entry` plus `contentType`, which the spec does not list yet. */
export type WireEntry = Entry & { contentType?: string };

/**
 * Port of `SessionManager._to_beacon_entries`. No client `id` is sent (Beacon
 * assigns it); `role` is "owner" for entries from the conversation owner
 * (`participantId === ownerId`) and "participant" otherwise.
 */
export function toEntries(records: readonly AceRecord[], ownerId: string): WireEntry[] {
  return records.map((r) => {
    const participantId = r.participant_id || r.agent_id;
    const entry: WireEntry = {
      participantId,
      type: r.event_type,
      role: participantId === ownerId ? 'owner' : 'participant',
      timestamp: toAceTimestamp(r.timestamp),
      category: r.category ?? 'Message',
    };
    if (r.interaction_id) entry.interactionId = r.interaction_id;
    if (r.content != null) entry.content = r.content;
    if (r.content_type != null) entry.contentType = r.content_type;
    if (r.attachments && r.attachments.length > 0) entry.attachments = r.attachments;
    if (r.variable && Object.keys(r.variable).length > 0) {
      entry.variable = normalizeTraceVariable(r.variable);
    }
    return entry;
  });
}

/** What an adapter's `snapshot()` can see: in-session state, persisted state, or both. */
export interface Capabilities {
  readonly working: boolean;
  readonly persistent: boolean;
}

/** Anything that can read a session back as Records (Python's `ContextSource` protocol). */
export interface ContextSource {
  readonly agentId: string;
  readonly capabilities: Capabilities;
  snapshot(sessionId: string): AceRecord[] | Promise<AceRecord[]>;
}
