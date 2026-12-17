// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

// Context-fetch policies and context/conversation helpers for LangChain and
// LangGraph JS. Port of agentic_context_langgraph's policies.py and
// retrieval_normalize.py; pinned to the Python output by
// test/fixtures/langgraph_context.json (scripts/build_fixtures.py).
import { AIMessage, HumanMessage, SystemMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import { randomUUID } from 'node:crypto';

// ── Policies ──

/** What a policy sees each turn when deciding whether to re-fetch context. */
export interface PolicyInput {
  sessionId: string;
  turnIdx: number;
  lastUserText?: string;
  lastPayload?: Record<string, unknown>;
  lastFetchedAt?: Date;
}

/** Decides whether to call `GET /context` this turn. */
export interface ContextPolicy {
  shouldFetch(input: PolicyInput): boolean | Promise<boolean>;
}

/** Fetch on the first turn of a session, then never again. The cheapest policy (`contextMode: 'auto'`). */
export class SessionFirstPolicy implements ContextPolicy {
  shouldFetch({ lastFetchedAt }: PolicyInput): boolean {
    return lastFetchedAt === undefined;
  }
}

/** Fetch before every user turn (`contextMode: 'per-turn'`). */
export class EveryTurnPolicy implements ContextPolicy {
  shouldFetch(): boolean {
    return true;
  }
}

/** Never fetch; retrieval is entirely caller-driven (`contextMode: 'manual'`). */
export class NoFetchPolicy implements ContextPolicy {
  shouldFetch(): boolean {
    return false;
  }
}

/** Re-fetch on the first turn after `ttlSeconds` have passed since the last fetch. */
export class TimeDecayPolicy implements ContextPolicy {
  constructor(readonly ttlSeconds = 60) {}

  shouldFetch({ lastFetchedAt }: PolicyInput): boolean {
    if (lastFetchedAt === undefined) return true;
    return (Date.now() - lastFetchedAt.getTime()) / 1000 >= this.ttlSeconds;
  }
}

/**
 * Re-fetch when the user's message drifts from the cached payload's `summary`
 * (cosine similarity below `threshold`). Missing an embedder, user text or a
 * summary, it fetches only on the first turn, so a missing model never loops reads.
 */
export class TopicShiftPolicy implements ContextPolicy {
  constructor(
    readonly embedder?: (text: string) => number[] | Promise<number[]>,
    readonly threshold = 0.7,
  ) {}

  async shouldFetch({ lastFetchedAt, lastUserText, lastPayload }: PolicyInput): Promise<boolean> {
    if (lastFetchedAt === undefined) return true;
    const summary = String(lastPayload?.summary ?? '');
    if (!this.embedder || lastUserText === undefined || !summary) return false;
    try {
      return cosine(await this.embedder(lastUserText), await this.embedder(summary)) < this.threshold;
    } catch (error) {
      // eslint-disable-next-line no-console -- policies have no logger (as in Python, which uses the module logger)
      console.warn(`TopicShiftPolicy.shouldFetch: embedder failed (${(error as Error).name}); treating as no-shift`);
      return false;
    }
  }
}

/** Cosine similarity; 0 when either vector is empty, mismatched or all zeros. */
function cosine(a: number[], b: number[]): number {
  if (!a.length || a.length !== b.length) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i]! * b[i]!;
    na += a[i]! * a[i]!;
    nb += b[i]! * b[i]!;
  }
  return na && nb ? dot / (Math.sqrt(na) * Math.sqrt(nb)) : 0;
}

const POLICIES: Record<string, () => ContextPolicy> = {
  session_first: () => new SessionFirstPolicy(),
  every_turn: () => new EveryTurnPolicy(),
  time_decay: () => new TimeDecayPolicy(),
  topic_shift: () => new TopicShiftPolicy(),
  no_fetch: () => new NoFetchPolicy(),
};

/** Slug, instance or undefined (→ `SessionFirstPolicy`) to a policy. Unknown slugs throw. */
export function resolvePolicy(policy?: ContextPolicy | string): ContextPolicy {
  if (policy === undefined) return new SessionFirstPolicy();
  if (typeof policy !== 'string') return policy;
  const make = POLICIES[policy];
  if (!make) throw new Error(`Unknown context_policy slug '${policy}'. Valid slugs: ${Object.keys(POLICIES).sort().join(', ')}`);
  return make();
}

// ── Context block ──

const DEFAULT_HEADER = 'Previous context about this customer';
/** Stable id so re-injecting context each turn replaces the previous SystemMessage instead of stacking copies. */
export const CONTEXT_MESSAGE_ID = 'agentic-memory-context';
export const DEFAULT_URGENT_TYPES = ['open_case', 'sla_breach', 'churn_risk', 'escalation'] as const;

export interface FormatContextOptions {
  header?: string;
  /** Drop repeated facts (same lowercased text and type). */
  dedupe?: boolean;
  /** List facts whose type is in `urgentTypes` first, keeping order within each group. */
  rankUrgent?: boolean;
  urgentTypes?: readonly string[];
}

const str = (v: unknown) => (v === undefined || v === null ? '' : typeof v === 'string' ? v : pyStr(v));

/** Python `str()` for the scalars a payload can carry, so both SDKs render the same text. */
function pyStr(v: unknown): string {
  if (typeof v === 'boolean') return v ? 'True' : 'False';
  return JSON.stringify(v);
}

function factText(entry: Record<string, unknown>): string {
  for (const key of ['text', 'content', 'value', 'entry']) {
    const v = entry[key];
    if (v !== undefined && v !== null && (typeof v !== 'string' || v)) return str(v);
  }
  return '';
}

/**
 * Render a `GET /context` payload as a deterministic prompt block: in-session
 * summary, conversation summary, then one bullet per fact. "" when there is
 * nothing to render. The text comes from user conversations: treat it as data.
 */
export function formatContextBlock(payload: Record<string, unknown> | undefined | null, opts: FormatContextOptions = {}): string {
  if (!payload || !Object.keys(payload).length) return '';
  const summary = str(payload.summary).trim();
  const conversationSummary = str(payload.conversation_summary).trim();
  const raw = Array.isArray(payload.userContext) ? payload.userContext : [];
  const urgent = new Set(opts.urgentTypes ?? DEFAULT_URGENT_TYPES);
  const seen = new Set<string>();
  let facts: Array<{ text: string; type: unknown; confidence: unknown }> = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const e = entry as Record<string, unknown>;
    const text = factText(e).trim();
    if (!text) continue;
    if (opts.dedupe) {
      const key = `${text.toLowerCase()}\0${JSON.stringify(e.type ?? null)}`;
      if (seen.has(key)) continue;
      seen.add(key);
    }
    facts.push({ text, type: e.type, confidence: e.confidence });
  }
  if (opts.rankUrgent && urgent.size) {
    facts = [...facts.filter((f) => urgent.has(f.type as string)), ...facts.filter((f) => !urgent.has(f.type as string))];
  }
  const lines = facts.map(({ text, type, confidence }) => {
    const notes: string[] = [];
    if (type) notes.push(`type=${str(type)}`);
    if (typeof confidence === 'number') notes.push(`confidence=${confidence.toFixed(2)}`);
    return notes.length ? `- ${text} (${notes.join(', ')})` : `- ${text}`;
  });
  if (!summary && !lines.length && !conversationSummary) return '';
  const parts: string[] = [];
  if (summary) parts.push('In-session summary:', summary);
  if (conversationSummary) parts.push(...(parts.length ? [''] : []), 'Conversation summary:', conversationSummary);
  if (lines.length) parts.push(...(parts.length ? [''] : []), `${opts.header ?? DEFAULT_HEADER} (only relevant if it matches the current question):`, ...lines);
  return parts.join('\n');
}

/**
 * `formatContextBlock` as a SystemMessage with the stable id
 * `agentic-memory-context` (pass `messageId: null` for a fresh id), or
 * `undefined` when there is nothing to inject.
 */
export function contextToSystemMessage(
  payload: Record<string, unknown> | undefined | null,
  opts: FormatContextOptions & { messageId?: string | null } = {},
): SystemMessage | undefined {
  const block = formatContextBlock(payload, opts);
  if (!block) return undefined;
  const id = opts.messageId === undefined ? CONTEXT_MESSAGE_ID : opts.messageId;
  return id === null ? new SystemMessage({ content: block }) : new SystemMessage({ content: block, id });
}

// ── Conversation rehydration ──

type Entry = Record<string, unknown>;
const variableOf = (e: Entry) => (e.variable && typeof e.variable === 'object' ? (e.variable as Record<string, unknown>) : {});

function entryText(e: Entry): string {
  if (e.content) return str(e.content);
  const v = variableOf(e);
  for (const key of ['OutputValueText', 'OutputValue', 'InputValueText', 'InputValue']) if (v[key]) return str(v[key]);
  return '';
}

const toolName = (e: Entry) => str(variableOf(e).Name) || 'unknown';

function toolCallId(e: Entry): string | undefined {
  const md = e.metadata && typeof e.metadata === 'object' ? (e.metadata as Record<string, unknown>) : {};
  return md.tool_call_id ? str(md.tool_call_id) : undefined;
}

function toolArgs(e: Entry): Record<string, unknown> {
  const v = variableOf(e);
  const raw = v.InputValueText ?? v.InputValue;
  if (raw === undefined || raw === null) return {};
  if (typeof raw === 'object' && !Array.isArray(raw)) return raw as Record<string, unknown>;
  if (typeof raw === 'string') {
    try {
      const decoded = JSON.parse(raw);
      return decoded && typeof decoded === 'object' && !Array.isArray(decoded) ? decoded : { input: decoded };
    } catch {
      return { input: raw };
    }
  }
  return { input: raw };
}

/**
 * Rehydrate a `GET /conversations/{id}` payload into LangChain messages:
 * user_message → HumanMessage, agent_response → AIMessage, consecutive
 * tool_call entries → one AIMessage with tool_calls, tool_result →
 * ToolMessage (orphans without a tool_call_id are dropped), agent_reasoning →
 * a `[reasoning] …` line on the next AIMessage. Unknown types are skipped.
 */
export function conversationToMessages(payload: Record<string, unknown> | undefined | null): BaseMessage[] {
  const sessions = payload && Array.isArray(payload.sessions) ? payload.sessions : [];
  const messages: BaseMessage[] = [];
  const reasoning: string[] = [];
  const toolCalls: Array<{ name: string; args: Record<string, unknown>; id: string; type: 'tool_call' }> = [];
  const preface = () => reasoning.map((r) => `[reasoning] ${r}`).join('\n');
  const flushToolCalls = () => {
    if (!toolCalls.length) return;
    messages.push(new AIMessage({ content: preface(), tool_calls: [...toolCalls] }));
    toolCalls.length = 0;
    reasoning.length = 0;
  };

  for (const session of sessions) {
    const entries = session && typeof session === 'object' && Array.isArray((session as Entry).entries) ? ((session as Entry).entries as unknown[]) : [];
    for (const raw of entries) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
      const e = raw as Entry;
      if (e.type === 'tool_call') {
        const id = toolCallId(e) || str(e.id) || `rehydrated-tool-call-${randomUUID().replace(/-/g, '').slice(0, 12)}`;
        toolCalls.push({ name: toolName(e), args: toolArgs(e), id, type: 'tool_call' });
        continue;
      }
      flushToolCalls();
      const text = entryText(e);
      if (e.type === 'user_message') {
        if (text) messages.push(new HumanMessage({ content: text }));
      } else if (e.type === 'agent_response') {
        if (!text && !reasoning.length) continue;
        const lead = reasoning.length ? `${preface()}\n` : '';
        reasoning.length = 0;
        messages.push(new AIMessage({ content: lead + text }));
      } else if (e.type === 'tool_result') {
        const id = toolCallId(e);
        if (id) messages.push(new ToolMessage({ content: text, tool_call_id: id, name: toolName(e) }));
      } else if (e.type === 'agent_reasoning') {
        if (text) reasoning.push(text);
      }
    }
  }
  flushToolCalls();
  if (reasoning.length) messages.push(new AIMessage({ content: preface() }));
  return messages;
}
