// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

/**
 * Convert Claude transcript entries into normalized records. Port of
 * adapters/claude/src/agentic_context_claude/transformer.py; both are pinned
 * to test/fixtures/claude_transformer.json.
 *
 * One JSONL entry can produce several records:
 * - an assistant entry with [text, tool_use] blocks yields an agent_reasoning
 *   Trace (the text: the agent thinking before it acts) and a tool_call
 * - a user entry with [tool_result, tool_result] yields one tool_result each
 */
import { toAceTimestamp, type AceRecord } from '../models.ts';
import { pyJsonDumps } from '../py-json.ts';

type Entry = Record<string, any>;

/** SDK-internal tools that are not part of the conversation. */
const FILTERED_TOOLS = new Set(['ToolSearch']);

/**
 * Converts Claude transcript entries to records:
 * - text → Message (user_message or agent_response); assistant text sent with
 *   a tool call (same model message) → Trace (agent_reasoning)
 * - tool_use → Trace (tool_call)
 * - tool_result → Trace (tool_result)
 * - thinking → Trace (agent_reasoning)
 */
export class RecordTransformer {
  readonly agentId: string;
  /** Fallback owner, used only when `transform()` gets no `ownerId`. */
  readonly participantId: string;
  /** Tool name by tool_use id, across entries, so a tool_result resolves it. */
  private readonly toolNames = new Map<string, string>();

  constructor(agentId: string, participantId = '') {
    this.agentId = agentId;
    this.participantId = participantId;
  }

  /**
   * Transform all entries, preserving order. `ownerId` is stamped on user
   * messages (pass it per call in a multi-user process); `interactionId` on
   * every record, so Beacon groups one turn's entries.
   */
  transform(entries: Entry[], sessionId: string, opts: { ownerId?: string; interactionId?: string } = {}): AceRecord[] {
    const participant = opts.ownerId || this.participantId;
    const steps = toolSteps(entries);
    const records = entries.flatMap((entry, i) => this.transformEntry(entry, sessionId, participant, steps[i]!));
    if (opts.interactionId !== undefined) for (const r of records) r.interaction_id = opts.interactionId;
    return records;
  }

  /** One JSONL line: `{type: 'user' | 'assistant', uuid, timestamp, message: {role, content}}`. */
  private transformEntry(entry: Entry, sessionId: string, participant: string, toolStep: boolean): AceRecord[] {
    const records: AceRecord[] = [];
    const content = entry.message?.content ?? '';
    const uuid: string = entry.uuid ?? '';
    const ts = entry.timestamp ?? '';
    const type = entry.type ?? '';
    const add = (r: Omit<AceRecord, 'session_id' | 'agent_id' | 'timestamp' | 'interaction_id'>) =>
      records.push({
        category: 'Message',
        content: null,
        variable: null,
        ...r,
        session_id: sessionId,
        agent_id: this.agentId,
        timestamp: parseTimestamp(ts),
        interaction_id: null,
      });

    // String content: a simple user message.
    if (typeof content === 'string') {
      if (type === 'user') add({ event_id: uuid, event_type: 'user_message', participant_id: participant, content });
      return records;
    }

    (content as Entry[]).forEach((block, i) => {
      const blockType = block?.type ?? '';
      const indexed = i ? `${uuid}-${i}` : uuid;
      if (blockType === 'text' && type === 'assistant' && toolStep) {
        add({
          event_id: indexed,
          event_type: 'agent_reasoning',
          participant_id: this.agentId,
          category: 'Trace',
          variable: { OutputValueText: block.text ?? '' },
        });
      } else if (blockType === 'text' && type === 'assistant') {
        add({ event_id: uuid, event_type: 'agent_response', participant_id: this.agentId, content: block.text ?? '' });
      } else if (blockType === 'text' && type === 'user') {
        // Block-list user turns (multimodal input); the index keeps several text blocks distinct.
        add({ event_id: indexed, event_type: 'user_message', participant_id: participant, content: block.text ?? '' });
      } else if (blockType === 'tool_use') {
        const name: string = block.name ?? '';
        const id: string = block.id ?? '';
        if (FILTERED_TOOLS.has(name)) return;
        this.toolNames.set(id, name);
        add({
          event_id: id || uuid,
          event_type: 'tool_call',
          participant_id: this.agentId,
          category: 'Trace',
          variable: { Name: name, InputValueText: pyJsonDumps(block.input ?? {}) },
        });
      } else if (blockType === 'tool_result') {
        const toolUseId: string = block.tool_use_id ?? '';
        let result = block.content ?? '';
        if (Array.isArray(result)) {
          result = result
            .filter((b: Entry) => b?.type === 'text')
            .map((b: Entry) => b.text ?? '')
            .join(' ');
        }
        add({
          event_id: `${uuid}-${toolUseId}`,
          event_type: 'tool_result',
          participant_id: this.agentId,
          category: 'Trace',
          // Name on tool_result matches the tool_call (Beacon convention).
          variable: { Name: this.toolNames.get(toolUseId) ?? '', OutputValueText: typeof result === 'string' ? result : pyJsonDumps(result) },
        });
      } else if (blockType === 'thinking') {
        add({
          event_id: `${uuid}-thinking`,
          event_type: 'agent_reasoning',
          participant_id: this.agentId,
          category: 'Trace',
          variable: { OutputValueText: block.thinking ?? '' },
        });
      }
    });
    return records;
  }
}

/**
 * Per entry: does its model message also call a tool? Claude Code writes each
 * content block of one model message as its own entry, sharing `message.id`;
 * text whose message also calls a tool is the agent working before it acts,
 * not its reply. An entry without an id belongs to the run of assistant
 * entries up to the next non-assistant one.
 */
function toolSteps(entries: Entry[]): boolean[] {
  const uses = entries.map((e) => e?.type === 'assistant' && hasToolUse(e));
  const ids: unknown[] = entries.map((e) => e?.message?.id);
  const toolIds = new Set(ids.filter((id, i) => id && uses[i]));
  return entries.map((entry, i) => {
    if (entry?.type !== 'assistant') return false;
    if (uses[i] || (ids[i] && toolIds.has(ids[i]))) return true;
    if (ids[i]) return false;
    // An id-less assistant entry after this one, before any other entry, calls a tool.
    for (let j = i + 1; j < entries.length; j++) {
      if (entries[j]?.type !== 'assistant' || ids[j]) return false;
      if (uses[j]) return true;
    }
    return false;
  });
}

function hasToolUse(entry: Entry): boolean {
  const content = entry.message?.content;
  return Array.isArray(content) && content.some((b) => b && typeof b === 'object' && b.type === 'tool_use');
}

/** An ISO timestamp as the wire format; now (UTC) for anything unusable. */
function parseTimestamp(ts: unknown): string {
  if (!ts) return toAceTimestamp(new Date());
  try {
    return toAceTimestamp(String(ts));
  } catch {
    return toAceTimestamp(new Date());
  }
}
