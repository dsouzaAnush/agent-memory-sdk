// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

/**
 * OpenAI Codex adapter: `@openai/codex-sdk` threads and `codex exec --json` turns.
 * TypeScript only: the Python SDK has no counterpart.
 *
 * Codex reports each turn as thread events (`thread.started`,
 * `item.completed`, `turn.completed`, ...). The SDK and the CLI emit the same
 * events, so one mapping covers both:
 *
 *   const ace = new CodexAdapter({ agentId: 'support-bot' });
 *   const thread = new Codex().startThread();
 *   const turn = await ace.run(thread, 'Why does the build fail?', { auth }); // the end user's auth
 *
 * `run()` adds context to a conversation's first prompt, runs the turn, and
 * ingests it when it finishes (one POST per turn). With your own loop or the CLI:
 *
 *   const prompt = await ace.promptWithContext(sessionId, userPrompt, { auth });
 *   const events = stdout.split('\n').filter(Boolean).map((l) => JSON.parse(l));
 *   await ace.ingestTurn(userPrompt, events, { sessionId, auth });
 *
 * The session id is the one you pass, else the Codex thread id. Codex does not
 * echo the prompt, so pass the user's own words. Item ids restart at `item_0`
 * every turn, so record ids hash the session, prompt and items: the same turn
 * always gets the same ids (pinned by test/fixtures/frameworks/codex_turns.json),
 * so it is never delivered twice.
 */
import { createHash } from 'node:crypto';
import type { Input, RunResult as Turn, Thread, TurnOptions } from '@openai/codex-sdk';
import { field, toText } from '../mappers/responses-items.ts';
import type { AceRecord } from '../models.ts';
import { pyJsonDumps } from '../py-json.ts';
import { RuntimeAdapter, defaultContextFormatter, type AdapterOptions, type CallOptions } from '../runtime.ts';

type Obj = Record<string, any>;
/** A turn's thread events, its items, or the SDK `Turn` itself. */
export type CodexTurnSource = Turn | ReadonlyArray<unknown>;

const EVENT_PREFIXES = ['thread.', 'turn.', 'item.'];

const plain = (value: unknown): Obj => (typeof value === 'string' ? JSON.parse(value) : (value as Obj));

/** `[threadId, final items in order]`; later states of an item replace earlier ones. */
function normalize(source: CodexTurnSource | undefined): [string | undefined, Obj[]] {
  const list: ReadonlyArray<unknown> = Array.isArray(source) ? source : ((source as Turn | undefined)?.items ?? []);
  let threadId: string | undefined;
  const items = new Map<string, Obj>();
  for (const raw of list) {
    let node = plain(raw);
    const kind = String(node?.type ?? '');
    if (EVENT_PREFIXES.some((p) => kind.startsWith(p))) {
      if (kind === 'thread.started') threadId = node.thread_id || threadId;
      if (!kind.startsWith('item.') || !node.item || typeof node.item !== 'object') continue;
      node = node.item;
    }
    items.set(String(node.id || `item_${items.size}`), node);
  }
  return [threadId, [...items.values()]];
}

function promptText(prompt: Input | undefined): string {
  if (typeof prompt === 'string') return prompt;
  return (prompt ?? [])
    .map((part) => plain(part))
    .filter((part) => part.type === 'text')
    .map((part) => part.text || '')
    .filter(Boolean)
    .join('\n\n');
}

function withContext(context: string, prompt: Input): Input {
  if (!context) return prompt;
  return typeof prompt === 'string' ? `${context}\n\n${prompt}` : [{ type: 'text', text: context }, ...prompt];
}

function mcpResult(item: Obj): string | undefined {
  if (item.error) return `Error: ${field(item.error, 'message') || toText(item.error)}`;
  if (item.result == null) return undefined;
  const blocks: Obj[] = field(item.result, 'content') || [];
  if (blocks.length && blocks.every((b) => field(b, 'type') === 'text')) return blocks.map((b) => field(b, 'text') || '').join('\n');
  const structured = field(item.result, 'structured_content');
  return toText(structured !== undefined ? structured : blocks);
}

/** `[name, input, output]` of a tool-like item; undefined for other items. */
function toolOf(item: Obj): [string, string, string | undefined] | undefined {
  switch (item.type) {
    case 'command_execution': {
      let output: string | undefined = item.aggregated_output ?? undefined;
      if (item.exit_code != null && item.exit_code !== 0) output = `${output || ''}\n[exit code ${item.exit_code}]`.replace(/^\n+/, '');
      return ['shell', toText({ command: item.command || '' }), output];
    }
    case 'mcp_tool_call':
      return [`${item.server || 'mcp'}.${item.tool || ''}`, toText(item.arguments ?? {}), mcpResult(item)];
    case 'file_change': {
      const changes = (item.changes || []).map((c: Obj) => ({ path: field(c, 'path') ?? null, kind: field(c, 'kind') ?? null }));
      return ['apply_patch', toText({ changes }), item.status ?? undefined];
    }
    case 'web_search':
      return ['web_search', toText({ query: item.query || '' }), undefined];
    default:
      return undefined;
  }
}

export interface RecordsFromTurnOptions {
  agentId: string;
  sessionId?: string;
  ownerId?: string;
  startedAt?: Date;
}

/**
 * Pure mapping of one Codex turn to records, in order: the user prompt, then
 * agent messages, reasoning, shell commands, MCP tool calls, file changes and
 * web searches. To-do lists and error items are skipped. Participants are the
 * plain `ownerId` (`default` without one) and `agentId`.
 */
export function recordsFromTurn(prompt: Input, events: CodexTurnSource, opts: RecordsFromTurnOptions): AceRecord[] {
  const [threadId, items] = normalize(events);
  const sid = opts.sessionId || threadId;
  if (!sid) throw new Error('no session id: pass sessionId, or events that include thread.started');
  const text = promptText(prompt);
  const turn = createHash('sha256')
    .update([sid, text, pyJsonDumps(items, { sortKeys: true })].join('\x1f'), 'utf8')
    .digest('hex')
    .slice(0, 16);
  const owner = opts.ownerId || 'default';
  const at = (opts.startedAt ?? new Date()).getTime();
  const records: AceRecord[] = [];
  const add = (suffix: string, event_type: AceRecord['event_type'], fields: Partial<AceRecord>) =>
    records.push({
      event_id: `codex-${turn}-${suffix}`,
      session_id: sid,
      agent_id: opts.agentId,
      event_type,
      interaction_id: `turn-${turn.slice(0, 12)}`,
      timestamp: new Date(at + records.length),
      ...fields,
    });

  if (text) add('user', 'user_message', { participant_id: owner, content: text });
  for (const item of items) {
    const id = String(item.id ?? 'None');
    if (item.type === 'agent_message' && item.text) {
      add(id, 'agent_response', { participant_id: opts.agentId, content: item.text });
    } else if (item.type === 'reasoning' && item.text) {
      add(id, 'agent_reasoning', { participant_id: opts.agentId, category: 'Trace', variable: { OutputValueText: item.text } });
    } else {
      const tool = toolOf(item);
      if (!tool) continue;
      const [name, input, output] = tool;
      add(id, 'tool_call', { participant_id: opts.agentId, category: 'Trace', variable: { Name: name, InputValueText: input } });
      if (output !== undefined) {
        add(`${id}-result`, 'tool_result', { participant_id: opts.agentId, category: 'Trace', variable: { Name: name, OutputValueText: output } });
      }
    }
  }
  return records;
}

interface TurnScope extends CallOptions {
  sessionId?: string;
}

/** OpenAI Codex adapter: one instance per agent, many threads. */
export class CodexAdapter extends RuntimeAdapter {
  constructor(opts: AdapterOptions) {
    super('CodexAdapter', 'Codex', opts);
  }

  /** Map one turn; `ownerId` is the end user's participant id (default "default"). */
  recordsFromTurn(prompt: Input, events: CodexTurnSource, { sessionId, ownerId }: { sessionId?: string; ownerId?: string } = {}): AceRecord[] {
    return recordsFromTurn(prompt, events, { agentId: this.agentId, sessionId: sessionId || normalize(events)[0], ownerId });
  }

  /** `prompt` with context prepended on the conversation's first turn in "auto" mode (Codex keeps the thread). */
  async promptWithContext(sessionId: string, prompt: Input, call: CallOptions): Promise<Input> {
    return withContext(await this.runtime.seedContext(await this.runtime.resolve(sessionId, call, false)), prompt);
  }

  /** Map and ingest one finished turn for `auth`'s end user (non-blocking delivery). Never throws. Resolves to the turn's records. */
  ingestTurn(prompt: Input, events: CodexTurnSource, { sessionId, ...call }: TurnScope): Promise<AceRecord[]> {
    const [threadId, items] = normalize(events);
    const sid = sessionId || threadId || '';
    return this.runtime.track(
      this.runtime.ingestTurn(sid, (owner) => this.recordsFromTurn(prompt, items, { sessionId: sid || undefined, ownerId: owner }), call),
    );
  }

  /**
   * Run one turn on a Codex `Thread` with context, ingest it, and return the
   * SDK's `Turn`. A new thread has no id until its first turn starts, so its
   * first-turn context is read before the run and the slot claimed after.
   */
  async run(thread: Thread, prompt: Input, { sessionId, turnOptions, ...call }: TurnScope & { turnOptions?: TurnOptions }): Promise<Turn> {
    let sid = sessionId || thread.id || undefined;
    let fullPrompt: Input;
    if (sid) {
      fullPrompt = await this.promptWithContext(sid, prompt, call);
    } else {
      const context = this.contextMode === 'auto' ? await this.runtime.read(await this.runtime.resolve(`codex-new-${Date.now()}`, call, false)) : undefined;
      fullPrompt = withContext(context ? defaultContextFormatter(context) : '', prompt);
    }
    const turn = await thread.run(fullPrompt, turnOptions);
    if (!sid && thread.id) {
      sid = thread.id;
      this.runtime.shouldSeed(sid); // this turn was the thread's first: claim the slot
    }
    await this.ingestTurn(prompt, turn.items, { ...call, sessionId: sid });
    return turn;
  }
}

export { pyJsonDumps };
