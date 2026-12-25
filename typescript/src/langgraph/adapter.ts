// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

/**
 * LangChain.js / LangGraph.js adapter (`@langchain/core` >= 1.3, `@langchain/langgraph`
 * >= 1.5). The TypeScript counterpart of the Python adapter in adapters/langgraph/.
 *
 * Adapted: the Python adapter owns the graph and drives it (`run`, `stream`).
 * LangGraph.js runs the graph itself, so here one callback handler per turn
 * records it, for LangGraph graphs and plain LangChain chains alike. Record
 * ids come from the messages, not Python's stream events.
 *
 * Holds no credentials: each turn's handler carries the end user's `auth`,
 * and the memory tools read it from their run's callbacks, so one compiled
 * graph serves every user.
 *
 *   const adapter = new LangGraphAdapter({ agentId: 'support-bot' });
 *   // Once, at graph build:
 *   const tools = [...myTools, ...adapter.defaultTools()];
 *   // In the model node: the base prompt plus the conversation's context ("auto" mode).
 *   const system = await adapter.instructions(BASE_PROMPT, threadId, undefined, { auth });
 *   // Every turn: thread_id is the Beacon conversation id.
 *   await graph.invoke(input, { callbacks: [adapter.handler({ auth })], configurable: { thread_id: threadId } });
 *
 *   await adapter.release(auth); // when that user is done
 *   await adapter.close();       // on shutdown
 *
 * A turn is one top-level run: the user message the first model call answers,
 * every model output (reasoning, text, tool calls) and every tool result,
 * ingested once when that run ends. One POST per turn.
 */
import { BaseCallbackHandler } from '@langchain/core/callbacks/base';
import { AIMessage, ToolMessage, coerceMessageLikeToMessage, type BaseMessage, type BaseMessageLike } from '@langchain/core/messages';
import type { LLMResult } from '@langchain/core/outputs';
import { tool, type DynamicStructuredTool, type ToolRunnableConfig } from '@langchain/core/tools';
import type { PerCallAuth } from '../connections.ts';
import type { AceRecord, Capabilities } from '../models.ts';
import { pyJsonDumps } from '../py-json.ts';
import { RuntimeAdapter, defaultContextFormatter, newTurnId, type AdapterOptions, type CallOptions, type ContextFormatter } from '../runtime.ts';
import { NoFetchPolicy, SessionFirstPolicy, type ContextPolicy } from './retrieval-normalize.ts';
import {
  CONTEXT_PACK_TIMEOUT_MS,
  CONTEXT_PACK_TOOL_DESCRIPTION,
  CONTEXT_PACK_TOOL_NAME,
  CONTEXT_PACK_TOOL_PARAMETERS,
  RECALL_TOOL_DESCRIPTION,
  RECALL_TOOL_NAME,
  RECALL_TOOL_PARAMETERS,
} from '../tool-specs.ts';

const NAME = 'LangGraphAdapter';
interface MessagesContext {
  sessionId: string;
  agentId: string;
  ownerParticipantId: string;
  agentParticipantId: string;
  interactionId?: string;
  /** Messages may carry no timestamps; record i is stamped `timestamp + i ms` so time order matches message order. */
  timestamp: Date;
  /** Fallback id prefix for messages without an id (`{idPrefix}-{index}`). */
  idPrefix: string;
}

/** Tool payloads as text: strings verbatim, everything else as Python `json.dumps` text. */
function toText(value: unknown): string {
  return typeof value === 'string' ? value : pyJsonDumps(value ?? null);
}

/** A tool result's content as text: text blocks joined, anything richer as JSON. */
function toolResultText(content: unknown): string {
  if (typeof content === 'string') return content;
  const blocks = Array.isArray(content) ? content : [];
  return blocks.every((b) => b?.type === 'text') ? blocks.map((b) => b.text ?? '').join('\n') : toText(content);
}

/** Where the conversation id is read from when not passed explicitly. */
const THREAD_KEY = 'thread_id';
/** Tags that keep a model's output out of LangGraph's message stream; internal calls (routers, graders) are not conversation. */
const NOSTREAM_TAGS = new Set(['nostream', 'langsmith:nostream']);

/**
 * Pure mapping from LangChain messages to records. Usable on its own for
 * snapshot ingestion.
 *
 * - Human → `user_message`; AI → `agent_response`, or `agent_reasoning` when the
 *   text accompanies tool calls (narration before acting, as in the Python
 *   adapter); reasoning blocks → `agent_reasoning`; tool calls → `tool_call`;
 *   Tool → `tool_result` paired by `tool_call_id`. System messages are skipped.
 * - Ids are `message.id`, else `{idPrefix}-{index}`; tool records use the call id.
 * - Record i is stamped `timestamp + i ms`.
 * - Without `interactionId`, each user message opens a turn whose
 *   interactionId is that message's id (the first turn is `sessionId`).
 */
export function recordsFromMessages(messages: Iterable<BaseMessage>, ctx: MessagesContext): AceRecord[] {
  const records: AceRecord[] = [];
  const toolNames = new Map<string, string>();
  const agent = { participant_id: ctx.agentParticipantId };
  let turn = ctx.interactionId ?? ctx.sessionId;

  const add = (event_id: string, event_type: AceRecord['event_type'], fields: Partial<AceRecord>) => {
    if (event_type === 'user_message' && !ctx.interactionId) turn = event_id;
    records.push({
      event_id,
      event_type,
      session_id: ctx.sessionId,
      agent_id: ctx.agentId,
      interaction_id: turn,
      timestamp: new Date(ctx.timestamp.getTime() + records.length),
      ...fields,
    });
  };

  let index = -1;
  for (const message of messages) {
    index++;
    const id = message.id ?? `${ctx.idPrefix}-${index}`;
    const kind = message.type;

    if (kind === 'human') {
      if (message.text) add(id, 'user_message', { participant_id: ctx.ownerParticipantId, content: message.text });
    } else if (kind === 'ai') {
      const ai = message as AIMessage;
      const calls = ai.tool_calls ?? [];
      const reasoning = reasoningText(ai);
      if (reasoning) add(`${id}-reasoning`, 'agent_reasoning', { ...agent, category: 'Trace', variable: { OutputValueText: reasoning } });
      if (ai.text) {
        if (calls.length) add(id, 'agent_reasoning', { ...agent, category: 'Trace', variable: { OutputValueText: ai.text } });
        else add(id, 'agent_response', { ...agent, content: ai.text });
      }
      calls.forEach((call, j) => {
        const callId = call.id ?? `${id}-call-${j}`;
        toolNames.set(callId, call.name);
        add(callId, 'tool_call', { ...agent, category: 'Trace', variable: { Name: call.name, InputValueText: toText(call.args) } });
      });
    } else if (kind === 'tool') {
      const result = message as ToolMessage;
      const callId = result.tool_call_id || id;
      add(`${callId}-result`, 'tool_result', {
        ...agent,
        category: 'Trace',
        variable: { Name: result.name ?? toolNames.get(callId) ?? '', OutputValueText: toolResultText(result.content) },
      });
    }
    // System, developer and remove messages carry no conversation content.
  }
  return records;
}

/** Reasoning from standard content blocks (any provider), else the `reasoning_content` some providers return. */
function reasoningText(message: AIMessage): string {
  const blocks = message.contentBlocks.flatMap((b) => (b.type === 'reasoning' && typeof b.reasoning === 'string' && b.reasoning ? [b.reasoning] : []));
  if (blocks.length) return blocks.join('\n');
  const extra = message.additional_kwargs?.reasoning_content;
  return typeof extra === 'string' ? extra : '';
}

/** The user message(s) that start a turn: the trailing human messages. */
function trailingHuman(messages: readonly BaseMessage[]): BaseMessage[] {
  const trailing: BaseMessage[] = [];
  for (const message of [...messages].reverse()) {
    if (message.type !== 'human') break;
    trailing.unshift(message);
  }
  return trailing;
}

/** User messages from a root run's inputs: a string, `{ messages }` (LangGraph) or `{ input }` (chains). */
function inputMessages(inputs: unknown): BaseMessage[] {
  try {
    if (typeof inputs === 'string') return [coerceMessageLikeToMessage(['human', inputs])];
    const record = (inputs ?? {}) as Record<string, unknown>;
    if (Array.isArray(record.messages)) return trailingHuman(record.messages.map((m) => coerceMessageLikeToMessage(m as BaseMessageLike)));
    if (typeof record.input === 'string') return [coerceMessageLikeToMessage(['human', record.input])];
  } catch {
    // Unrecognised input shapes carry no user message.
  }
  return [];
}

function parseArgs(input: string): Record<string, unknown> {
  try {
    const value = JSON.parse(input);
    if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  } catch {
    // Plain-string tool input.
  }
  return { input };
}

const nostream = (tags?: string[]) => tags?.some((t) => NOSTREAM_TAGS.has(t)) ?? false;
const metaString = (metadata: Record<string, unknown> | undefined, key: string) =>
  typeof metadata?.[key] === 'string' && metadata[key] ? metadata[key] : undefined;

export interface HandlerOptions {
  /** The end user's auth: the turn is posted on its connection, and the memory tools read with it. Required. */
  auth?: PerCallAuth;
  /** Conversation id. Defaults to the run's `thread_id` (LangGraph `configurable.thread_id`, or `metadata.thread_id`). */
  sessionId?: string;
  /** Ignored for a ContextAuth / ApiKeyAuth; must match a UserContextAuth's user. */
  ownerId?: string;
}

interface Turn {
  id: string;
  startedAt: Date;
  runs: Set<string>;
  metadata?: Record<string, unknown>;
  inputs?: unknown;
  /** Set by the first model call: the trailing human messages it was given. */
  user?: BaseMessage[];
  messages: BaseMessage[];
  callIds: Set<string>;
  /** Tool run id → the call id its result pairs with. */
  toolRuns: Map<string, { callId: string; name: string }>;
}

/**
 * Records one turn per top-level run and ingests it when that run ends. Safe to
 * share across concurrent runs and conversations: state is keyed by root run.
 * Never throws into the app; problems are logged and the run is unaffected.
 */
export class LangChainCallbackHandler extends BaseCallbackHandler {
  name = 'agentic_context';
  private readonly turns = new Map<string, Turn>();
  private readonly rootOf = new Map<string, string>();

  /** @internal */
  readonly call: CallOptions;

  constructor(
    readonly adapter: LangGraphAdapter,
    private readonly opts: HandlerOptions = {},
  ) {
    // Awaited so the turn is queued before `invoke()` resolves; delivery itself stays non-blocking.
    super({ _awaitHandler: true, ignoreRetriever: true, ignoreCustomEvent: true });
    this.call = { auth: adapter.runtime.bindAuth(opts.auth, opts.sessionId, opts.ownerId), ownerId: opts.ownerId };
  }

  /** The conversation id the handler is bound to, if any. */
  get sessionId(): string | undefined {
    return this.opts.sessionId;
  }

  // The declared signature puts `runType` fourth and `parentRunId` eighth, but the
  // callback manager passes (chain, inputs, runId, parentRunId, tags, metadata, runType, runName).
  override handleChainStart(_chain: unknown, inputs: unknown, runId: string, parentRunId?: string, _tags?: string[], metadata?: Record<string, unknown>): void {
    this.guard(() => {
      const turn = this.start(runId, parentRunId, metadata);
      if (turn.id === runId) turn.inputs = inputs;
    });
  }

  override handleChainEnd(_outputs: unknown, runId: string): void {
    this.guard(() => this.end(runId));
  }

  override handleChainError(_err: unknown, runId: string): void {
    // A failed run still ingests what happened before the failure.
    this.guard(() => this.end(runId));
  }

  override handleChatModelStart(
    _llm: unknown,
    messages: BaseMessage[][],
    runId: string,
    parentRunId?: string,
    _extra?: Record<string, unknown>,
    _tags?: string[],
    metadata?: Record<string, unknown>,
  ): void {
    this.guard(() => {
      const turn = this.start(runId, parentRunId, metadata);
      turn.user ??= trailingHuman(messages[0] ?? []);
    });
  }

  override handleLLMStart(
    _llm: unknown,
    _prompts: string[],
    runId: string,
    parentRunId?: string,
    _extra?: Record<string, unknown>,
    _tags?: string[],
    metadata?: Record<string, unknown>,
  ): void {
    this.guard(() => this.start(runId, parentRunId, metadata));
  }

  override handleLLMEnd(output: LLMResult, runId: string, _parentRunId?: string, tags?: string[]): void {
    this.guard(() => {
      const turn = this.turnOf(runId);
      const generation = output.generations[0]?.[0] as { text?: string; message?: BaseMessage } | undefined;
      if (turn && generation && !nostream(tags)) {
        const message = generation.message ?? new AIMessage({ content: generation.text ?? '' });
        turn.messages.push(message);
        for (const call of (message as AIMessage).tool_calls ?? []) if (call.id) turn.callIds.add(call.id);
      }
      this.end(runId);
    });
  }

  override handleLLMError(_err: unknown, runId: string): void {
    this.guard(() => this.end(runId));
  }

  override handleToolStart(
    _tool: unknown,
    input: string,
    runId: string,
    parentRunId?: string,
    _tags?: string[],
    metadata?: Record<string, unknown>,
    runName?: string,
    toolCallId?: string,
  ): void {
    this.guard(() => {
      const turn = this.start(runId, parentRunId, metadata);
      const name = runName ?? '';
      const callId = toolCallId ?? `tool-${runId}`;
      turn.toolRuns.set(runId, { callId, name });
      // A tool run no model asked for (e.g. invoked directly in a node) records its own call.
      if (!turn.callIds.has(callId)) {
        turn.callIds.add(callId);
        turn.messages.push(new AIMessage({ content: '', tool_calls: [{ id: callId, name, args: parseArgs(input), type: 'tool_call' }] }));
      }
    });
  }

  override handleToolEnd(output: unknown, runId: string): void {
    this.guard(() => {
      const turn = this.turnOf(runId);
      const run = turn?.toolRuns.get(runId);
      if (turn && run) {
        turn.messages.push(ToolMessage.isInstance(output) ? output : new ToolMessage({ content: toText(output), tool_call_id: run.callId, name: run.name }));
      }
      this.end(runId);
    });
  }

  override handleToolError(err: unknown, runId: string): void {
    this.guard(() => {
      const turn = this.turnOf(runId);
      const run = turn?.toolRuns.get(runId);
      if (turn && run) {
        const text = err instanceof Error ? err.message : String(err);
        turn.messages.push(new ToolMessage({ content: `Error: ${text}`, tool_call_id: run.callId, name: run.name, status: 'error' }));
      }
      this.end(runId);
    });
  }

  // ── Turn bookkeeping ──

  /** Register a run; a run whose parent this handler never saw is a turn's root. */
  private start(runId: string, parentRunId: string | undefined, metadata?: Record<string, unknown>): Turn {
    const rootId = (parentRunId && this.rootOf.get(parentRunId)) || runId;
    this.rootOf.set(runId, rootId);
    let turn = this.turns.get(rootId);
    if (!turn) {
      turn = { id: rootId, startedAt: new Date(), runs: new Set(), messages: [], callIds: new Set(), toolRuns: new Map() };
      this.turns.set(rootId, turn);
    }
    turn.runs.add(runId);
    turn.metadata ??= metadata;
    return turn;
  }

  private turnOf(runId: string): Turn | undefined {
    const rootId = this.rootOf.get(runId);
    return rootId ? this.turns.get(rootId) : undefined;
  }

  /** At the root run's end: forget the turn and ingest it. */
  private end(runId: string): void {
    const turn = this.turns.get(runId);
    if (!turn) return;
    this.turns.delete(runId);
    for (const id of turn.runs) this.rootOf.delete(id);

    const sessionId = this.opts.sessionId ?? metaString(turn.metadata, THREAD_KEY);
    if (!sessionId) {
      this.adapter.runtime.log.warn(`[LangChain] turn not ingested: no conversation id (pass handler({ sessionId }) or configurable.thread_id)`);
      return;
    }
    const messages = [...(turn.user ?? inputMessages(turn.inputs)), ...turn.messages];
    const runtime = this.adapter.runtime;
    void runtime.track(
      runtime.ingestTurn(
        sessionId,
        (owner) => this.adapter.recordsFromMessages(messages, { sessionId, ownerId: owner, turnId: newTurnId(), timestamp: turn.startedAt }),
        this.call,
      ),
    );
  }

  private guard(fn: () => void): void {
    try {
      fn();
    } catch (error) {
      this.adapter.runtime.log.warn(`[LangChain] callback failed; the run is unaffected: ${String(error)}`);
    }
  }
}

export interface MessagesTurnOptions {
  /** Conversation id (the LangGraph `thread_id`). */
  sessionId: string;
  /** Stamped on user messages; `ingestMessages` uses the auth's owner. */
  ownerId?: string;
  /** One interactionId for every record, and the fallback id prefix. Omit for a whole history (one turn per user message). */
  turnId?: string;
  /** Start of the record timestamps. Defaults to now. */
  timestamp?: Date;
}

export interface ContextPackToolBuildOptions {
  /** Fixed pack params merged into every call; the model's values override. */
  paramDefaults?: Record<string, unknown>;
  timeoutMs?: number;
}

type AceTool = DynamicStructuredTool;

/** The run's conversation id and call: the turn's handler (`handler({ auth })`), found on the tool's callbacks. */
function runCall(adapter: LangGraphAdapter, config: ToolRunnableConfig | undefined): { sessionId?: string; call: CallOptions } {
  const callbacks = config?.callbacks as { handlers?: unknown[] } | unknown[] | undefined;
  const handlers = Array.isArray(callbacks) ? callbacks : (callbacks?.handlers ?? []);
  const handler = handlers.find((h): h is LangChainCallbackHandler => h instanceof LangChainCallbackHandler && h.adapter === adapter);
  const configurable = (config?.configurable ?? {}) as Record<string, unknown>;
  const sessionId = handler?.sessionId ?? metaString(configurable, THREAD_KEY) ?? metaString(config?.metadata, THREAD_KEY);
  return { sessionId, call: handler?.call ?? {} };
}

export class LangGraphAdapter extends RuntimeAdapter {
  static readonly capabilities: Capabilities = { working: true, persistent: false };
  readonly capabilities = LangGraphAdapter.capabilities;

  constructor(opts: AdapterOptions) {
    super(NAME, 'LangGraph', opts);
  }

  /** The fetch policy the current `contextMode` implies: `auto` → SessionFirstPolicy, `manual` → NoFetchPolicy. */
  get contextPolicy(): ContextPolicy {
    return this.contextMode === 'manual' ? new NoFetchPolicy() : new SessionFirstPolicy();
  }

  /** This agent's authorized context packs, on `auth`'s connection; `undefined` when the read fails (best-effort). */
  getContextPackList({ auth }: { auth?: PerCallAuth } = {}): Promise<{ contextPacks: Record<string, unknown>[] } | undefined> {
    return this.runtime.getContextPackList({ auth });
  }

  /**
   * A callback handler that ingests each top-level run as one turn, on
   * `auth`'s connection. Pass it in the run's `callbacks`; the memory tools
   * read with its auth.
   */
  handler(opts: HandlerOptions = {}): LangChainCallbackHandler {
    return new LangChainCallbackHandler(this, opts);
  }

  /**
   * `base` plus the conversation's context ("auto" mode), the context-pack
   * instruction and the `[Available context packs]` catalog. Graphs rebuild the
   * prompt every call and persist none of it, so call it every turn: the one
   * context read is cached, and the catalog refreshes as the official adapters'.
   */
  async instructions(
    base: string | undefined,
    sessionId: string,
    ownerId?: string,
    { auth, formatter = defaultContextFormatter }: { auth?: PerCallAuth; formatter?: ContextFormatter } = {},
  ): Promise<string> {
    const text = base ?? '';
    const resolved = await this.runtime.resolve(sessionId, { auth, ownerId }, false);
    // The pack instruction and catalog ride along every turn, in either context mode;
    // the context read and the catalog fetch run together.
    const [seeded, packs] = await Promise.all([this.runtime.seededContext(resolved, formatter), this.runtime.contextPackBlock(resolved)]);
    return [text, seeded, packs].filter(Boolean).join('\n\n');
  }

  /**
   * `recall_customer_context`. It reads the run's conversation (`thread_id`)
   * with the turn's auth (`handler({ auth })`), so one tool serves a compiled
   * graph across users and threads; the model never supplies an owner. An
   * empty context when the run has neither.
   */
  makeContextRetrievalTool(): AceTool {
    return tool(
      async (args: Record<string, unknown>, config?: ToolRunnableConfig) => {
        const { sessionId, call } = runCall(this, config);
        return toText(await this.runtime.recall(sessionId, call, String(args.topic ?? ''), { onMiss: 'empty' }));
      },
      { name: RECALL_TOOL_NAME, description: RECALL_TOOL_DESCRIPTION, schema: RECALL_TOOL_PARAMETERS },
    ) as AceTool;
  }

  /**
   * `get_context_pack`, for the packs in `validPackIds` (the catalog until the
   * server's pack list replaces it). Never throws: every outcome is a status.
   */
  makeGetContextPackTool(validPackIds: string[], opts: ContextPackToolBuildOptions = {}): AceTool {
    this.runtime.pinPacks(validPackIds, NAME);
    return tool(
      async (args: Record<string, unknown>, config?: ToolRunnableConfig) => {
        const { sessionId, call } = runCall(this, config);
        return toText(
          await this.runtime.getContextPack(sessionId, call, String(args.context_pack_id ?? ''), {
            params: args.params,
            version: args.context_pack_version,
            paramDefaults: opts.paramDefaults,
            timeoutMs: opts.timeoutMs ?? CONTEXT_PACK_TIMEOUT_MS,
          }),
        );
      },
      { name: CONTEXT_PACK_TOOL_NAME, description: CONTEXT_PACK_TOOL_DESCRIPTION, schema: CONTEXT_PACK_TOOL_PARAMETERS },
    ) as AceTool;
  }

  /**
   * The recall tool and the pack tool, as on the official adapters. The pack
   * tool reads the server's catalog; `validPackIds` stand in until it loads.
   */
  defaultTools(validPackIds?: string[]): AceTool[] {
    return [this.makeContextRetrievalTool(), this.makeGetContextPackTool(validPackIds ?? [])];
  }

  /** Pure mapping of LangChain messages to records (Python's `snapshot`, from messages you hold). */
  recordsFromMessages(messages: Iterable<BaseMessage>, { sessionId, ownerId, turnId, timestamp }: MessagesTurnOptions): AceRecord[] {
    return recordsFromMessages(messages, {
      sessionId,
      agentId: this.agentId,
      ownerParticipantId: ownerId ?? '',
      agentParticipantId: this.agentId,
      interactionId: turnId,
      timestamp: timestamp ?? new Date(),
      idPrefix: turnId ?? sessionId,
    });
  }

  /**
   * Ingest messages directly, e.g. a graph's `state.messages`. Ids are
   * stable, so re-sending a history sends only new messages. Returns the
   * records sent.
   */
  async ingestMessages(messages: Iterable<BaseMessage>, turn: MessagesTurnOptions & { auth?: PerCallAuth }): Promise<AceRecord[]> {
    const resolved = await this.runtime.resolve(turn.sessionId, { auth: turn.auth, ownerId: turn.ownerId });
    const records = this.recordsFromMessages(messages, { ...turn, ownerId: resolved.owner });
    return this.runtime.deliver(turn.sessionId, records, resolved);
  }

  /** Send records you built yourself; each goes to its own `session_id`. */
  async ingest(records: AceRecord[], call: CallOptions): Promise<void> {
    const bySession = new Map<string, AceRecord[]>();
    for (const r of records) bySession.set(r.session_id, [...(bySession.get(r.session_id) ?? []), r]);
    for (const [sessionId, group] of bySession) await this.runtime.ingest(sessionId, group, call);
  }
}
