// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

/**
 * Google ADK adapter (`@google/adk`). TypeScript counterpart of
 * adapters/adk/src/agentic_context_adk/adapter.py.
 *
 * Holds no credentials. Each session runs on the auth the app binds to it
 * with `bindAuth` (a `ContextAuth` / `ApiKeyAuth` with the end user's `xid`,
 * or a signed-in user's `UserContextAuth`); the owner comes from that auth.
 *
 *   const adapter = new GoogleAdkAdapter({ agentId: 'support-bot' });
 *   const agent = new LlmAgent({ name: 'support', model, tools: adapter.defaultTools() });
 *   const runner = new InMemoryRunner({ agent, plugins: [adapter.plugin()] });
 *   await adapter.bindAuth(session.id, auth);
 *
 * ADK JS takes plugins rather than callback kwargs, so `plugin()` is where
 * Python's `callback_kwargs()` / `wrap_*` callbacks live. At conversation open
 * it creates the Beacon conversation, fetches the pack catalog and ("auto"
 * mode) prepends the owner's context to the system instruction; each model
 * call carries the context-pack instruction and catalog. Each turn is
 * buffered and ingested once, at the final model response.
 */
import { randomUUID } from 'node:crypto';
import { BasePlugin, FunctionTool, type BaseTool, type Context, type LlmRequest, type LlmResponse } from '@google/adk';
import { type PerCallAuth, requireAuth } from '../connections.ts';
import type { AceRecord, Capabilities } from '../models.ts';
import { pyJsonDumps } from '../py-json.ts';
import { RuntimeAdapter, describe, normalizeContextMode, type AdapterOptions, type ContextMode, type Resolved } from '../runtime.ts';
import type { ContextResponse, Participant } from '../api-types.ts';
import {
  CONTEXT_PACK_INSTRUCTION,
  CONTEXT_PACK_LIST_MARKER,
  CONTEXT_PACK_TIMEOUT_MS,
  CONTEXT_PACK_TOOL_DESCRIPTION,
  CONTEXT_PACK_TOOL_NAME,
  RECALL_TOOL_DESCRIPTION,
  RECALL_TOOL_NAME,
} from '../tool-specs.ts';

const NAME = 'GoogleAdkAdapter';

/** Tool results longer than this are cut before ingest. */
const TOOL_OUTPUT_CAP = 2000;

const EMPTY_PACK_LIST = `${CONTEXT_PACK_LIST_MARKER}\n{}`;

type Part = { text?: string; thought?: boolean; functionCall?: unknown };

/** Per-conversation config from `hooks({ onConversationStart })` or `apply()`. */
export interface SessionConfig {
  /** Stored, not yet honoured per conversation (as in Python). */
  dataspace?: string;
  /** Replaces the agent's base system instruction for this conversation; memory still layers on top. */
  systemPromptOverride?: string;
  /** This conversation's context mode. */
  contextMode?: ContextMode;
}

export type OnConversationStart = (sessionId: string, ctx: { sessionId: string; userId?: string; currentOwner?: string }) => SessionConfig | undefined | void;

export interface ContextPackToolBuildOptions {
  /** Fixed pack params merged into every call; the model's values override. */
  paramDefaults?: Record<string, unknown>;
  timeoutMs?: number;
}

interface Turn {
  interactionId: string;
  invocationId?: string;
  records: AceRecord[];
}

/** The text of a `systemInstruction` (a string, a Content, or parts). */
function instructionText(value: unknown): string {
  if (value == null) return '';
  if (typeof value === 'string') return value;
  const parts = Array.isArray(value) ? value : ((value as { parts?: unknown[] }).parts ?? [value]);
  return parts.map((p) => (typeof p === 'string' ? p : ((p as Part)?.text ?? ''))).join('');
}

function setInstruction(request: LlmRequest, text: string): void {
  request.config = { ...request.config, systemInstruction: text };
}

/** Text of the last user content in the request ("" when there is none). */
function userText(request: LlmRequest): string {
  for (const content of [...(request.contents ?? [])].reverse()) {
    if (content.role !== 'user') continue;
    const texts = ((content.parts ?? []) as Part[]).map((p) => p.text).filter((t): t is string => !!t);
    if (texts.length) return texts.join(' ');
  }
  return '';
}

const responseText = (response: LlmResponse, thoughts: boolean) =>
  ((response.content?.parts ?? []) as Part[])
    .filter((p) => p.text && (p.thought === true) === thoughts)
    .map((p) => p.text)
    .join('');

/** The context block prepended at conversation open: the entries' text, else the payload. */
function contextText(context: ContextResponse): string {
  const entries = (context.userContext ?? [])
    .map((item) => (item && typeof item === 'object' ? (item as { entry?: unknown }).entry : undefined))
    .filter((e): e is string => typeof e === 'string' && !!e)
    .map((e) => e.trim());
  return entries.length ? entries.join('\n\n') : pyJsonDumps(context);
}

class AgenticContextPlugin extends BasePlugin {
  constructor(private readonly adapter: GoogleAdkAdapter) {
    super('agentic_context');
  }

  override async beforeModelCallback({ callbackContext: ctx, llmRequest }: { callbackContext: Context; llmRequest: LlmRequest }) {
    await this.adapter.beforeModel(ctx, llmRequest);
    return undefined;
  }

  override async afterModelCallback({ callbackContext: ctx, llmResponse }: { callbackContext: Context; llmResponse: LlmResponse }) {
    this.adapter.afterModel(ctx, llmResponse);
    return undefined;
  }

  override async beforeToolCallback({ tool, toolArgs, toolContext: ctx }: { tool: BaseTool; toolArgs: Record<string, unknown>; toolContext: Context }) {
    this.adapter.beforeTool(tool, toolArgs, ctx);
    return undefined;
  }

  override async afterToolCallback({
    tool,
    toolContext: ctx,
    result,
  }: {
    tool: BaseTool;
    toolArgs: Record<string, unknown>;
    toolContext: Context;
    result: Record<string, unknown>;
  }) {
    this.adapter.afterTool(tool, ctx, result);
    return undefined;
  }

  // A run that ended without a final response (an error, a tool that ends it) still delivers what it buffered.
  override async afterRunCallback({ invocationContext }: { invocationContext: { session: { id: string } } }) {
    this.adapter.endTurn(invocationContext.session.id);
  }

  override async onRunErrorCallback({ invocationContext }: { invocationContext: { session: { id: string } }; error: Error }) {
    this.adapter.endTurn(invocationContext.session.id);
  }
}

/** Google ADK adapter: one instance per agent, shared by every session and user. */
export class GoogleAdkAdapter extends RuntimeAdapter {
  static readonly capabilities: Capabilities = { working: true, persistent: true };
  readonly capabilities = GoogleAdkAdapter.capabilities;
  /** The auth each session's turns run on (`bindAuth`). */
  private readonly sessionAuths = new Map<string, PerCallAuth>();
  private readonly sessionOwners = new Map<string, string>();
  private readonly configs = new Map<string, SessionConfig>();
  private onConversationStart?: OnConversationStart;
  private readonly initialised = new Set<string>();
  private readonly turns = new Map<string, Turn>();
  private readonly eventSeq = new Map<string, number>();
  private readonly toolStarts = new Map<string, number>();

  constructor(opts: AdapterOptions) {
    super(NAME, 'GoogleADK', opts);
  }

  // ── Auth ──

  /**
   * Run `sessionId`'s turns on `auth`'s connection: conversation open,
   * ingest, recall and context packs. Rebinding to a new auth for the same
   * owner (a re-sign-in) is fine; another owner is refused.
   */
  async bindAuth(sessionId: string, auth: PerCallAuth): Promise<void> {
    if (!sessionId) throw new Error(`${NAME}.bindAuth: session_id is required`);
    const user = requireAuth(auth, `${NAME}.bindAuth`);
    const { owner } = await this.runtime.resolve(sessionId, { auth: user }, false);
    this.runtime.claimSession(sessionId, owner);
    if (this.sessionAuths.get(sessionId) !== user) this.initialised.delete(sessionId);
    this.sessionAuths.set(sessionId, user);
    this.sessionOwners.set(sessionId, owner);
  }

  /** The owner `sessionId`'s turns run for (`undefined`: no bound auth). */
  ownerOf(sessionId: string): string | undefined {
    return this.sessionAuths.has(sessionId) ? this.sessionOwners.get(sessionId) : undefined;
  }

  /** The session's resolved call on its bound auth, or `undefined` when none is bound (or it was released). */
  private async target(sessionId: string): Promise<Resolved | undefined> {
    const auth = this.sessionAuths.get(sessionId);
    if (!auth || this.runtime.connections.gone(auth)) return undefined;
    return this.runtime.resolve(sessionId, { auth }, false);
  }

  // ── Per-conversation config ──

  /**
   * Register `onConversationStart`, called once at each conversation open with
   * the session id; the config it returns applies to that conversation.
   * Chainable.
   */
  hooks({ onConversationStart }: { onConversationStart?: OnConversationStart } = {}): this {
    if (onConversationStart) this.onConversationStart = onConversationStart;
    return this;
  }

  /** Set a known session's config (e.g. `systemPromptOverride`). Chainable. */
  apply(sessionId: string, config: SessionConfig): this {
    if (config.contextMode !== undefined) config = { ...config, contextMode: normalizeContextMode(config.contextMode) };
    this.configs.set(sessionId, { ...this.configs.get(sessionId), ...config });
    return this;
  }

  // ── Reads ──

  /** The owner's context for `sessionId`, on `auth` or the session's bound auth. */
  override async getContext(sessionId: string, { auth }: { auth?: PerCallAuth } = {}): Promise<ContextResponse | undefined> {
    const resolved = auth ? await this.runtime.resolve(sessionId, { auth }, false) : await this.target(sessionId);
    return resolved ? this.runtime.read(resolved) : undefined;
  }

  /** The context-pack instruction pinned for `sessionId`, on `auth` or its bound auth. */
  override getContextPackInstruction(sessionId: string, { auth }: { auth?: PerCallAuth } = {}): Promise<string> {
    return this.runtime.getContextPackInstruction(sessionId, { auth: auth ?? this.sessionAuths.get(sessionId) });
  }

  /** Register another participant on the session's conversation (best-effort; after its first turn). */
  async addParticipant(
    sessionId: string,
    participantId: string,
    participantType = 'agent',
    role = 'participant',
    { auth }: { auth?: PerCallAuth } = {},
  ): Promise<void> {
    try {
      const resolved = auth ? await this.runtime.resolve(sessionId, { auth }, false) : await this.target(sessionId);
      if (!resolved) {
        this.runtime.log.warn('add_participant: no connection for this session');
        return;
      }
      await this.runtime.manager(sessionId, resolved.owner, resolved.conn).addParticipants([{ id: participantId, type: participantType, role } as Participant]);
    } catch (error) {
      this.runtime.log.warn(`add_participant: failed to add ${JSON.stringify(participantId)}: ${describe(error)}`);
    }
  }

  // ── Tools ──

  /** `recall_customer_context`: reads the turn's bound owner; an unbound session gets an empty result. */
  makeContextRetrievalTool(): FunctionTool<any> {
    return new FunctionTool({
      name: RECALL_TOOL_NAME,
      description: RECALL_TOOL_DESCRIPTION,
      parameters: { type: 'OBJECT', properties: { topic: { type: 'STRING' } } } as never,
      execute: async (input: unknown, ctx?: Context) => {
        const topic = String((input as { topic?: string } | undefined)?.topic ?? '');
        const auth = ctx ? this.sessionAuths.get(ctx.sessionId) : undefined;
        return this.runtime.recall(ctx?.sessionId, { auth }, topic, { onMiss: 'empty' });
      },
    });
  }

  /**
   * `get_context_pack`. While the agent has no fetched catalog, ids outside
   * `validPackIds` answer `invalid_pack`. Never throws: every outcome is a status.
   */
  makeGetContextPackTool(validPackIds: string[], opts: ContextPackToolBuildOptions = {}): FunctionTool<any> {
    return new FunctionTool({
      name: CONTEXT_PACK_TOOL_NAME,
      description: CONTEXT_PACK_TOOL_DESCRIPTION,
      parameters: {
        type: 'OBJECT',
        properties: {
          context_pack_id: { type: 'STRING' },
          params: { type: 'OBJECT' },
          query: { type: 'STRING' },
          context_pack_version: { type: 'INTEGER' },
        },
        required: ['context_pack_id'],
      } as never,
      execute: async (input: unknown, ctx?: Context) => {
        const args = (input ?? {}) as { context_pack_id?: string; params?: unknown; query?: string; context_pack_version?: number | null };
        const auth = ctx ? this.sessionAuths.get(ctx.sessionId) : undefined;
        return this.runtime.getContextPack(ctx?.sessionId, { auth }, args.context_pack_id ?? '', {
          params: args.params,
          query: args.query,
          version: args.context_pack_version,
          paramDefaults: opts.paramDefaults,
          timeoutMs: opts.timeoutMs ?? CONTEXT_PACK_TIMEOUT_MS,
          fallbackIds: validPackIds,
        });
      },
    });
  }

  /**
   * The recall tool and the pack tool, as on the official adapters. The pack
   * tool reads the server's catalog; `validPackIds` stand in until it loads.
   */
  defaultTools(validPackIds?: string[]): FunctionTool<any>[] {
    return [this.makeContextRetrievalTool(), this.makeGetContextPackTool(validPackIds ?? [])];
  }

  /** The Runner plugin (Python's `callback_kwargs()`): one per Runner, shared by every session. */
  plugin(): BasePlugin {
    return new AgenticContextPlugin(this);
  }

  // ── Lifecycle ──

  /** Flush the session's unfinished turn and forget it. */
  override async endSession(sessionId: string): Promise<void> {
    this.endTurn(sessionId);
    await this.runtime.settle();
    for (const map of [this.sessionAuths, this.sessionOwners, this.configs, this.eventSeq] as Array<Map<string, unknown>>) map.delete(sessionId);
    this.initialised.delete(sessionId);
    for (const key of [...this.toolStarts.keys()]) if (key.startsWith(`${sessionId}:`)) this.toolStarts.delete(key);
    await super.endSession(sessionId);
  }

  /** Close `auth`'s connection; its sessions stop until bound again. */
  override async release(auth: PerCallAuth): Promise<void> {
    for (const [sid, bound] of this.sessionAuths) if (bound === auth) this.endTurn(sid);
    await super.release(auth);
    for (const [sid, bound] of [...this.sessionAuths]) {
      if (bound !== auth) continue;
      this.sessionAuths.delete(sid);
      this.initialised.delete(sid);
    }
  }

  /** Flush every unfinished turn and close every connection. */
  override async close(): Promise<void> {
    for (const sid of [...this.turns.keys()]) this.endTurn(sid);
    await super.close();
  }

  // ── Plugin callbacks ──

  /** @internal Conversation open, system instruction, and the turn's user message. */
  async beforeModel(ctx: Context, request: LlmRequest): Promise<void> {
    const sid = ctx.sessionId;
    const target = await this.target(sid).catch((error) => {
      this.runtime.log.warn(`[ADK] no connection for session ${sid}: ${describe(error)}`);
      return undefined;
    });
    const open = !!target && !this.initialised.has(sid);
    if (open) {
      this.initialised.add(sid);
      this.openConfig(sid, ctx);
      try {
        await this.runtime.startSession(sid, { auth: this.sessionAuths.get(sid) });
      } catch (error) {
        this.runtime.log.warn(`[ADK] _ensure_conversation failed (best-effort): ${describe(error)}`);
      }
    }
    try {
      const override = this.configs.get(sid)?.systemPromptOverride;
      if (override && !instructionText(request.config?.systemInstruction).includes(override)) setInstruction(request, override);
      const mode = this.configs.get(sid)?.contextMode ?? this.contextMode;
      const auto = open && mode === 'auto';
      // Independent reads, so they run at the same time.
      const [context] = await Promise.all([auto ? this.runtime.read(target) : undefined, this.injectCatalog(request, sid, target)]);
      if (auto) {
        this.runtime.log.info(`[ADK] get_context: owner=${target.owner} session_id=${sid} → has_context=${!!context?.userContext?.length}`);
        if (context)
          setInstruction(request, `[Cross-session context from Data Cloud]\n${contextText(context)}\n\n${instructionText(request.config?.systemInstruction)}`);
      }
    } catch (error) {
      this.runtime.log.warn(`[ADK] before_model injection failed; continuing without it: ${describe(error)}`);
    }
    this.openTurn(ctx, request);
  }

  /** @internal Buffer the model's response; the final response ends the turn. */
  afterModel(ctx: Context, response: LlmResponse): void {
    if (response.partial === true) return;
    const sid = ctx.sessionId;
    const text = responseText(response, false);
    const thought = responseText(response, true);
    const toolCall = ((response.content?.parts ?? []) as Part[]).some((p) => p.functionCall);
    const records: AceRecord[] = [];
    if (thought) records.push(this.record(sid, 'step', { event_type: 'agent_reasoning', category: 'Trace', variable: { OutputValueText: thought } }));
    if (text && toolCall) records.push(this.record(sid, 'step', { event_type: 'agent_reasoning', category: 'Trace', variable: { OutputValueText: text } }));
    else if (text) records.push(this.record(sid, 'msg', { event_type: 'agent_response', category: 'Message', content: text }));
    const usage = response.usageMetadata;
    if (records.length && usage) {
      const last = records.at(-1)!;
      last.metadata = { ...last.metadata, prompt_tokens: usage.promptTokenCount ?? 0, output_tokens: usage.candidatesTokenCount ?? 0 };
    }
    for (const r of records) this.buffer(sid, r);
    if (!toolCall) this.endTurn(sid);
  }

  /** @internal */
  beforeTool(tool: BaseTool, args: Record<string, unknown>, ctx: Context): void {
    const sid = ctx.sessionId;
    this.toolStarts.set(`${sid}:${tool.name}`, Date.now());
    this.buffer(
      sid,
      this.record(sid, 'step', {
        event_type: 'tool_call',
        category: 'Trace',
        variable: { Name: tool.name, InputValueText: pyJsonDumps(args) },
        metadata: { source: 'before_tool_callback' },
      }),
    );
  }

  /** @internal */
  afterTool(tool: BaseTool, ctx: Context, result: unknown): void {
    const sid = ctx.sessionId;
    const key = `${sid}:${tool.name}`;
    const start = this.toolStarts.get(key);
    this.toolStarts.delete(key);
    const output = typeof result === 'string' ? result : pyJsonDumps(result);
    this.buffer(
      sid,
      this.record(sid, 'step', {
        event_type: 'tool_result',
        category: 'Trace',
        variable: { Name: tool.name, OutputValueText: output.slice(0, TOOL_OUTPUT_CAP) },
        metadata: { source: 'after_tool_callback', duration_ms: start ? Date.now() - start : 0 },
      }),
    );
  }

  /** @internal Detach the session's buffered turn and ingest it (best-effort, never throws). */
  endTurn(sessionId: string): void {
    const turn = this.turns.get(sessionId);
    this.turns.delete(sessionId);
    if (!turn?.records.length) return;
    const records = turn.records;
    void this.runtime.track(
      (async () => {
        try {
          const target = await this.target(sessionId);
          if (!target) {
            this.runtime.log.warn(`[ADK] dropped ${records.length} record(s) for session ${sessionId}: no auth is bound to it (call bindAuth before the turn)`);
            return;
          }
          this.runtime.deliver(sessionId, records, target);
        } catch (error) {
          this.runtime.log.warn(`[ADK] ingesting a turn failed; the turn is unaffected: ${describe(error)}`);
        }
      })(),
    );
  }

  // ── Internals ──

  private openConfig(sessionId: string, ctx: Context): void {
    if (!this.onConversationStart) return;
    try {
      const result = this.onConversationStart(sessionId, { sessionId, userId: ctx.userId || undefined, currentOwner: this.ownerOf(sessionId) });
      if (result && typeof result === 'object') this.apply(sessionId, result);
    } catch (error) {
      this.runtime.log.warn(`[ADK] on_conversation_start hook raised — ignoring (best-effort): ${describe(error)}`);
    }
  }

  /** The context-pack instruction (when the catalog lists a pack) and the catalog, once per request. */
  private async injectCatalog(request: LlmRequest, sessionId: string, target: Resolved | undefined): Promise<void> {
    // refreshCatalog refetches only when the catalog is missing or past contextPackCatalogTtlMs.
    const catalog = target ? await this.runtime.refreshCatalog(target) : await this.runtime.catalogFor(undefined);
    const current = instructionText(request.config?.systemInstruction);
    // Match the block header, not the instruction's quoted mention of the marker.
    if (current.includes(`${CONTEXT_PACK_LIST_MARKER}\n`)) return;
    let instruction: string | undefined;
    if (catalog.allowedIds.size) instruction = target ? await catalog.prompt.get(sessionId, target.conn.client) : CONTEXT_PACK_INSTRUCTION;
    const parts = current ? [current] : [];
    if (instruction && !catalog.prompt.presentIn(current, instruction)) parts.push(instruction);
    parts.push(catalog.block || EMPTY_PACK_LIST);
    setInstruction(request, parts.join('\n\n'));
  }

  /**
   * Start the invocation's turn on its first model call; ADK re-enters
   * beforeModel after each tool result with the same invocation id. A turn
   * still open from an aborted invocation is flushed under its own id first.
   */
  private openTurn(ctx: Context, request: LlmRequest): void {
    const sid = ctx.sessionId;
    const current = this.turns.get(sid);
    if (current && current.invocationId === ctx.invocationId) return;
    if (current) this.endTurn(sid);
    this.turns.set(sid, { interactionId: randomUUID(), invocationId: ctx.invocationId, records: [] });
    const text = userText(request);
    if (text)
      this.buffer(
        sid,
        this.record(sid, 'msg', {
          event_type: 'user_message',
          category: 'Message',
          content: text,
          participant_id: this.ownerOf(sid) ?? null,
          metadata: { source: 'before_model_callback' },
        }),
      );
  }

  private record(sessionId: string, prefix: 'msg' | 'step', fields: Partial<AceRecord> & Pick<AceRecord, 'event_type'>): AceRecord {
    const seq = this.eventSeq.get(sessionId) ?? 0;
    this.eventSeq.set(sessionId, seq + 1);
    return {
      event_id: `${prefix}-${sessionId}-${seq}`,
      session_id: sessionId,
      agent_id: this.agentId,
      interaction_id: this.turns.get(sessionId)?.interactionId ?? randomUUID(),
      participant_id: this.agentId,
      content: null,
      variable: null,
      timestamp: new Date(),
      metadata: { source: 'after_model_callback' },
      ...fields,
    };
  }

  private buffer(sessionId: string, record: AceRecord): void {
    let turn = this.turns.get(sessionId);
    if (!turn) this.turns.set(sessionId, (turn = { interactionId: record.interaction_id ?? randomUUID(), records: [] }));
    turn.records.push(record);
  }
}
