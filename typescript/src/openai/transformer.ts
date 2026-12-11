// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

/**
 * Convert OpenAI conversation entries into normalized records. Port of
 * adapters/openai/src/agentic_context_openai/transformer.py; both are pinned
 * to test/fixtures/openai_transformer.json.
 *
 * Accepts two wire formats, sniffed per entry:
 *
 * 1. Chat Completions messages: `{role: 'user' | 'assistant' | 'tool' | 'system', content, tool_calls?, tool_call_id?}`
 * 2. Responses API items: `{type: 'message' | 'function_call' | 'function_call_output' | 'reasoning', ...}`
 *
 * One entry can produce several records: an assistant turn with text and
 * `tool_calls` yields one `agent_reasoning` and one `tool_call` per call.
 * Assistant text sent with a tool call is an `agent_reasoning` Trace; only the
 * final reply is an `agent_response`. Event ids favour the native OpenAI id
 * (`call_id`, `id`) and fall back to `msg-<session>-<interaction|snap>-<idx>-<suffix>`.
 * The idx resets at every `transform()` call.
 */
import { toAceTimestamp, type AceRecord } from '../models.ts';
import { pyJsonDumps } from '../py-json.ts';

type Entry = Record<string, any>;

const SDK_PLACEHOLDER_ID = '__fake_id__';

/** A Responses item that calls a tool: `function_call`, a hosted `*_call`, or an `mcp_approval_request`. */
function isToolCallItem(entry: Entry): boolean {
  const kind = typeof entry.type === 'string' ? entry.type : '';
  return kind.endsWith('_call') || kind === 'mcp_approval_request';
}

/** True when `entries[i]` is an assistant message and the next non-reasoning entry is a Responses tool call. */
function precedesToolCall(entries: Entry[], i: number): boolean {
  if (entries[i]?.role !== 'assistant') return false;
  for (const entry of entries.slice(i + 1)) {
    if (entry?.type === 'reasoning') continue;
    return isToolCallItem(entry);
  }
  return false;
}

/** A trimmed id, or '' if absent or the SDK placeholder. */
function realId(value: unknown): string {
  if (!value) return '';
  const s = String(value);
  return s === SDK_PLACEHOLDER_ID ? '' : s;
}

/** Python `json.dumps` of a non-string tool payload. */
function dumps(value: unknown): string {
  return typeof value === 'string' ? value : pyJsonDumps(value);
}

/**
 * Converts OpenAI entries (Chat Completions messages or Responses items) to
 * records. One instance can serve many users: pass `ownerId` per call. Tool
 * names are remembered across calls by call id, so a `tool` reply (which
 * carries only `tool_call_id`) resolves the name of an earlier call.
 */
export class RecordTransformer {
  readonly agentId: string;
  readonly participantId: string;
  private readonly toolNames = new Map<string, string>();
  private fallbackIdx = 0;

  constructor(agentId: string, participantId = '') {
    this.agentId = agentId;
    this.participantId = participantId;
  }

  /** Next fallback idx after the last `transform()` call. */
  get fallbackCount(): number {
    return this.fallbackIdx;
  }

  /**
   * Normalize `entries` to records in chronological order. `interactionId`
   * groups one turn; `fallbackOffset` is the first fallback idx (for a turn
   * transformed in several slices).
   */
  transform(
    entries: Entry[],
    sessionId: string,
    opts: { ownerId?: string; interactionId?: string; fallbackOffset?: number } = {},
  ): AceRecord[] {
    const participant = opts.ownerId || this.participantId;
    this.fallbackIdx = opts.fallbackOffset ?? 0;
    const records: AceRecord[] = [];
    entries.forEach((entry, i) => {
      records.push(...this.transformEntry(entry, sessionId, participant, opts.interactionId, precedesToolCall(entries, i)));
    });
    return records;
  }

  private transformEntry(entry: Entry, sessionId: string, participant: string, interactionId: string | undefined, toolStep: boolean): AceRecord[] {
    switch (entry?.type) {
      case 'function_call':
        return this.functionCall(entry, sessionId, interactionId);
      case 'function_call_output':
        return this.functionCallOutput(entry, sessionId, interactionId);
      case 'reasoning':
        return this.reasoning(entry, sessionId, interactionId);
      default:
        // `type: 'message'` has the same payload as a Chat Completions message.
        return this.roleMessage(entry ?? {}, sessionId, participant, interactionId, toolStep);
    }
  }

  private roleMessage(entry: Entry, sessionId: string, participant: string, interactionId: string | undefined, toolStep: boolean): AceRecord[] {
    const role = entry.role ?? '';
    if (role === 'user') return this.user(entry, sessionId, participant, interactionId);
    if (role === 'assistant') return this.assistant(entry, sessionId, interactionId, toolStep);
    if (role === 'tool') return this.toolReply(entry, sessionId, interactionId);
    // system / developer: prompt scaffolding, not transcript events.
    return [];
  }

  private user(entry: Entry, sessionId: string, participant: string, interactionId: string | undefined): AceRecord[] {
    const text = extractText(entry.content);
    if (!text) return [];
    return [
      this.record({
        event_id: this.eventId(entry, sessionId, 'u', interactionId),
        session_id: sessionId,
        event_type: 'user_message',
        participant_id: participant,
        content: text,
        timestamp: entry.timestamp,
        category: 'Message',
        interaction_id: interactionId,
      }),
    ];
  }

  private assistant(entry: Entry, sessionId: string, interactionId: string | undefined, toolStep: boolean): AceRecord[] {
    const records: AceRecord[] = [];
    const text = extractText(entry.content);
    if (text) {
      const reasoning = toolStep || (Array.isArray(entry.tool_calls) ? entry.tool_calls.length > 0 : !!entry.tool_calls);
      records.push(
        this.record({
          event_id: this.eventId(entry, sessionId, 'a', interactionId),
          session_id: sessionId,
          event_type: reasoning ? 'agent_reasoning' : 'agent_response',
          participant_id: this.agentId,
          content: reasoning ? null : text,
          timestamp: entry.timestamp,
          category: reasoning ? 'Trace' : 'Message',
          variable: reasoning ? { OutputValueText: text } : null,
          interaction_id: interactionId,
        }),
      );
    }
    for (const call of (entry.tool_calls as Entry[] | undefined) ?? []) {
      const callId = realId(call?.id);
      const fn = call?.function ?? {};
      const toolName = fn.name || '';
      const args = fn.arguments || '';
      if (callId) this.toolNames.set(callId, toolName);
      records.push(
        this.record({
          event_id: callId || this.fallbackId(sessionId, 'tc', interactionId),
          session_id: sessionId,
          event_type: 'tool_call',
          participant_id: this.agentId,
          content: null,
          timestamp: entry.timestamp,
          category: 'Trace',
          variable: { Name: toolName, InputValueText: dumps(args) },
          interaction_id: interactionId,
        }),
      );
    }
    return records;
  }

  private toolReply(entry: Entry, sessionId: string, interactionId: string | undefined): AceRecord[] {
    const callId = realId(entry.tool_call_id);
    return [
      this.record({
        event_id: callId ? `${callId}-out` : this.fallbackId(sessionId, 'to', interactionId),
        session_id: sessionId,
        event_type: 'tool_result',
        participant_id: this.agentId,
        content: null,
        timestamp: entry.timestamp,
        category: 'Trace',
        variable: { Name: this.toolNames.get(callId) ?? '', OutputValueText: extractText(entry.content) },
        interaction_id: interactionId,
      }),
    ];
  }

  private functionCall(entry: Entry, sessionId: string, interactionId: string | undefined): AceRecord[] {
    const callId = realId(entry.call_id) || realId(entry.id);
    const toolName = entry.name || '';
    const args = entry.arguments || '';
    if (callId) this.toolNames.set(callId, toolName);
    return [
      this.record({
        event_id: callId || this.fallbackId(sessionId, 'fc', interactionId),
        session_id: sessionId,
        event_type: 'tool_call',
        participant_id: this.agentId,
        content: null,
        timestamp: entry.timestamp,
        category: 'Trace',
        variable: { Name: toolName, InputValueText: dumps(args) },
        interaction_id: interactionId,
      }),
    ];
  }

  private functionCallOutput(entry: Entry, sessionId: string, interactionId: string | undefined): AceRecord[] {
    const callId = realId(entry.call_id);
    return [
      this.record({
        event_id: callId ? `${callId}-out` : this.fallbackId(sessionId, 'fco', interactionId),
        session_id: sessionId,
        event_type: 'tool_result',
        participant_id: this.agentId,
        content: null,
        timestamp: entry.timestamp,
        category: 'Trace',
        variable: { Name: this.toolNames.get(callId) ?? '', OutputValueText: dumps(entry.output ?? '') },
        interaction_id: interactionId,
      }),
    ];
  }

  /** Reasoning items: legacy `content` string, or a `summary` list of `summary_text` parts. */
  private reasoning(entry: Entry, sessionId: string, interactionId: string | undefined): AceRecord[] {
    const text = extractText(entry.content || entry.summary);
    if (!text) return [];
    return [
      this.record({
        event_id: this.eventId(entry, sessionId, 'r', interactionId),
        session_id: sessionId,
        event_type: 'agent_reasoning',
        participant_id: this.agentId,
        content: null,
        timestamp: entry.timestamp,
        category: 'Trace',
        variable: { OutputValueText: text },
        interaction_id: interactionId,
      }),
    ];
  }

  /** The native OpenAI id, else a composed fallback. */
  private eventId(entry: Entry, sessionId: string, suffix: string, interactionId: string | undefined): string {
    return realId(entry.id) || this.fallbackId(sessionId, suffix, interactionId);
  }

  private fallbackId(sessionId: string, suffix: string, interactionId: string | undefined): string {
    const idx = this.fallbackIdx++;
    return `msg-${sessionId}-${interactionId || 'snap'}-${idx}-${suffix}`;
  }

  private record(r: Omit<AceRecord, 'agent_id' | 'timestamp'> & { timestamp: unknown }): AceRecord {
    const out: AceRecord = { ...r, agent_id: this.agentId, timestamp: parseTimestamp(r.timestamp) };
    if (out.interaction_id === undefined) out.interaction_id = null;
    return out;
  }
}

/** Text out of OpenAI's content shapes: a string, or the text parts of a list. */
export function extractText(content: unknown): string {
  if (content == null) return '';
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const part of content) {
    if (!part || typeof part !== 'object' || Array.isArray(part)) continue;
    const type = (part as Entry).type;
    if (type === 'text' || type === 'input_text' || type === 'output_text' || type === 'summary_text') parts.push((part as Entry).text || '');
    else if (type === 'refusal') parts.push((part as Entry).refusal || '');
  }
  return parts.join('');
}

/** An ISO timestamp as the wire format; now (UTC) for anything unusable. */
function parseTimestamp(ts: unknown): string {
  if (!ts) return toAceTimestamp(new Date());
  if (ts instanceof Date) return toAceTimestamp(ts);
  try {
    return toAceTimestamp(String(ts));
  } catch {
    return toAceTimestamp(new Date());
  }
}
