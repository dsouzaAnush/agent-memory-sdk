// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

/**
 * Claude Managed Agents adapter (`@anthropic-ai/sdk` >= 0.137, `client.beta.sessions`).
 * TypeScript only: the Python SDK has no counterpart.
 *
 * Managed Agents run server-side, so the session's event log is the source of
 * truth. Add the memory tools to the agent once, answer them when the agent
 * calls them, and ingest the session whenever it goes idle:
 *
 *   const client = new Anthropic();
 *   const ace = new ClaudeManagedAgentsAdapter({ agentId, client });
 *   await client.beta.agents.create({ ..., tools: [...myTools, ...ace.toolDefinitions()] });
 *
 *   for await (const event of await client.beta.sessions.events.stream(sessionId)) {
 *     if (await ace.answerToolUse(sessionId, event, { auth })) continue; // the end user's auth
 *     if (event.type === 'session.status_idle' || event.type === 'session.status_terminated') {
 *       await ace.ingestSession(sessionId, { auth });
 *     }
 *   }
 *   await ace.close(); // on shutdown
 *
 * Or let the webhooks drive ingestion (`session.status_idled`,
 * `session.thread_idled`, `session.status_terminated`):
 *
 *   await ace.handleWebhook(rawBody, headers, { auth: (sessionId) => authForSession(sessionId) });
 *
 * The Managed Agents session id is the Agent Memory session id. `ingestSession` only
 * sends events newer than the last one it ingested, so one POST per idle.
 */
import type { EventListParams, EventSendParams } from '@anthropic-ai/sdk/resources/beta/sessions/events';
import type { PerCallAuth } from '../connections.ts';
import { toText, toolResultText } from '../mappers/responses-items.ts';
import type { AceRecord } from '../models.ts';
import { RuntimeAdapter, type AdapterOptions, type CallOptions, type ContextPackToolOptions } from '../runtime.ts';
import { CONTEXT_PACK_TOOL_NAME, toolSpecs, type ToolParametersSchema } from '../tool-specs.ts';

/** A session event as listed or streamed; plain objects work too. */
export type ManagedAgentsEvent = { type: string; id: string; processed_at?: string | null; [key: string]: any };

/** The slice of `Anthropic` this adapter uses (so tests and wrappers can pass a double). */
export interface ManagedAgentsClient {
  beta: {
    sessions: {
      events: {
        list(sessionID: string, params?: EventListParams): AsyncIterable<ManagedAgentsEvent>;
        send(sessionID: string, params: EventSendParams): PromiseLike<unknown>;
      };
    };
    webhooks: { unwrap(body: string, options: { headers: Record<string, string> }): unknown };
  };
}

export interface CustomToolDefinition {
  type: 'custom';
  name: string;
  description: string;
  input_schema: ToolParametersSchema;
}

/** Largest page `events.list` allows; iterating the pager fetches the rest. */
const PAGE_SIZE = 100;
const TOOL_USES = new Set(['agent.tool_use', 'agent.mcp_tool_use', 'agent.custom_tool_use']);
// Result event type → the field naming the tool-use event it answers.
const TOOL_RESULTS: Record<string, string> = {
  'agent.tool_result': 'tool_use_id',
  'agent.mcp_tool_result': 'mcp_tool_use_id',
  'user.custom_tool_result': 'custom_tool_use_id',
  'user.tool_result': 'tool_use_id',
};
// Webhooks after which the session has new events to ingest. A terminated
// session has no more, so its local state is dropped too.
const INGEST_WEBHOOKS = new Set(['session.status_idled', 'session.idled', 'session.thread_idled', 'session.status_terminated']);
const TERMINATED_WEBHOOK = 'session.status_terminated';
// Multiagent messages between the primary thread and a subagent's thread.
const THREAD_MESSAGES: Record<string, ['tool_call' | 'tool_result', string, string]> = {
  'agent.thread_message_sent': ['tool_call', 'to_agent_name', 'to_session_thread_id'],
  'agent.thread_message_received': ['tool_result', 'from_agent_name', 'from_session_thread_id'],
};

const messageText = (content: any[] | null | undefined) =>
  (content ?? [])
    .filter((b) => b?.type === 'text')
    .map((b) => b.text ?? '')
    .join('\n');

export interface RecordsFromEventsInput {
  sessionId: string;
  agentId: string;
  /** Participant ids as the lifecycle registered them (`ContextRuntime.participants`). */
  ownerParticipantId: string;
  agentParticipantId: string;
  /** Stamp for events still queued (no `processed_at`). Defaults to now. */
  now?: Date;
  /** Interaction for events before the batch's first `user.message`. Defaults to the session id. */
  interactionId?: string;
  /** Shared across batches so a result can be named after a call from an earlier batch; a name is dropped once its result is mapped. */
  toolNames?: Map<string, string>;
}

/**
 * Pure mapping of Managed Agents session events to records. Each `user.message`
 * (or `user.define_outcome`, whose description is the user's request) opens an
 * interaction whose id is that event's id. Ids are the `sevt_` event ids, so
 * a re-read yields the same records. Timestamps are `processed_at` and never
 * decrease, so list order stays chronological.
 *
 * Multiagent: messages the primary thread sends a subagent are tool calls named
 * after it, and its replies tool results. Events cross-posted from (or routed
 * to) a subagent's thread carry `session_thread_id` and are skipped: that work
 * reaches the conversation through the subagent's reply.
 */
export function recordsFromEvents(events: Iterable<ManagedAgentsEvent>, input: RecordsFromEventsInput): AceRecord[] {
  const { sessionId, agentId } = input;
  const now = input.now ?? new Date();
  const names = input.toolNames ?? new Map<string, string>();
  let turn = input.interactionId ?? sessionId;
  let last = 0;
  const records: AceRecord[] = [];

  for (const event of events) {
    last = Math.max(last, event.processed_at ? Date.parse(event.processed_at) : now.getTime());
    const base = { event_id: event.id, session_id: sessionId, agent_id: agentId, timestamp: new Date(last) };
    const agent = { ...base, participant_id: input.agentParticipantId };
    if (event.session_thread_id != null) continue; // a subagent thread's own tool use or answer, cross-posted
    if (event.type === 'user.message' || event.type === 'user.define_outcome') {
      turn = event.id;
      const content = event.type === 'user.define_outcome' ? (event.description ?? '') : messageText(event.content);
      if (content) {
        records.push({ ...base, event_type: 'user_message', interaction_id: turn, participant_id: input.ownerParticipantId, content });
      }
    } else if (event.type === 'agent.message') {
      const content = messageText(event.content);
      if (content) records.push({ ...agent, event_type: 'agent_response', interaction_id: turn, content });
    } else if (TOOL_USES.has(event.type)) {
      names.set(event.id, event.name ?? '');
      records.push({
        ...agent,
        event_type: 'tool_call',
        interaction_id: turn,
        category: 'Trace',
        variable: { Name: event.name ?? '', InputValueText: toText(event.input ?? {}) },
      });
    } else if (event.type in TOOL_RESULTS) {
      const callId = event[TOOL_RESULTS[event.type]!];
      const name = names.get(callId) ?? '';
      names.delete(callId);
      records.push({
        ...agent,
        event_type: 'tool_result',
        interaction_id: turn,
        category: 'Trace',
        variable: { Name: name, OutputValueText: toolResultText(event.content) },
      });
    } else if (Object.hasOwn(THREAD_MESSAGES, event.type)) {
      const [eventType, agentField, threadField] = THREAD_MESSAGES[event.type]!;
      const text = messageText(event.content);
      records.push({
        ...agent,
        event_type: eventType,
        interaction_id: turn,
        category: 'Trace',
        variable: {
          Name: event[agentField] ?? event[threadField] ?? '',
          ...(eventType === 'tool_call' ? { InputValueText: text } : { OutputValueText: text }),
        },
      });
    }
    // agent.thinking is a progress signal with no text; user.interrupt and
    // user.tool_confirmation steer the run; system.message, compaction,
    // status, span, thread lifecycle and workflow events carry no
    // conversation content.
  }
  return records;
}

export interface ClaudeManagedAgentsAdapterOptions extends AdapterOptions {
  /** `new Anthropic()` (or any double of the same shape). Created from the environment when omitted. */
  client?: ManagedAgentsClient;
}

interface SessionState {
  /** Newest `processed_at` ingested, and the ids at exactly that instant (the next read includes it). */
  mark?: { at: string; ids: Set<string> };
  toolNames: Map<string, string>;
  turn?: string;
}

/** Managed Agents have no hook to inject into, so both context modes behave the same: the agent drives reads through the recall tool. */
export class ClaudeManagedAgentsAdapter extends RuntimeAdapter {
  private client?: ManagedAgentsClient;
  private readonly sessions = new Map<string, SessionState>();

  constructor({ client, ...opts }: ClaudeManagedAgentsAdapterOptions) {
    super('ClaudeManagedAgentsAdapter', 'ClaudeManagedAgents', opts);
    this.client = client;
  }

  private async getClient(): Promise<ManagedAgentsClient> {
    if (!this.client) {
      try {
        const { default: Client } = await import('@anthropic-ai/sdk');
        this.client = new Client();
      } catch (error) {
        throw new Error('ClaudeManagedAgentsAdapter needs @anthropic-ai/sdk: npm install @anthropic-ai/sdk', { cause: error });
      }
    }
    return this.client;
  }

  /**
   * Custom tool definitions for `client.beta.agents.create({ tools })`:
   * `recall_customer_context` and `get_context_pack` (unless
   * `contextPackTool: false`), as on the official adapters. A Managed Agent's
   * system prompt is fixed at creation, so the pack catalog is not added per
   * turn; the pack tool reads the server's catalog when called.
   */
  toolDefinitions(opts: Partial<ContextPackToolOptions> & { contextPackTool?: boolean } = {}): CustomToolDefinition[] {
    return toolSpecs(opts.contextPackTool ?? true).map(({ name, description, parameters }) => ({
      type: 'custom',
      name,
      description,
      input_schema: parameters,
    }));
  }

  /**
   * Answer an `agent.custom_tool_use` event if it calls one of our tools: sends
   * the `user.custom_tool_result` and resolves true. Any other event resolves
   * false and sends nothing. The end user (`auth`) is bound here, never taken
   * from the model.
   */
  async answerToolUse(
    sessionId: string,
    event: ManagedAgentsEvent,
    { contextPacks, ...call }: CallOptions & { contextPacks?: ContextPackToolOptions },
  ): Promise<boolean> {
    if (event.type !== 'agent.custom_tool_use') return false;
    if (event.name === CONTEXT_PACK_TOOL_NAME) {
      // No per-turn hook loads the catalog here (the hosted prompt is fixed), so
      // load it before a pack call, on the runtime's usual first-call/TTL schedule.
      try {
        await this.runtime.refreshCatalog(await this.runtime.resolve(sessionId, call), { instruction: false });
      } catch {
        // No connection: callTool answers with a status.
      }
    }
    const payload = await this.runtime.callTool(event.name ?? '', event.input ?? {}, sessionId, call, contextPacks);
    if (!payload) return false;
    const client = await this.getClient();
    await client.beta.sessions.events.send(sessionId, {
      events: [{ type: 'user.custom_tool_result', custom_tool_use_id: event.id, content: [{ type: 'text', text: toText(payload) }], is_error: false }],
    });
    return true;
  }

  /** Pure mapping of one session's events (see `recordsFromEvents`); `ownerId` is the end user's participant id. */
  recordsFromEvents(
    events: Iterable<ManagedAgentsEvent>,
    opts: { sessionId: string; ownerId?: string; interactionId?: string; toolNames?: Map<string, string> },
  ): AceRecord[] {
    return recordsFromEvents(events, { ...opts, agentId: this.agentId, ownerParticipantId: opts.ownerId ?? '', agentParticipantId: this.agentId });
  }

  /** Every event of a session as records (backfill or replay); `ownerId` is the end user's participant id. */
  async snapshot(sessionId: string, ownerId?: string): Promise<AceRecord[]> {
    const client = await this.getClient();
    const events: ManagedAgentsEvent[] = [];
    for await (const event of client.beta.sessions.events.list(sessionId, { order: 'asc', limit: PAGE_SIZE })) events.push(event);
    return this.recordsFromEvents(events, { sessionId, ownerId });
  }

  /** Ingest the session's events newer than the last call's, for `call`'s end user. Resolves to the records sent (empty when nothing is new). */
  async ingestSession(sessionId: string, call: CallOptions): Promise<AceRecord[]> {
    const client = await this.getClient();
    const { owner: ownerId } = await this.runtime.resolve(sessionId, call);
    let state = this.sessions.get(sessionId);
    if (!state) this.sessions.set(sessionId, (state = { toolNames: new Map() }));
    const { mark } = state;
    const params: EventListParams = { order: 'asc', limit: PAGE_SIZE, ...(mark && { 'created_at[gte]': mark.at }) };
    const events: ManagedAgentsEvent[] = [];
    for await (const event of client.beta.sessions.events.list(sessionId, params)) {
      if (!mark?.ids.has(event.id)) events.push(event);
    }
    const records = this.recordsFromEvents(events, { sessionId, ownerId, interactionId: state.turn, toolNames: state.toolNames });
    await this.runtime.ingest(sessionId, records, call);
    if (records.length) state.turn = records.at(-1)!.interaction_id ?? sessionId;
    // Events still queued (no processed_at) are left for the next read.
    for (const { id, processed_at: at } of events) {
      if (!at) continue;
      if (!state.mark || Date.parse(at) > Date.parse(state.mark.at)) state.mark = { at, ids: new Set([id]) };
      else if (Date.parse(at) === Date.parse(state.mark.at)) state.mark.ids.add(id);
    }
    return records;
  }

  /**
   * Verify a webhook (`client.beta.webhooks.unwrap`, needs the client's webhook
   * key) and ingest the session it reports idle (the session or one of its
   * threads) or terminated, with the auth `auth` returns for that session (none:
   * nothing is ingested). Resolves to that session id. A terminated session's
   * local state is dropped once it is ingested.
   */
  async handleWebhook(
    body: string,
    headers: Record<string, string>,
    opts: { auth: (sessionId: string) => PerCallAuth | undefined | Promise<PerCallAuth | undefined> },
  ): Promise<string | undefined> {
    const client = await this.getClient();
    const event = (await client.beta.webhooks.unwrap(body, { headers })) as { data?: { type?: string; id?: string } };
    const data = event?.data;
    if (!data?.id || !INGEST_WEBHOOKS.has(data.type ?? '')) return undefined;
    const auth = await opts.auth(data.id);
    if (auth) await this.ingestSession(data.id, { auth });
    if (data.type === TERMINATED_WEBHOOK) await this.endSession(data.id);
    return data.id;
  }

  /** Forget the session's ingestion cursor too, then drain and drop its state. */
  override endSession(sessionId: string): Promise<void> {
    this.sessions.delete(sessionId);
    return super.endSession(sessionId);
  }
}
