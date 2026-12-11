// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

/**
 * OpenAI Agents SDK adapter (`@openai/agents` >= 0.21). TypeScript
 * counterpart of adapters/openai/src/agentic_context_openai/adapter.py.
 *
 * One instance per process serves every user and session. It holds no
 * credentials: every Beacon-facing call takes `auth` for the end user the call
 * is for (a `UserContextAuth`, or a `ContextAuth` / `ApiKeyAuth` with that
 * user's `xid`), and runs on that auth's own connection.
 *
 *   const adapter = new OpenAIAdapter({ agentId: 'support-bot' });
 *   const agent = new Agent({
 *     name: 'support',
 *     instructions: adapter.instructionsProvider('You are helpful.', sessionId, undefined, { auth }),
 *     tools: adapter.defaultTools(sessionId, undefined, { validPackIds: ['PlanRules'], auth }),
 *   });
 *   const result = await run(agent, input);
 *   await adapter.ingestResult(result, sessionId, { userInput: input, auth });
 *
 *   await adapter.release(auth); // when that user is done
 *   await adapter.close();       // on shutdown
 *
 * `run()` does all of that in one call. The JS Agents SDK has no model-level
 * run hooks (Python's `run_hooks`), so the turn is read from
 * `RunResult.newItems` instead.
 */
import {
  Runner,
  RunState,
  tool,
  type Agent,
  type AgentInputItem,
  type FunctionTool,
  type IndividualRunOptions,
  type NonStreamRunOptions,
  type RunConfig,
  type RunContext,
  type RunItem,
  type RunResult,
  type StreamedRunResult,
  type StreamRunOptions,
} from '@openai/agents';
import type { ContextResponse } from '../api-types.ts';
import type { PerCallAuth } from '../connections.ts';
import type { AceRecord, Capabilities } from '../models.ts';
import { RuntimeAdapter, newTurnId, type AdapterOptions, type CallOptions } from '../runtime.ts';
import {
  CONTEXT_PACK_TIMEOUT_MS,
  CONTEXT_PACK_TOOL_DESCRIPTION,
  CONTEXT_PACK_TOOL_NAME,
  CONTEXT_PACK_TOOL_PARAMETERS,
  RECALL_TOOL_DESCRIPTION,
  RECALL_TOOL_NAME,
  RECALL_TOOL_PARAMETERS,
} from '../tool-specs.ts';
import { RecordTransformer } from './transformer.ts';

const NAME = 'OpenAIAdapter';

type AnyAgent = Agent<any, any>;
type Instructions = AnyAgent['instructions'] | undefined;
type UserInput = string | AgentInputItem[] | undefined;
type Entry = Record<string, any>;

export interface PushOptions extends CallOptions {
  /** Chat Completions messages. */
  messages?: Entry[];
  /** Responses API items. */
  items?: Entry[];
  /** Groups the turn's records; one per logical turn. */
  interactionId?: string;
}

export interface ContextPackToolBuildOptions {
  auth?: PerCallAuth;
  /** Fixed pack params merged into every call; the model's values override. */
  paramDefaults?: Record<string, unknown>;
  timeoutMs?: number;
}

export interface RunOptions extends CallOptions {
  /** Conversation id. Reuse it across turns to keep one conversation. */
  sessionId: string;
  /** Advertised context-pack ids; adds the `get_context_pack` tool when non-empty. */
  validPackIds?: string[];
  /** Runner defaults. `groupId` defaults to `sessionId` so traces line up with Beacon conversations. */
  runConfig?: Partial<RunConfig>;
}

/** The user message(s) that start this turn: a string, or the trailing user messages of a list. */
function newUserItems(input: UserInput): Entry[] {
  if (input == null) return [];
  if (typeof input === 'string') return [{ role: 'user', content: input }];
  const trailing: Entry[] = [];
  for (const item of [...input].reverse()) {
    const it = item as Entry;
    if ((it.type ?? 'message') !== 'message' || it.role !== 'user') break;
    trailing.unshift(it);
  }
  return trailing;
}

/**
 * A run item as the Responses wire item Python's transformer reads: the JS SDK
 * names fields in camelCase (`callId`) and calls a tool output
 * `function_call_result`; tool outputs keep the tool's real return value.
 */
export function responsesItem(item: RunItem): Entry | undefined {
  const raw = item.rawItem as Entry | undefined;
  if (!raw) return undefined;
  switch (raw.type) {
    case 'function_call':
      return { type: 'function_call', id: raw.id, call_id: raw.callId, name: raw.name, arguments: raw.arguments };
    case 'function_call_result': {
      const output = item.type === 'tool_call_output_item' ? item.output : (raw.output?.text ?? raw.output);
      return { type: 'function_call_output', call_id: raw.callId, output };
    }
    case 'reasoning':
      return { type: 'reasoning', id: raw.id, content: raw.content };
    case 'message':
    case undefined:
      return { type: 'message', id: raw.id, role: raw.role, content: raw.content };
    default:
      // Hosted tool calls etc.: keep the type so a preceding message counts as a tool step.
      return { type: raw.type, id: raw.id };
  }
}

export class OpenAIAdapter extends RuntimeAdapter {
  static readonly capabilities: Capabilities = { working: true, persistent: false };
  readonly capabilities = OpenAIAdapter.capabilities;
  private readonly transformer: RecordTransformer;

  constructor(opts: AdapterOptions) {
    super(NAME, 'OpenAI', opts);
    // The owner is passed per call.
    this.transformer = new RecordTransformer(opts.agentId, '');
  }

  // ── Sessions ──

  /** Eagerly create the conversation (409 = it exists = success). Without `sessionId`, the owner's last session. */
  startSession(sessionId: string | undefined, call: CallOptions & { title?: string }) {
    return this.runtime.startSession(sessionId, call);
  }

  /** The conversation's stored record (best-effort). Without `sessionId`, the owner's last session. */
  getSession(sessionId: string | undefined, call: CallOptions): Promise<Record<string, unknown> | undefined> {
    return this.runtime.getSession(sessionId, call);
  }

  /** The owner's conversations with this agent (best-effort: `[]` on failure). */
  listSessions(call: CallOptions): Promise<Record<string, unknown>[]> {
    return this.runtime.listSessions(call);
  }

  // ── Records ──

  /** Records for Chat Completions `messages` and/or Responses `items` (no network). */
  snapshot(sessionId: string, opts: Omit<PushOptions, 'auth'> = {}): AceRecord[] {
    return this.transformer.transform([...(opts.messages ?? []), ...(opts.items ?? [])], sessionId, {
      ownerId: opts.ownerId,
      interactionId: opts.interactionId,
    });
  }

  /**
   * Map and send one turn's `messages` / `items`. On a session's first turn in
   * "auto" mode it also reads the context the turn's first recall call serves.
   */
  async push(sessionId: string | undefined, opts: PushOptions): Promise<void> {
    if (!opts.messages?.length && !opts.items?.length) return;
    const resolved = await this.runtime.resolve(sessionId, opts);
    const sid = this.runtime.requireSession(resolved);
    const records = this.snapshot(sid, { ...opts, ownerId: resolved.owner });
    await this.runtime.seedForRecall({ ...resolved, sessionId: sid });
    if (records.length) this.runtime.deliver(sid, records, resolved);
  }

  /** Send records you built yourself. Without `sessionId`, the owner's last session. */
  async ingest(sessionId: string | undefined, records: AceRecord[], call: CallOptions): Promise<void> {
    await this.runtime.ingest(sessionId, records, call);
  }

  /**
   * Ingest one finished turn: the user input you passed to `run()` plus
   * `result.newItems` (complete and ordered, with or without an SDK
   * `Session`). Best-effort: a mapping or delivery problem never throws.
   */
  async ingestResult(
    result: Pick<RunResult<any, any>, 'newItems'>,
    sessionId: string,
    opts: CallOptions & { userInput?: UserInput; interactionId?: string },
  ): Promise<AceRecord[]> {
    const items = [
      ...newUserItems(opts.userInput),
      // Approval items wrap the same call as their tool-call item.
      ...result.newItems.filter((i) => i.type !== 'tool_approval_item').map(responsesItem),
    ].filter((i): i is Entry => i != null);
    const interactionId = opts.interactionId ?? newTurnId();
    return this.runtime.ingestTurn(
      sessionId,
      (owner) => this.transformer.transform(items, sessionId, { ownerId: owner, interactionId }),
      opts,
    );
  }

  // ── Instructions and tools ──

  /**
   * An Agents SDK `instructions` callable: `base` (string, function or
   * undefined), then the context-pack instruction (server copy, pinned per
   * session; skipped if `base` already has it) and the
   * "[Available context packs]" block. The pack list is fetched once per
   * session on the user's connection and shared by every user (per agent).
   * A released auth returns `base` alone.
   */
  instructionsProvider(
    base: Instructions,
    sessionId: string,
    ownerId?: string,
    { auth }: { auth?: PerCallAuth } = {},
  ): (runContext: RunContext<any>, agent: AnyAgent) => Promise<string> {
    const user = this.runtime.bindAuth(auth, sessionId, ownerId);
    const runtime = this.runtime;
    return async (runContext, agent) => {
      const text = typeof base === 'function' ? await base(runContext, agent) : (base ?? '');
      if (runtime.connections.gone(user)) {
        runtime.log.warn(`[${NAME}] instructionsProvider [session=${sessionId.slice(0, 8)}]: the auth was released or the adapter closed; returning base instructions`);
        return text;
      }
      const resolved = await runtime.resolve(sessionId, { auth: user, ownerId }, false);
      await runtime.refreshCatalog(resolved);
      const parts = text ? [text] : [];
      const catalog = runtime.catalog;
      if (catalog.allowedIds.size) {
        const instruction = await catalog.prompt.get(sessionId, resolved.conn.client);
        if (!catalog.prompt.presentIn(text, instruction)) parts.push(instruction);
      }
      if (catalog.block) parts.push(catalog.block);
      return parts.join('\n\n');
    };
  }

  /**
   * `recall_customer_context`, bound to one owner so the model never passes a
   * customer id. Without `sessionId`, each call reads the owner's last-written
   * session. Answers "not_ready" (never throws) once `auth` is released.
   */
  makeContextRetrievalTool(sessionId?: string, ownerId?: string, { auth }: { auth?: PerCallAuth } = {}): FunctionTool<any, any, any> {
    const user = this.runtime.bindAuth(auth, sessionId, ownerId);
    return tool({
      name: RECALL_TOOL_NAME,
      description: RECALL_TOOL_DESCRIPTION,
      parameters: RECALL_TOOL_PARAMETERS as any,
      strict: true,
      execute: async (args: { topic?: string }) => json(await this.runtime.recall(sessionId, { auth: user, ownerId }, args.topic ?? '')),
    });
  }

  /**
   * `get_context_pack`, for the packs in `validPackIds` (the catalog until the
   * server's pack list replaces it). Never throws: every outcome is a status.
   * One adapter has one pinned set; a different second set throws.
   */
  makeGetContextPackTool(
    validPackIds: string[],
    sessionId?: string,
    ownerId?: string,
    opts: ContextPackToolBuildOptions = {},
  ): FunctionTool<any, any, any> {
    const user = this.runtime.bindAuth(opts.auth, sessionId, ownerId);
    this.runtime.catalog.pin(validPackIds, NAME);
    return tool({
      name: CONTEXT_PACK_TOOL_NAME,
      description: CONTEXT_PACK_TOOL_DESCRIPTION,
      parameters: CONTEXT_PACK_TOOL_PARAMETERS as any,
      strict: true,
      execute: async (args: { context_pack_id: string; params?: string; context_pack_version?: number | null }) =>
        json(
          await this.runtime.getContextPack(sessionId, { auth: user, ownerId }, args.context_pack_id, {
            params: args.params,
            version: args.context_pack_version,
            paramDefaults: opts.paramDefaults,
            timeoutMs: opts.timeoutMs ?? CONTEXT_PACK_TIMEOUT_MS,
          }),
        ),
    });
  }

  /** The recall tool, plus the pack tool when `validPackIds` is given. */
  defaultTools(
    sessionId?: string,
    ownerId?: string,
    { validPackIds, auth }: { validPackIds?: string[]; auth?: PerCallAuth } = {},
  ): FunctionTool<any, any, any>[] {
    const tools = [this.makeContextRetrievalTool(sessionId, ownerId, { auth })];
    if (validPackIds?.length) tools.push(this.makeGetContextPackTool(validPackIds, sessionId, ownerId, { auth }));
    return tools;
  }

  // ── One-call wiring ──

  /**
   * `run()` with the memory tools and instructions added, then the turn
   * ingested (after `completed` when streaming). The first turn of a session
   * in "auto" mode also seeds context for the recall tool. Ingestion is
   * best-effort: it never fails the turn.
   */
  run<TAgent extends AnyAgent, TContext = undefined>(
    agent: TAgent,
    input: string | AgentInputItem[] | RunState<TContext, TAgent>,
    options: RunOptions & StreamRunOptions<TContext, TAgent>,
  ): Promise<StreamedRunResult<TContext, TAgent>>;
  run<TAgent extends AnyAgent, TContext = undefined>(
    agent: TAgent,
    input: string | AgentInputItem[] | RunState<TContext, TAgent>,
    options: RunOptions & NonStreamRunOptions<TContext, TAgent>,
  ): Promise<RunResult<TContext, TAgent>>;
  async run(
    agent: AnyAgent,
    input: string | AgentInputItem[] | RunState<any, any>,
    options: RunOptions & IndividualRunOptions<any, any>,
  ): Promise<RunResult<any, any> | StreamedRunResult<any, any>> {
    const { sessionId, ownerId, auth, validPackIds, runConfig, ...runOptions } = options;
    const call = { auth, ownerId };
    const wired = agent.clone({
      tools: [...agent.tools, ...this.defaultTools(sessionId, ownerId, { validPackIds, auth })],
      instructions: this.instructionsProvider(agent.instructions, sessionId, ownerId, { auth }),
    });
    const resolved = await this.runtime.resolve(sessionId, call);
    await this.runtime.seedForRecall(resolved);
    const runner = new Runner({ ...runConfig, groupId: runConfig?.groupId ?? sessionId });
    // A resumed RunState carries no new user message.
    const turn = { ...call, userInput: input instanceof RunState ? undefined : input };
    if (runOptions.stream) {
      const streamed = await runner.run(wired, input, runOptions);
      // A failed stream rejects `completed` for the caller; nothing to ingest then.
      streamed.completed.then(
        () => this.runtime.track(this.ingestResult(streamed, sessionId, turn)),
        () => undefined,
      );
      return streamed;
    }
    const result = await runner.run(wired, input, { ...runOptions, stream: false });
    await this.ingestResult(result, sessionId, turn);
    return result;
  }
}

/** Tool payloads go back as JSON text so the SDK never mistakes them for structured content parts. */
function json(value: ContextResponse | Record<string, unknown>): string {
  return JSON.stringify(value, null, 2);
}
