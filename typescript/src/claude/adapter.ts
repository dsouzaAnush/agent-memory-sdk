// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

/**
 * Claude Agent SDK adapter (`@anthropic-ai/claude-agent-sdk` >= 0.3).
 * TypeScript counterpart of adapters/claude/src/agentic_context_claude/adapter.py.
 *
 * One instance per process serves every user and session. It holds no
 * credentials: every Beacon-facing call takes `auth` for the end user it is
 * for, and runs on that auth's own connection.
 *
 *   const adapter = new ClaudeAdapter({ agentId: 'support-bot' });
 *   const options = adapter.applyTo({ model, systemPrompt: MY_PROMPT }, sessionId, undefined, { auth });
 *   for await (const message of query({ prompt, options })) { ... }
 *
 *   await adapter.release(auth); // when that user is done
 *   await adapter.close();       // on shutdown
 *
 * `applyTo` wires the memory MCP server (recall + context-pack tools) and three
 * hooks: UserPromptSubmit (context at conversation open in "auto" mode, plus
 * the context-pack instruction and catalog), Stop (ingest the turn from the
 * session transcript) and PreCompact (re-attach what compaction summarised).
 */
import { randomBytes } from 'node:crypto';
import {
  createSdkMcpServer,
  tool,
  type HookCallback,
  type HookCallbackMatcher,
  type HookEvent,
  type McpSdkServerConfigWithInstance,
  type Options,
  type SdkMcpToolDefinition,
} from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import type { PerCallAuth } from '../connections.ts';
import { toAceTimestamp, type AceRecord } from '../models.ts';
import { RuntimeAdapter, defaultContextFormatter, describe, type AdapterOptions, type CallOptions, type ContextFormatter, type Resolved } from '../runtime.ts';
import { CONTEXT_PACK_TIMEOUT_MS, CONTEXT_PACK_TOOL_DESCRIPTION, CONTEXT_PACK_TOOL_NAME, RECALL_TOOL_DESCRIPTION, RECALL_TOOL_NAME } from '../tool-specs.ts';
import { TranscriptParser } from './parser.ts';
import { RecordTransformer } from './transformer.ts';

const NAME = 'ClaudeAdapter';

/** Conversations whose attached blocks are remembered (oldest dropped first). */
const MAX_TRACKED_CONVERSATIONS = 10_000;

export type Hooks = Partial<Record<HookEvent, HookCallbackMatcher[]>>;
type SystemPrompt = Options['systemPrompt'];

/** The Stop hook fields a turn is read from. */
export interface StopInput {
  session_id?: string;
  transcript_path?: string;
  last_assistant_message?: string;
}

export interface HooksOptions {
  auth?: PerCallAuth;
  /** Formats the context injected at conversation open. Default: a human-readable memory block. */
  contextFormatter?: ContextFormatter;
  /** Your hooks. The memory matchers are appended (yours run first); matchers this adapter installed earlier are replaced. */
  existingHooks?: Hooks;
  /** Add the context-pack instruction ahead of the catalog when it lists a pack. Default true. */
  injectContextPackInstruction?: boolean;
  /** The `systemPrompt` you pass to the SDK: if it already holds the instruction, the hook does not add it. */
  systemPrompt?: SystemPrompt;
}

export interface ContextPackToolBuildOptions {
  auth?: PerCallAuth;
  /** Fixed pack params merged into every call; the model's values override. */
  paramDefaults?: Record<string, unknown>;
  timeoutMs?: number;
}

/** MCP tool-result envelope. */
const reply = (payload: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(payload, null, 2) }] });

const hex = (chars: number) =>
  randomBytes(Math.ceil(chars / 2))
    .toString('hex')
    .slice(0, chars);

/** The literal text of a `systemPrompt`, if any: a string, a preset's `append`, or a custom `prompt`. */
function systemPromptText(prompt: SystemPrompt): string | undefined {
  if (typeof prompt === 'string') return prompt;
  if (Array.isArray(prompt)) return prompt.join('\n\n');
  if (prompt && typeof prompt === 'object') {
    const text = 'append' in prompt && prompt.append ? prompt.append : 'prompt' in prompt ? prompt.prompt : undefined;
    return Array.isArray(text) ? text.join('\n\n') : typeof text === 'string' ? text : undefined;
  }
  return undefined;
}

export class ClaudeAdapter extends RuntimeAdapter {
  private readonly transformer: RecordTransformer;
  private readonly parser: TranscriptParser;
  /** Per Claude conversation: each attached block's text, and whether a turn carrying it reached Stop. */
  private readonly attached = new Map<string, Map<string, { text: string; confirmed: boolean }>>();
  private readonly ownMatchers = new WeakSet<HookCallbackMatcher>();
  private readonly ownServers = new WeakSet<object>();

  constructor(opts: AdapterOptions) {
    super(NAME, 'ClaudeAgentSDK', opts);
    // The owner is passed per call.
    this.transformer = new RecordTransformer(opts.agentId, '');
    this.parser = new TranscriptParser(this.runtime.log);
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

  /**
   * Push one turn's transcript (what the Stop hook does). `input` is the Stop
   * hook input. Without `sessionId`, the owner's last-written session.
   */
  async push(sessionId: string | undefined, input: StopInput, call: CallOptions): Promise<void> {
    if (!hasTranscript(input)) return;
    const resolved = await this.runtime.resolve(sessionId, call);
    const sid = this.runtime.requireSession(resolved);
    const records = this.turnRecords(sid, input, resolved.owner);
    if (records.length) this.runtime.deliver(sid, records, resolved);
  }

  /** Send records you built yourself. Without `sessionId`, the owner's last-written session. */
  async ingest(sessionId: string | undefined, records: AceRecord[], call: CallOptions): Promise<void> {
    await this.runtime.ingest(sessionId, records, call);
  }

  // ── Tools ──

  /**
   * `recall_customer_context`, bound to one owner so the model never passes a
   * customer id. Without `sessionId`, each call reads the owner's last-written
   * session. Answers an empty context (never throws) when there is none.
   */
  makeContextRetrievalTool(sessionId?: string, ownerId?: string, { auth }: { auth?: PerCallAuth } = {}): SdkMcpToolDefinition<any> {
    const user = this.runtime.bindAuth(auth, sessionId, ownerId);
    return tool(RECALL_TOOL_NAME, RECALL_TOOL_DESCRIPTION, { topic: z.string() }, async (args) =>
      reply(await this.runtime.recall(sessionId, { auth: user, ownerId }, args.topic ?? '', { onMiss: 'empty' })),
    );
  }

  /**
   * `get_context_pack`. Its allowed ids come from the server catalog the
   * UserPromptSubmit hook fetches; calls before it arrives answer
   * `invalid_pack`. Never throws: every outcome is a status.
   */
  makeGetContextPackTool(sessionId?: string, ownerId?: string, opts: ContextPackToolBuildOptions = {}): SdkMcpToolDefinition<any> {
    const user = this.runtime.bindAuth(opts.auth, sessionId, ownerId);
    // Only `context_pack_id` is required: `context_pack_version` is omitted when the catalog entry has none.
    const shape = { context_pack_id: z.string(), params: z.string().optional(), context_pack_version: z.number().int().optional() };
    return tool(CONTEXT_PACK_TOOL_NAME, CONTEXT_PACK_TOOL_DESCRIPTION, shape, async (args) =>
      reply(
        await this.runtime.getContextPack(sessionId, { auth: user, ownerId }, args.context_pack_id ?? '', {
          params: args.params,
          version: args.context_pack_version,
          paramDefaults: opts.paramDefaults,
          timeoutMs: opts.timeoutMs ?? CONTEXT_PACK_TIMEOUT_MS,
        }),
      ),
    );
  }

  /** The recall and context-pack tools, for `mcpServer` or your own server. */
  defaultTools(sessionId?: string, ownerId?: string, { auth }: { auth?: PerCallAuth } = {}): Array<SdkMcpToolDefinition<any>> {
    return [this.makeContextRetrievalTool(sessionId, ownerId, { auth }), this.makeGetContextPackTool(sessionId, ownerId, { auth })];
  }

  /**
   * In-process MCP server with `defaultTools`, for `options.mcpServers[name]`.
   * The tools' wire names are `mcp__<name>__<tool>`.
   */
  mcpServer(sessionId?: string, ownerId?: string, { name = 'context', auth }: { name?: string; auth?: PerCallAuth } = {}): McpSdkServerConfigWithInstance {
    const server = createSdkMcpServer({ name, version: '1.0.0', tools: this.defaultTools(sessionId, ownerId, { auth }) });
    this.ownServers.add(server.instance);
    return server;
  }

  // ── Hooks ──

  /**
   * Hooks for automatic memory:
   * - UserPromptSubmit: context at conversation open ("auto" mode), plus the
   *   context-pack instruction and catalog, attached once per Claude
   *   conversation and again only if their text changes or after a compaction.
   * - Stop: ingest the turn from the transcript.
   * - PreCompact: re-attach the instruction and catalog on the next turn.
   *
   * `auth` is required; every callback resolves the owner and connection when
   * it fires. Lifecycle is lazy: the session is created on the first Stop.
   */
  hooks(sessionId: string | undefined, ownerId?: string, opts: HooksOptions = {}): Hooks {
    const user = this.runtime.bindAuth(opts.auth, sessionId, ownerId);
    const runtime = this.runtime;
    const call = { auth: user, ownerId };
    const formatter = opts.contextFormatter ?? defaultContextFormatter;
    const promptText = systemPromptText(opts.systemPrompt);
    const injectInstruction = opts.injectContextPackInstruction ?? true;
    const label = (sessionId ?? '').slice(0, 8);

    const onUserPromptSubmit: HookCallback = async (input) => {
      let resolved: Resolved;
      try {
        resolved = await runtime.resolve(sessionId, call);
        runtime.requireSession(resolved);
      } catch (error) {
        runtime.log.warn(`hooks.UserPromptSubmit has no connection [session=${label}]: ${describe(error)}`);
        return {};
      }
      const sid = resolved.sessionId!;
      // Independent reads, so they run at the same time.
      const [context, catalog] = await Promise.all([
        runtime.seedContext(resolved, formatter).catch((error: unknown) => {
          runtime.log.warn(`hooks.UserPromptSubmit context fetch failed [session=${label}]: ${describe(error)}`);
          return '';
        }),
        runtime.refreshCatalog(resolved, { instruction: injectInstruction }),
      ]);
      const parts: string[] = context ? [context] : [];
      const blocks: Array<[string, string]> = [];
      if (injectInstruction && catalog.allowedIds.size) {
        const instruction = await catalog.prompt.get(sid, resolved.conn.client);
        if (!catalog.prompt.presentIn(promptText, instruction)) blocks.push(['instruction', instruction]);
      }
      if (catalog.block) blocks.push(['catalog', catalog.block]);
      parts.push(...this.blocksToAttach(input.session_id, blocks));
      return parts.length ? { hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: parts.join('\n\n') } } : {};
    };

    const onStop: HookCallback = async (input) => {
      this.confirmAttached(input.session_id);
      try {
        const stop = input as StopInput;
        if (hasTranscript(stop)) {
          const resolved = await runtime.resolve(sessionId, call);
          const sid = runtime.requireSession(resolved);
          const records = this.turnRecords(sid, stop, resolved.owner);
          if (records.length) runtime.deliver(sid, records, resolved);
        }
      } catch (error) {
        runtime.log.warn(`hooks.Stop push failed [session=${label}]: ${describe(error)}`);
      }
      return {};
    };

    const onPreCompact: HookCallback = async (input) => {
      if (input.session_id) this.attached.delete(input.session_id);
      return {};
    };

    const ours: Hooks = {
      UserPromptSubmit: [{ matcher: '.*', hooks: [onUserPromptSubmit] }],
      Stop: [{ matcher: '.*', hooks: [onStop] }],
      PreCompact: [{ matcher: '.*', hooks: [onPreCompact] }],
    };
    const merged: Hooks = {};
    for (const [event, matchers] of Object.entries(opts.existingHooks ?? {}) as Array<[HookEvent, HookCallbackMatcher[]]>) {
      merged[event] = matchers.filter((m) => !this.ownMatchers.has(m));
    }
    for (const [event, matchers] of Object.entries(ours) as Array<[HookEvent, HookCallbackMatcher[]]>) {
      for (const m of matchers) this.ownMatchers.add(m);
      merged[event] = [...(merged[event] ?? []), ...matchers];
    }
    return merged;
  }

  /**
   * A copy of `options` with memory wired in: the memory MCP server under
   * `serverName` (a server of yours under that key is an error, never
   * replaced; one this adapter installed under another key is dropped), both
   * tools in `allowedTools`, and the hooks merged with yours. `systemPrompt` is
   * left as is: the context-pack instruction rides in the UserPromptSubmit
   * hook (`addSystemPromptGuidance: false` leaves it out). Re-applying is
   * idempotent.
   */
  applyTo(
    options: Options,
    sessionId?: string,
    ownerId?: string,
    { serverName = 'context', addSystemPromptGuidance = true, auth }: { serverName?: string; addSystemPromptGuidance?: boolean; auth?: PerCallAuth } = {},
  ): Options {
    const servers = { ...options.mcpServers };
    let allowed = [...(options.allowedTools ?? [])];
    // Reused options must not keep a previous user's server (and so their connection).
    for (const [key, config] of Object.entries(servers)) {
      if (key !== serverName && this.owns(config)) {
        delete servers[key];
        allowed = allowed.filter((t) => !t.startsWith(`mcp__${key}__`));
      }
    }
    const packWire = `mcp__${serverName}__${CONTEXT_PACK_TOOL_NAME}`;
    const recallWire = `mcp__${serverName}__${RECALL_TOOL_NAME}`;
    if (servers[serverName] && !allowed.includes(packWire)) {
      throw new Error(`applyTo would overwrite an existing MCP server keyed "${serverName}". Pass a different serverName so both survive.`);
    }
    servers[serverName] = this.mcpServer(sessionId, ownerId, { name: serverName, auth });
    for (const wire of [packWire, recallWire]) if (!allowed.includes(wire)) allowed.push(wire);
    return {
      ...options,
      mcpServers: servers,
      allowedTools: allowed,
      hooks: this.hooks(sessionId, ownerId, {
        existingHooks: options.hooks,
        injectContextPackInstruction: addSystemPromptGuidance,
        systemPrompt: options.systemPrompt,
        auth,
      }),
    };
  }

  // ── Internals ──

  private owns(config: unknown): boolean {
    const instance = (config as { instance?: unknown } | undefined)?.instance;
    return typeof instance === 'object' && instance !== null && this.ownServers.has(instance);
  }

  /**
   * The turn's records from the transcript lines added since the last read.
   * The transcript's assistant text is replaced by `last_assistant_message`
   * as the one agent_response (and a reasoning step with the same text is dropped).
   */
  private turnRecords(sessionId: string, input: StopInput, owner: string): AceRecord[] {
    const entries = this.parser.readIncremental(input.transcript_path!);
    const firstUuid = entries.find((e) => e.uuid)?.uuid as string | undefined;
    const interactionId = `turn-${sessionId}-${firstUuid ?? hex(12)}`;
    const records = this.transformer.transform(entries, sessionId, { ownerId: owner, interactionId }).filter((r) => r.event_type !== 'agent_response');
    const last = input.last_assistant_message ?? '';
    if (last) {
      let step = records.length - 1;
      while (step >= 0 && records[step]!.event_type !== 'agent_reasoning') step--;
      if (step >= 0 && String(records[step]!.variable?.OutputValueText ?? '').trim() === last.trim()) records.splice(step, 1);
      records.push({
        event_id: `msg-${hex(8)}`,
        session_id: sessionId,
        agent_id: this.agentId,
        event_type: 'agent_response',
        participant_id: this.agentId,
        content: last,
        category: 'Message',
        interaction_id: interactionId,
        timestamp: toAceTimestamp(new Date()),
      });
    }
    return records;
  }

  /**
   * The texts in `blocks` this Claude conversation hasn't seen. A block counts
   * as seen once the turn that carried it reached Stop; until then each turn
   * attaches it again. Without a conversation id every block is attached.
   */
  private blocksToAttach(conversationId: string | undefined, blocks: Array<[string, string]>): string[] {
    if (!conversationId) return blocks.map(([, text]) => text);
    let seen = this.attached.get(conversationId);
    if (seen) this.attached.delete(conversationId);
    else seen = new Map();
    this.attached.set(conversationId, seen);
    while (this.attached.size > MAX_TRACKED_CONVERSATIONS) this.attached.delete(this.attached.keys().next().value!);
    const out: string[] = [];
    for (const [name, text] of blocks) {
      const prior = seen.get(name);
      if (prior?.text === text && prior.confirmed) continue;
      seen.set(name, { text, confirmed: false });
      out.push(text);
    }
    return out;
  }

  /** The turn reached Stop: its attached blocks are in the conversation. */
  private confirmAttached(conversationId: string | undefined): void {
    for (const block of (conversationId && this.attached.get(conversationId)?.values()) || []) block.confirmed = true;
  }
}

/** A Stop input that names a transcript and a Claude conversation. */
function hasTranscript(input: StopInput | undefined): boolean {
  return !!input?.transcript_path && !!input.session_id;
}
