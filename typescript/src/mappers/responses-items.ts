// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

/**
 * OpenAI Responses / Conversations items → records, in the shape of the
 * Python OpenAI adapter's items (agentic_context_openai); pinned by
 * test/fixtures/frameworks/response_items.json.
 *
 * Shared by the OpenAI Agents adapter (run items, camelCase protocol items:
 * `callId`, `function_call_result`, `hosted_tool_call`), the Azure AI Foundry
 * adapter (snake_case Responses wire items via the `openai` client) and the
 * Messages mapper (Responses / Conversations and Realtime items, whose audio
 * parts carry a `transcript`). Dispatch is on `type` only; Azure adds item
 * types the `openai` typings don't model (`azure_ai_search_call`,
 * `remote_function_call`, ...).
 *
 * Built-in tool calls (web/file search, code interpreter, computer use, image
 * generation, MCP, local shell, shell, apply_patch, tool search, programs)
 * become a tool call, plus a result when the item carries its output. Images
 * are referenced, never copied: a base64 screenshot or generated image is
 * `[image]`.
 */
import type { AceRecord } from '../models.ts';

type Item = Record<string, any>;

const SKIPPED_ROLES = new Set(['system', 'developer']);
// Audio parts (Realtime, and Chat Completions input audio) count by their transcript.
const TEXT_PART_TYPES = new Set(['input_text', 'output_text', 'text', 'refusal', 'input_audio', 'output_audio', 'audio']);
// Parts of a tool output that is a content list rather than a string.
const OUTPUT_TEXT_TYPES = new Set(['input_text', 'output_text', 'text']);
const HOSTED_INPUT_FIELDS = ['arguments', 'input', 'action', 'actions', 'operation', 'queries', 'code', 'query'];
const HOSTED_OUTPUT_FIELDS = ['output', 'results', 'outputs', 'result', 'error'];
// Items with no conversation content, skipped on purpose: tool listings, MCP
// approval round-trips (the mcp_call that follows carries the call itself),
// compaction and configuration bookkeeping.
const SKIPPED_ITEMS = new Set([
  'mcp_list_tools',
  'mcp_approval_request',
  'mcp_approval_response',
  'compaction',
  'compaction_trigger',
  'additional_tools',
  'configuration_update',
  'item_reference',
]);

/** First present (non-null) field among `names`. */
export function field(item: Item, ...names: string[]): any {
  for (const name of names) if (item?.[name] != null) return item[name];
  return undefined;
}

/** Tool payloads as text: strings verbatim, everything else as compact JSON. */
export function toText(value: unknown): string {
  return typeof value === 'string' ? value : JSON.stringify(value ?? null);
}

/** A tool result's content as text: text blocks joined, anything richer as compact JSON. */
export function toolResultText(content: unknown): string {
  if (typeof content === 'string') return content;
  const blocks = Array.isArray(content) ? content : [];
  return blocks.every((b) => b?.type === 'text') ? blocks.map((b) => b.text ?? '').join('\n') : toText(content);
}

/** Join the text parts of a message's content (a string or a part list); audio parts contribute their transcript. */
export function messageText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((part) => TEXT_PART_TYPES.has(part?.type))
    .map((part) => field(part, 'text', 'refusal', 'transcript') ?? '')
    .join('');
}

/** A call output that is a list of text parts as joined text; any other value unchanged (`toText` serializes it). */
function outputText(output: unknown): unknown {
  if (Array.isArray(output) && output.length && output.every((p) => OUTPUT_TEXT_TYPES.has(p?.type))) {
    return output.map((p) => p.text ?? '').join('\n');
  }
  return output;
}

/** An image by reference (file id or URL), or `[image]` when it is inline data. */
function imageRef(image: Item | undefined): string {
  const ref = field(image as Item, 'file_id', 'image_url', 'url') ?? '';
  return typeof ref !== 'string' || !ref || ref.startsWith('data:') ? '[image]' : ref;
}

function itemType(item: Item): string {
  // Agents SDK user input is often {role, content} with no type.
  return String(field(item, 'type') ?? (field(item, 'role') ? 'message' : ''));
}

function reasoningText(item: Item): string {
  // An empty summary falls through to the raw reasoning content (open-weight models send only that).
  const summary: Item[] | undefined = field(item, 'summary');
  const parts: Item[] = (summary?.length ? summary : field(item, 'content')) ?? [];
  return parts
    .map((p) => p?.text)
    .filter(Boolean)
    .join('\n');
}

export interface ResponseItemsContext {
  sessionId: string;
  agentId: string;
  /** Participant ids as the lifecycle registered them (`ContextRuntime.participants`). */
  ownerParticipantId: string;
  agentParticipantId: string;
  interactionId?: string;
  /** Items carry no timestamps; record i is stamped `timestamp + i ms` so time order matches item order. */
  timestamp: Date;
  /** Fallback id prefix for items without an id (`{idPrefix}-{offset + index}`). */
  idPrefix: string;
  /** Where `items` starts in a longer history, so a re-sent tail keeps its ids. Default 0. */
  offset?: number;
}

export function recordsFromResponseItems(items: Iterable<Item>, ctx: ResponseItemsContext): AceRecord[] {
  const records: AceRecord[] = [];
  const toolNames = new Map<string, string>();
  const agent = { participant_id: ctx.agentParticipantId };

  const add = (event_id: string, event_type: AceRecord['event_type'], fields: Partial<AceRecord>) => {
    records.push({
      event_id,
      event_type,
      session_id: ctx.sessionId,
      agent_id: ctx.agentId,
      interaction_id: ctx.interactionId,
      timestamp: new Date(ctx.timestamp.getTime() + records.length),
      ...fields,
    });
  };
  const call = (callId: string, name: string, args: unknown) => {
    toolNames.set(callId, name);
    add(callId, 'tool_call', { ...agent, category: 'Trace', variable: { Name: name, InputValueText: toText(args) } });
  };
  const result = (callId: string, output: unknown, name?: string) => {
    add(`${callId}-result`, 'tool_result', {
      ...agent,
      category: 'Trace',
      variable: { Name: name ?? toolNames.get(callId) ?? '', OutputValueText: toText(output) },
    });
  };

  const offset = ctx.offset ?? 0;
  let lastSearch: string | undefined; // tool_search_output may omit its call id
  let index = -1;
  for (const item of items) {
    index++;
    const kind = itemType(item);
    const fallbackId = `${ctx.idPrefix}-${offset + index}`;

    if (SKIPPED_ITEMS.has(kind)) continue;
    if (kind === 'message') {
      const role = field(item, 'role');
      const text = messageText(field(item, 'content'));
      if (SKIPPED_ROLES.has(role) || !text) continue;
      if (role === 'user') add(field(item, 'id') ?? fallbackId, 'user_message', { participant_id: ctx.ownerParticipantId, content: text });
      else add(field(item, 'id') ?? fallbackId, 'agent_response', { ...agent, content: text });
    } else if (kind === 'reasoning') {
      const text = reasoningText(item);
      if (text) add(field(item, 'id') ?? `${fallbackId}-reasoning`, 'agent_reasoning', { ...agent, category: 'Trace', variable: { OutputValueText: text } });
    } else if (kind === 'function_call' || kind === 'custom_tool_call') {
      call(field(item, 'call_id', 'callId', 'id') ?? fallbackId, field(item, 'name') ?? '', field(item, 'arguments', 'input') ?? '');
    } else if (kind === 'function_call_output' || kind === 'function_call_result' || kind === 'custom_tool_call_output') {
      result(field(item, 'call_id', 'callId') ?? fallbackId, outputText(field(item, 'output') ?? ''), field(item, 'name'));
    } else if (kind === 'mcp_call') {
      const callId = field(item, 'id') ?? fallbackId;
      const name = field(item, 'name') ?? '';
      call(callId, name, field(item, 'arguments') ?? '');
      const output = field(item, 'output', 'error');
      if (output !== undefined) result(callId, output, name);
    } else if (kind === 'image_generation_call') {
      // The prompt as the call; the image itself (base64) is never copied.
      const callId = field(item, 'id') ?? fallbackId;
      call(callId, kind, field(item, 'revised_prompt') ?? '');
      const output = field(item, 'error') ?? (field(item, 'result') ? '[image]' : undefined);
      if (output !== undefined) result(callId, output, kind);
    } else if (kind === 'program') {
      // Programmatic tool calling: the program's code is the call.
      call(field(item, 'call_id', 'id') ?? fallbackId, kind, field(item, 'code') ?? '');
    } else if (kind === 'program_output') {
      result(field(item, 'call_id') ?? fallbackId, field(item, 'result') ?? '');
    } else if (kind === 'tool_search_output') {
      // The tools a search loaded, by name; their definitions are not conversation.
      const names = ((field(item, 'tools') ?? []) as Item[]).map((tool) => field(tool, 'name', 'server_label', 'type') ?? '');
      result(field(item, 'call_id') ?? (lastSearch || fallbackId), names);
    } else if (kind.endsWith('_call_output')) {
      // computer_call_output (a screenshot), local_shell_call_output (keyed by
      // id), shell_call_output, apply_patch_call_output, ...
      let output = field(item, 'output') ?? '';
      if (kind === 'computer_call_output') output = imageRef(output);
      result(field(item, 'call_id', 'callId', 'id') ?? fallbackId, outputText(output));
    } else if (kind.endsWith('_call') || kind === 'hosted_tool_call') {
      // Hosted tools (web/file search, code interpreter, computer use, local
      // shell, shell, apply_patch, tool search, Azure AI Search, ...).
      const callId = field(item, 'call_id', 'callId', 'id') ?? fallbackId;
      const name = field(item, 'name') ?? kind;
      call(callId, name, field(item, ...HOSTED_INPUT_FIELDS) ?? '');
      if (kind === 'tool_search_call') lastSearch = callId;
      const output = field(item, ...HOSTED_OUTPUT_FIELDS);
      if (output !== undefined) result(callId, output, name);
    }
    // Anything else (workflow actions, item types newer than this mapper)
    // carries no conversation content we know how to read.
  }
  return records;
}
