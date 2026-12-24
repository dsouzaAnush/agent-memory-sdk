// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

import type { Caller, ContextClient } from './client.ts';
import type { Channel, OwnerType, Participant } from './api-types.ts';
import { checkLineageRecord, toAceTimestamp, toEntries, type AceRecord } from './models.ts';
import { IngestionError, MAX_RETRIES, backoffMs, isRetryable } from './retry.ts';

/** Optional observability hooks. Best-effort: exceptions they throw are swallowed. */
export interface IngestionCallbacks {
  onSuccess?(records: AceRecord[], statusCode: number): void;
  onRetry?(records: AceRecord[], error: unknown, attempt: number, delayMs: number): void;
  onError?(records: AceRecord[], error: unknown, attempts: number): void;
}

export interface SessionManagerOptions {
  client: ContextClient;
  agentId: string;
  ownerId: string;
  ownerType?: OwnerType;
  /** Optional; otherwise taken from the first ingested record. Used as both conversationId and sessionId. */
  sessionId?: string;
  callbacks?: IngestionCallbacks;
  /** Conversation name (Python `create_session(title=)`); default `Conversation <first 12 chars of the id>`. */
  name?: string;
  /** Conversation channel; default `{type: 'web', id: 'agent-sdk'}`. Replaces the default entirely. */
  channel?: Channel;
  /** Conversation `variable` block; default: the SDK block below. Replaces the default entirely. */
  variable?: Record<string, string>;
  /** Agent participant `variable` (AiAgentParticipant); default `AiAgentType: "Custom"`. Replaces the default entirely. */
  agentParticipantVariable?: Record<string, unknown>;
}

/** Port of the Python `_build_agent_participant`: the agent participant `add_participants` registers. */
function buildAgentParticipant(agentId: string, startTime: string, variable?: Record<string, unknown>) {
  return {
    id: agentId,
    type: 'agent',
    role: 'participant' as const,
    startTime,
    endTime: null,
    orgId: 'default',
    variable: variable ?? {
      AiAgentType: 'Custom',
      AiAgentApiName: agentId,
      AiAgentVersionApiName: 'v1',
      AiAgentTemplateApiName: 'default',
    },
  };
}

const MAX_PENDING = 1000;
const CLOSE_BUDGET_MS = 30_000;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * TypeScript counterpart of the Python `AsyncSessionManager`.
 *
 * `ingest()` is non-blocking: it schedules delivery and returns. Lifecycle
 * (conversation -> session -> agent participant) is created lazily on the
 * first non-empty batch, with 409 treated as success. `close()` drains
 * in-flight deliveries (30 s budget) and is local cleanup only.
 */
export class SessionManager {
  readonly agentId: string;
  readonly ownerType: OwnerType;
  private readonly client: ContextClient;
  private readonly callbacks?: IngestionCallbacks;
  private readonly name?: string;
  private readonly channel?: Channel;
  private readonly variable?: Record<string, string>;
  private readonly agentParticipantVariable?: Record<string, unknown>;
  private _ownerId: string;
  private _sessionId?: string;
  private lifecycle?: Promise<void>;
  private readonly pending = new Set<Promise<void>>();
  private closed = false;

  constructor(opts: SessionManagerOptions) {
    this.client = opts.client;
    this.agentId = opts.agentId;
    this._ownerId = opts.ownerId;
    this.ownerType = opts.ownerType ?? 'individual';
    this._sessionId = opts.sessionId;
    this.callbacks = opts.callbacks;
    this.name = opts.name;
    this.channel = opts.channel;
    this.variable = opts.variable;
    this.agentParticipantVariable = opts.agentParticipantVariable;
  }

  get sessionId(): string | undefined {
    return this._sessionId;
  }

  get ownerId(): string {
    return this._ownerId;
  }

  /** Whether the conversation lifecycle has been (or is being) created in Beacon. */
  get started(): boolean {
    return this.lifecycle !== undefined;
  }

  /** Re-scope to another owner. Only before the lifecycle starts: afterwards writes would split owners. */
  setOwner(ownerId: string): void {
    if (this.started) throw new Error('Cannot change the owner after the conversation was created');
    this._ownerId = ownerId;
  }

  /** Schedule delivery of `records` and return immediately. */
  ingest(records: AceRecord[]): void {
    if (this.closed) throw new Error('Session already closed');
    if (records.length === 0) return;
    const sessionId = this._sessionId ?? records[0]!.session_id;
    for (const record of records) {
      if (!record.lineage) continue;
      checkLineageRecord(record);
      if (record.agent_id !== this.agentId || record.session_id !== sessionId) {
        throw new Error('lineage record does not match the bound agent and session');
      }
    }
    this._sessionId = sessionId;

    if (this.pending.size >= MAX_PENDING) {
      const error = new Error(`Dropped ${records.length} records: ${MAX_PENDING} deliveries already in flight`);
      // eslint-disable-next-line no-console -- SessionManager has no logger; callbacks.onError below gets the records
      console.error(`[agentic-context] ${error.message}`);
      this.safe('onError', records, error, 0);
      return;
    }
    const task = this.deliver(records).finally(() => this.pending.delete(task));
    this.pending.add(task);
  }

  /** Eagerly create the conversation, session and agent participant (409 = already exists = success). */
  async start(): Promise<void> {
    if (!this._sessionId) throw new Error('start() needs a sessionId');
    this.lifecycle ??= this.ensureLifecycle();
    await this.lifecycle.catch((e) => {
      this.lifecycle = undefined; // let the next attempt recreate it
      throw e;
    });
  }

  /** Register more participants on the conversation (created first if needed). */
  async addParticipants(participants: Participant[]): Promise<void> {
    await this.start();
    await this.client.addParticipants(this.caller, this._sessionId!, this._sessionId!, participants);
  }

  /** Wait for every scheduled delivery to settle. */
  async flush(): Promise<void> {
    while (this.pending.size > 0) await Promise.allSettled([...this.pending]);
  }

  /** Drain pending deliveries (30 s budget). Idempotent. No Beacon call. */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await Promise.race([this.flush(), sleep(CLOSE_BUDGET_MS)]);
  }

  // ── internals ────────────────────────────────────────────────────────────

  private get caller(): Caller {
    return { ownerId: this.ownerId, agentId: this.agentId };
  }

  private async deliver(records: AceRecord[]): Promise<void> {
    for (let attempt = 0; ; attempt++) {
      try {
        await this.start();
        const sessionId = this._sessionId!;
        const { status } = await this.client.addEntries(this.caller, sessionId, {
          sessionId,
          conversationOwnerId: this.ownerId,
          entries: toEntries(records, this.ownerId),
        });
        this.safe('onSuccess', records, status);
        return;
      } catch (error) {
        if (!isRetryable(error) || attempt >= MAX_RETRIES) {
          this.safe('onError', records, error, attempt + 1);
          return;
        }
        const delay = backoffMs(attempt);
        this.safe('onRetry', records, error, attempt, delay);
        await sleep(delay);
      }
    }
  }

  private async ensureLifecycle(): Promise<void> {
    const sessionId = this._sessionId!;
    const name = this.name || `Conversation ${sessionId.slice(0, 12)}`;
    await ignore409(
      this.client.createConversation(this.caller, {
        conversationId: sessionId,
        conversationOwnerId: this.ownerId,
        ownerType: this.ownerType,
        name,
        channel: this.channel ?? { type: 'web', id: 'agent-sdk' },
        variable: this.variable ?? {
          Name: name,
          ConversationState: 'ACTIVE',
          ExternalRecordId: `ext-${sessionId}`,
          MessageDeliveryShortCodeText: 'sdk-default',
          ConversationExpirationDateTime: '2099-01-01T00:00:00Z',
        },
      }),
    );
    // Participants are the plain owner / agent ids (no suffix), as in Python.
    const owner = {
      id: this.ownerId,
      type: this.ownerType,
      role: 'owner' as const,
      startTime: toAceTimestamp(),
      endTime: null,
      orgId: 'default',
      variable: {},
    };
    await ignore409(
      this.client.createSession(this.caller, sessionId, {
        sessionId,
        conversationOwnerId: this.ownerId,
        ownerType: this.ownerType,
        participants: [owner],
      }),
    );
    // Agent joins in a separate call so get_context scopes by participant.
    const agent = buildAgentParticipant(this.agentId, toAceTimestamp(), this.agentParticipantVariable);
    await ignore409(this.client.addParticipants(this.caller, sessionId, sessionId, [agent]));
  }

  private safe<K extends keyof IngestionCallbacks>(method: K, ...args: Parameters<NonNullable<IngestionCallbacks[K]>>): void {
    try {
      (this.callbacks?.[method] as ((...a: unknown[]) => void) | undefined)?.(...args);
    } catch {
      // A bad hook must never break delivery.
    }
  }
}

async function ignore409(call: Promise<unknown>): Promise<void> {
  try {
    await call;
  } catch (error) {
    if (!(error instanceof IngestionError && error.statusCode === 409)) throw error;
  }
}
