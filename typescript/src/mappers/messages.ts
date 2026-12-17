// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

/**
 * Chat-message histories from any LLM API → records. TypeScript only (Python
 * has no equivalent yet); pinned by test/fixtures/frameworks/messages.json.
 *
 * One mapper for callers that talk to a model API directly, or run a framework
 * without its own adapter. Messages are plain objects as the provider SDKs
 * produce them. Formats:
 *
 * - `openai_chat`: Chat Completions, and every API that copies it (Mistral,
 *   Groq, Together, Fireworks, DeepSeek, xAI, Ollama, vLLM, LiteLLM,
 *   OpenRouter, Cohere v2).
 * - `anthropic`: Messages API (and Message Batches, see `batchConversations`).
 * - `gemini`: Google GenAI `contents`.
 * - `bedrock`: Bedrock Converse.
 * - `vercel`: Vercel AI SDK `ModelMessage`.
 * - `responses`: OpenAI Responses / Conversations items (see responses-items.ts).
 * - `realtime`: OpenAI Realtime conversation items; the Responses mapper, with
 *   audio parts read by their transcript.
 * - `assistants`: OpenAI Assistants thread messages, and run steps for their
 *   tool calls (merge both lists in `created_at` order).
 *
 * Conventions are the Responses mapper's: system/developer messages are
 * skipped (wherever they sit in the list), user text is the owner's, everything else is the agent's; tool calls
 * take the provider's call id and results `{callId}-result`; tool payloads are
 * text via `toText`; record i is stamped `timestamp + i ms`. Only text survives
 * from messages (images, files and audio are dropped); tool payloads are
 * always kept.
 *
 * Ids. A message's records use its `id` when it has one, else
 * `{idPrefix}-{offset + index}`: the first text run is that id, later text runs
 * `{id}-{n}`, reasoning `{id}-reasoning` (then `{id}-reasoning-{n}`), and a
 * tool call without a provider id `{id}-call-{block}`. So re-sending a full
 * history, or its tail with `offset` set to the tail's start, yields the same
 * ids, so the runtime sends only what is new. A result without a call id pairs
 * with the oldest unanswered call of the same name in the same list.
 */
import type { AceRecord } from '../models.ts';
import { field, messageText, recordsFromResponseItems, toText, toolResultText } from './responses-items.ts';

type Item = Record<string, any>;

export const FORMATS = ['openai_chat', 'anthropic', 'gemini', 'bedrock', 'vercel', 'responses', 'realtime', 'assistants'] as const;
export type MessageFormat = (typeof FORMATS)[number];
// Mapped by the Responses items mapper.
const ITEM_FORMATS = new Set<MessageFormat>(['responses', 'realtime']);

// user / assistant (model) / tool results; anything else (a provider-specific
// role this mapper does not know) is skipped rather than guessed at.
const MAPPED_ROLES = new Set(['user', 'assistant', 'model', 'tool', 'function']);
// Chat Completions-style reasoning fields: DeepSeek/vLLM, OpenRouter/Groq, Ollama, Cohere v2.
const REASONING_FIELDS = ['reasoning_content', 'reasoning', 'thinking', 'tool_plan'];

/** Python truthiness: empty strings, lists and objects are skipped, as the Python adapters skip them. */
function truthy(value: unknown): boolean {
  if (Array.isArray(value)) return value.length > 0;
  if (value && typeof value === 'object') return Object.keys(value).length > 0;
  return Boolean(value);
}

// ── Format detection ──

const ANTHROPIC_BLOCKS = new Set([
  'tool_use', 'tool_result', 'thinking', 'redacted_thinking', 'server_tool_use',
  'mcp_tool_use', 'mcp_tool_result', 'document', 'search_result', 'container_upload', 'compaction',
]);
const VERCEL_PARTS = new Set([
  'tool-call', 'tool-result', 'reasoning', 'redacted-reasoning', 'tool-approval-request', 'tool-approval-response',
]);
const RESPONSES_PARTS = new Set(['input_text', 'output_text', 'input_image', 'input_file']);
const CHAT_PARTS = new Set(['image_url']);
const REALTIME_PARTS = new Set(['output_audio', 'audio']);
const CHAT_FIELDS = ['tool_calls', 'tool_call_id', 'function_call', 'audio', ...REASONING_FIELDS];
// The `object` field of Realtime items and Assistants messages and run steps.
const OBJECT_FORMATS: Record<string, MessageFormat> = {
  'realtime.item': 'realtime',
  'thread.message': 'assistants',
  'thread.run.step': 'assistants',
};
const BEDROCK_KEYS = [
  'text', 'toolUse', 'toolResult', 'reasoningContent', 'citationsContent', 'guardContent',
  'image', 'document', 'video', 'audio', 'searchResult', 'cachePoint',
];

function blockFormat(block: Item): MessageFormat | undefined {
  const kind = field(block, 'type');
  if (kind == null) {
    // Bedrock content blocks are keyed by kind and carry no "type".
    return BEDROCK_KEYS.some((k) => field(block, k) != null) ? 'bedrock' : undefined;
  }
  if (ANTHROPIC_BLOCKS.has(kind) || String(kind).endsWith('_tool_result')) return 'anthropic';
  if (VERCEL_PARTS.has(kind)) return 'vercel';
  if (RESPONSES_PARTS.has(kind)) return 'responses';
  if (CHAT_PARTS.has(kind)) return 'openai_chat';
  if (REALTIME_PARTS.has(kind)) return 'realtime';
  // Chat Completions nests the audio; a Realtime part carries it (and its transcript) flat.
  if (kind === 'input_audio') return field(block, 'input_audio') != null ? 'openai_chat' : 'realtime';
  // Assistants text is {value, annotations}.
  if (kind === 'image_file' || (kind === 'text' && field(block, 'text') != null && typeof field(block, 'text') !== 'string')) return 'assistants';
  if (kind === 'image') return field(block, 'source') != null ? 'anthropic' : truthy(field(block, 'image')) ? 'vercel' : undefined;
  if (kind === 'file') {
    if (field(block, 'file') != null) return 'openai_chat';
    return field(block, 'data', 'mediaType', 'mimeType') != null ? 'vercel' : undefined;
  }
  return undefined; // "text", "refusal", ...: shared by several formats, mapped alike
}

function messageFormats(index: number, message: Item): Set<MessageFormat> {
  const object = field(message, 'object');
  if (typeof object === 'string' && Object.hasOwn(OBJECT_FORMATS, object)) return new Set([OBJECT_FORMATS[object]!]);
  if (field(message, 'parts') != null || field(message, 'role') === 'model') return new Set(['gemini']);
  const kind = field(message, 'type');
  if (kind != null && kind !== 'message') return new Set(['responses']); // function_call, reasoning, *_call, ... items
  if (kind == null && field(message, 'role') == null) {
    throw new Error(`Message ${index} has no role, type or parts, so its format is unknown. Pass format: one of ${FORMATS.join(', ')}.`);
  }
  const found = new Set<MessageFormat>();
  if (CHAT_FIELDS.some((f) => field(message, f) != null) || field(message, 'role') === 'function') found.add('openai_chat');
  const content = field(message, 'content');
  if (Array.isArray(content)) {
    for (const block of content) {
      const format = blockFormat(block);
      if (format) found.add(format);
    }
  }
  return found;
}

/**
 * The wire format of `messages`, from their shape.
 *
 * Rules, per message: `object` `realtime.item` → realtime, `thread.message` /
 * `thread.run.step` → assistants; `parts` or role `model` → gemini; a `type`
 * other than `"message"` → responses; `tool_calls` / `tool_call_id` /
 * `function_call` / `audio` / a reasoning field or role `function` →
 * openai_chat. Then per content block: no `type` but a Bedrock key (`text`,
 * `toolUse`, ...) → bedrock; `tool_use` / `thinking` / `*_tool_result` / ... →
 * anthropic; `tool-call` / `reasoning` / ... → vercel; `input_text` /
 * `output_text` → responses; `image_url` / nested `input_audio` →
 * openai_chat; `output_audio` / `audio` / flat `input_audio` → realtime;
 * `image_file` / `text` holding `{value}` → assistants. Realtime items are
 * Responses items plus audio, so the two together are realtime. Shared shapes
 * (string content, `text` parts) are no signal: such messages map the same in
 * every format, so a history of only those is reported as `openai_chat`.
 *
 * Throws when messages point at more than one format, or one has no `role`,
 * `type` or `parts`.
 */
export function detectFormat(messages: Iterable<object>): MessageFormat {
  const found = new Set<MessageFormat>();
  let index = 0;
  for (const message of messages) {
    for (const format of messageFormats(index++, message as Item)) found.add(format);
  }
  if (found.has('realtime')) found.delete('responses');
  if (found.size > 1) {
    throw new Error(`Messages mix formats (${[...found].sort().join(', ')}); pass format: one of ${FORMATS.join(', ')}.`);
  }
  return found.values().next().value ?? 'openai_chat';
}

// ── Mapping ──

/** A tool result as text: strings verbatim, block lists via `toolResultText`, any other value as compact JSON. */
function resultText(content: unknown): string {
  if (content == null) return '';
  if (Array.isArray(content)) return toolResultText(content);
  return toText(content);
}

function bedrockResultText(content: unknown): string {
  // The Strands adapter's rule (Strands speaks Converse blocks): text and json
  // parts, newline-joined; images and documents carry raw bytes and are dropped.
  const parts: string[] = [];
  for (const part of (content as Item[] | undefined) ?? []) {
    if (field(part, 'text') != null) parts.push(field(part, 'text'));
    else if (field(part, 'json') != null) parts.push(toText(field(part, 'json')));
  }
  return parts.join('\n');
}

/** A `tool-result` part's payload: v5+ `output` ({type, value}) or v4 `result`. */
function vercelOutput(part: Item): string {
  const output = field(part, 'output');
  if (output == null) return toText(field(part, 'result') ?? '');
  const kind = field(output, 'type');
  const value = field(output, 'value');
  if (kind === 'text' || kind === 'error-text') return truthy(value) ? String(value) : '';
  if (kind === 'json' || kind === 'error-json') return toText(value);
  if (kind === 'content') return resultText(value);
  return toText(output);
}

/** Accumulates records in order and pairs tool calls with their results. */
class Mapper {
  readonly records: AceRecord[] = [];
  private readonly ctx: MessagesContext;
  private turn: string;
  private readonly names = new Map<string, string>();
  private readonly open: string[] = []; // call ids still waiting for a result, oldest first

  constructor(ctx: MessagesContext) {
    this.ctx = ctx;
    this.turn = ctx.idPrefix;
  }

  add(eventId: string, eventType: AceRecord['event_type'], fields: Partial<AceRecord>): void {
    const fixedTurn = this.ctx.interactionId ?? undefined;
    if (fixedTurn === undefined && eventType === 'user_message') this.turn = eventId;
    this.records.push({
      event_id: eventId,
      session_id: this.ctx.sessionId,
      agent_id: this.ctx.agentId,
      event_type: eventType,
      interaction_id: fixedTurn ?? this.turn,
      timestamp: new Date(this.ctx.timestamp.getTime() + this.records.length),
      ...fields,
    });
  }

  text(eventId: string, text: string, user: boolean): void {
    if (user) this.add(eventId, 'user_message', { participant_id: this.ctx.ownerParticipantId, content: text });
    else this.add(eventId, 'agent_response', { participant_id: this.ctx.agentParticipantId, content: text });
  }

  reasoning(eventId: string, text: string): void {
    this.add(eventId, 'agent_reasoning', {
      participant_id: this.ctx.agentParticipantId,
      category: 'Trace',
      variable: { OutputValueText: text },
    });
  }

  call(callId: string, name: string, args: unknown): void {
    this.names.set(callId, name);
    this.open.push(callId);
    this.add(callId, 'tool_call', {
      participant_id: this.ctx.agentParticipantId,
      category: 'Trace',
      variable: { Name: name, InputValueText: toText(args) },
    });
  }

  result(callId: string | undefined, name: string | undefined, output: unknown, fallbackId: string): void {
    // No id (Gemini API, Ollama, legacy function role): the oldest open call of
    // that name, or of any name when the result names none.
    const id = callId || (this.open.find((c) => !name || this.names.get(c) === name) ?? fallbackId);
    const at = this.open.indexOf(id);
    if (at >= 0) this.open.splice(at, 1);
    this.add(`${id}-result`, 'tool_result', {
      participant_id: this.ctx.agentParticipantId,
      category: 'Trace',
      variable: { Name: name || (this.names.get(id) ?? ''), OutputValueText: toText(output) },
    });
  }
}

/**
 * One message's blocks, in order: consecutive text (or reasoning) blocks
 * become one record; a tool block closes the run before it.
 */
class Message {
  readonly id: string;
  private readonly mapper: Mapper;
  private readonly user: boolean;
  private run: { kind: 'text' | 'reasoning'; parts: string[] } | undefined;
  private readonly count = { text: 0, reasoning: 0 };

  constructor(mapper: Mapper, id: string, user: boolean) {
    this.mapper = mapper;
    this.id = id;
    this.user = user;
  }

  private append(kind: 'text' | 'reasoning', value: unknown): void {
    if (!truthy(value)) return;
    if (this.run && this.run.kind !== kind) this.flush();
    this.run ??= { kind, parts: [] };
    this.run.parts.push(String(value));
  }

  text(value: unknown): void {
    this.append('text', value);
  }

  reasoning(value: unknown): void {
    this.append('reasoning', value);
  }

  call(callId: unknown, name: unknown, args: unknown, block: number): void {
    this.flush();
    this.mapper.call(String(truthy(callId) ? callId : `${this.id}-call-${block}`), truthy(name) ? String(name) : '', args);
  }

  result(callId: unknown, name: unknown, output: unknown, block: number): void {
    this.flush();
    this.mapper.result(
      truthy(callId) ? String(callId) : undefined,
      truthy(name) ? String(name) : undefined,
      output,
      `${this.id}-call-${block}`,
    );
  }

  flush(): void {
    if (!this.run) return;
    const { kind, parts } = this.run;
    this.run = undefined;
    const n = this.count[kind]++;
    if (kind === 'text') {
      this.mapper.text(n === 0 ? this.id : `${this.id}-${n}`, parts.join(''), this.user);
    } else {
      const base = `${this.id}-reasoning`;
      this.mapper.reasoning(n === 0 ? base : `${base}-${n}`, parts.join('\n'));
    }
  }
}

type MapMessage = (msg: Message, message: Item, role: string) => void;

const openaiChat: MapMessage = (msg, message, role) => {
  if (role === 'tool' || role === 'function') {
    msg.result(field(message, 'tool_call_id'), field(message, 'name', 'tool_name'), resultText(field(message, 'content')), 0);
    return;
  }
  const reasoning = REASONING_FIELDS.map((f) => field(message, f)).find((v) => typeof v === 'string') ?? '';
  msg.reasoning(reasoning);
  // Text, else the refusal, else the transcript of an audio reply.
  msg.text(messageText(field(message, 'content')) || field(message, 'refusal') || (field(field(message, 'audio'), 'transcript') ?? ''));
  const calls: Item[] = Array.from(field(message, 'tool_calls') ?? []);
  calls.forEach((toolCall, block) => {
    const fn = field(toolCall, 'function') ?? toolCall;
    msg.call(field(toolCall, 'id'), field(fn, 'name'), field(fn, 'arguments') ?? '', block);
  });
  const legacy = field(message, 'function_call');
  if (legacy != null) msg.call(undefined, field(legacy, 'name'), field(legacy, 'arguments') ?? '', calls.length);
};

const anthropic: MapMessage = (msg, message) => {
  const content = field(message, 'content') ?? [];
  if (typeof content === 'string') {
    msg.text(content);
    return;
  }
  (content as Item[]).forEach((part, block) => {
    const kind = String(field(part, 'type') ?? '');
    if (kind === 'text') msg.text(field(part, 'text'));
    else if (kind === 'thinking') msg.reasoning(field(part, 'thinking'));
    else if (kind === 'tool_use' || kind === 'server_tool_use' || kind === 'mcp_tool_use') {
      msg.call(field(part, 'id'), field(part, 'name'), field(part, 'input') ?? {}, block);
    } else if (kind === 'tool_result' || kind.endsWith('_tool_result')) {
      // tool_result, mcp_tool_result, web_search_tool_result, code_execution_tool_result, ...
      msg.result(field(part, 'tool_use_id'), undefined, resultText(field(part, 'content')), block);
    }
    // redacted_thinking, compaction summaries, tool listings, images, documents
    // and search results carry no conversation text. A thinking block with
    // display omitted has empty text, so it adds no record.
  });
};

/** A Gemini server tool's type, e.g. ``GOOGLE_SEARCH_WEB``. */
const toolType = (item: Item): string => String(field(item, 'tool_type', 'toolType') ?? '');

const gemini: MapMessage = (msg, message) => {
  (field(message, 'parts') ?? []).forEach((part: Item, block: number) => {
    const functionCall = field(part, 'function_call', 'functionCall');
    const functionResponse = field(part, 'function_response', 'functionResponse');
    const toolCall = field(part, 'tool_call', 'toolCall');
    const toolResponse = field(part, 'tool_response', 'toolResponse');
    const code = field(part, 'executable_code', 'executableCode');
    const codeResult = field(part, 'code_execution_result', 'codeExecutionResult');
    if (functionCall != null) {
      msg.call(field(functionCall, 'id'), field(functionCall, 'name'), field(functionCall, 'args') ?? {}, block);
    } else if (functionResponse != null) {
      msg.result(field(functionResponse, 'id'), field(functionResponse, 'name'), field(functionResponse, 'response') ?? {}, block);
    } else if (toolCall != null) {
      // Built-in server tools (google_search, url_context, maps, file_search),
      // run by Gemini itself: named by their tool type.
      msg.call(field(toolCall, 'id'), toolType(toolCall), field(toolCall, 'args') ?? {}, block);
    } else if (toolResponse != null) {
      msg.result(field(toolResponse, 'id'), toolType(toolResponse), field(toolResponse, 'response') ?? {}, block);
    } else if (code != null) {
      // Built-in code execution: the code is the call, its output the result.
      msg.call(undefined, 'code_execution', field(code, 'code') ?? '', block);
    } else if (codeResult != null) {
      msg.result(undefined, 'code_execution', field(codeResult, 'output') ?? '', block);
    } else if (truthy(field(part, 'thought'))) {
      msg.reasoning(field(part, 'text'));
    } else {
      msg.text(field(part, 'text'));
    }
  });
};

const bedrock: MapMessage = (msg, message) => {
  (field(message, 'content') ?? []).forEach((part: Item, block: number) => {
    const toolUse = field(part, 'toolUse');
    const toolResult = field(part, 'toolResult');
    const reasoning = field(part, 'reasoningContent');
    if (toolUse != null) {
      msg.call(field(toolUse, 'toolUseId'), field(toolUse, 'name'), field(toolUse, 'input') ?? {}, block);
    } else if (toolResult != null) {
      msg.result(field(toolResult, 'toolUseId'), undefined, bedrockResultText(field(toolResult, 'content')), block);
    } else if (reasoning != null) {
      msg.reasoning(field(field(reasoning, 'reasoningText') ?? {}, 'text'));
    } else if (field(part, 'citationsContent') != null) {
      // The answer when citations are on: its text parts; citations are dropped like annotations.
      const parts: Item[] = field(field(part, 'citationsContent'), 'content') ?? [];
      msg.text(parts.map((c) => field(c, 'text') ?? '').join(''));
    } else if (field(part, 'guardContent') != null) {
      msg.text(field(field(field(part, 'guardContent'), 'text') ?? {}, 'text')); // guardrail-wrapped
    } else {
      msg.text(field(part, 'text'));
    }
  });
};

const vercel: MapMessage = (msg, message) => {
  const content = field(message, 'content') ?? [];
  if (typeof content === 'string') {
    msg.text(content);
    return;
  }
  (content as Item[]).forEach((part, block) => {
    const kind = field(part, 'type');
    if (kind === 'text') msg.text(field(part, 'text'));
    else if (kind === 'reasoning') msg.reasoning(field(part, 'text'));
    else if (kind === 'tool-call') msg.call(field(part, 'toolCallId'), field(part, 'toolName'), field(part, 'input', 'args') ?? {}, block);
    else if (kind === 'tool-result') msg.result(field(part, 'toolCallId'), field(part, 'toolName'), vercelOutput(part), block);
  });
};

const assistants: MapMessage = (msg, message) => {
  const details = field(message, 'step_details');
  if (details != null) {
    // A run step: its tool calls. The messages a step creates are listed
    // separately, so message_creation steps add nothing.
    ((field(details, 'tool_calls') ?? []) as Item[]).forEach((toolCall, block) => {
      const kind = field(toolCall, 'type') ?? '';
      const spec = field(toolCall, kind) ?? {}; // function / code_interpreter / file_search
      let name: unknown, args: unknown, output: unknown;
      if (kind === 'function') [name, args, output] = [field(spec, 'name'), field(spec, 'arguments') ?? '', field(spec, 'output')];
      else if (kind === 'code_interpreter') [name, args, output] = [kind, field(spec, 'input') ?? '', truthy(field(spec, 'outputs')) ? field(spec, 'outputs') : undefined];
      else [name, args, output] = [kind, '', truthy(field(spec, 'results')) ? field(spec, 'results') : undefined];
      msg.call(field(toolCall, 'id'), name, args, block);
      if (output !== undefined) msg.result(field(toolCall, 'id'), name, output, block);
    });
    return;
  }
  const content = field(message, 'content') ?? [];
  if (typeof content === 'string') {
    msg.text(content);
    return;
  }
  for (const part of content as Item[]) {
    const kind = field(part, 'type');
    if (kind === 'text') {
      const text = field(part, 'text'); // {value, annotations}; a plain string in create params
      msg.text(typeof text === 'string' ? text : field(text, 'value'));
    } else if (kind === 'refusal') {
      msg.text(field(part, 'refusal'));
    }
    // image_file / image_url parts carry no text.
  }
};

const MAPPERS: Record<Exclude<MessageFormat, 'responses' | 'realtime'>, MapMessage> = {
  openai_chat: openaiChat,
  anthropic,
  gemini,
  bedrock,
  vercel,
  assistants,
};

export interface MessagesContext {
  sessionId: string;
  agentId: string;
  /** Participant ids as the lifecycle registered them (`ContextRuntime.participants`). */
  ownerParticipantId: string;
  agentParticipantId: string;
  /** Fixed turn id for every record. Unset: each user message opens a turn named by its record id. */
  interactionId?: string | null;
  /** Record i is stamped `timestamp + i ms` so time order matches message order. */
  timestamp: Date;
  /** Fallback id prefix for messages without an id (`{idPrefix}-{offset + index}`). */
  idPrefix: string;
  /** Index of `messages[0]` in the full history, so ids match a full re-send. Default 0. */
  offset?: number;
}

/**
 * Map a chat history (or its tail) to records in order.
 *
 * `format` is one of `FORMATS` or `"auto"` (see `detectFormat`). With no
 * `interactionId` each user message opens a turn named by its record id, and
 * records before the first one use `idPrefix`; a full re-send then regroups
 * identically. Throws for an unknown or undetectable format.
 */
export function recordsFromMessages(
  messages: Iterable<object>,
  ctx: MessagesContext,
  format: MessageFormat | 'auto' = 'auto',
): AceRecord[] {
  const list = [...messages] as Item[];
  const resolved = format === 'auto' ? detectFormat(list) : format;
  const offset = ctx.offset ?? 0;
  if (ITEM_FORMATS.has(resolved)) {
    const records = recordsFromResponseItems(list, { ...ctx, interactionId: ctx.interactionId ?? undefined, offset });
    if (ctx.interactionId != null) return records;
    let turn = ctx.idPrefix;
    return records.map((record) => {
      if (record.event_type === 'user_message') turn = record.event_id;
      return { ...record, interaction_id: turn };
    });
  }
  const mapMessage = Object.hasOwn(MAPPERS, resolved) ? MAPPERS[resolved as keyof typeof MAPPERS] : undefined;
  if (!mapMessage) {
    throw new Error(`Unknown message format '${String(resolved)}'; expected 'auto' or one of ${FORMATS.join(', ')}.`);
  }

  const mapper = new Mapper(ctx);
  // Gemini's role is optional (user); Assistants run steps have none (the assistant's).
  const defaultRole = resolved === 'assistants' ? 'assistant' : 'user';
  list.forEach((message, index) => {
    const role = field(message, 'role') ?? defaultRole;
    if (!MAPPED_ROLES.has(role)) return; // system / developer, including a stray Anthropic or Gemini system entry
    const msg = new Message(mapper, String(field(message, 'id') ?? `${ctx.idPrefix}-${offset + index}`), role === 'user');
    mapMessage(msg, message, role);
    msg.flush();
  });
  return mapper.records;
}

// ── Batches ──

/**
 * Each succeeded batch request as `[customId, messages]`: the request's
 * messages followed by the model's reply, in request order.
 *
 * Anthropic Message Batches: `requests` are the `{custom_id, params}` the batch
 * was created with, `results` what `messages.batches.results` yields (keyed by
 * `custom_id`, in any order). OpenAI Batch works the same way with its
 * `{custom_id, body}` input lines and output-file lines (Chat Completions or
 * Responses bodies). Errored, canceled and expired requests are left out.
 */
export function batchConversations(requests: Iterable<object>, results: Iterable<object>): Array<[string, object[]]> {
  const replies = new Map<string, object[]>();
  for (const line of results as Iterable<Item>) {
    const customId = field(line, 'custom_id');
    const outcome = field(line, 'result');
    if (outcome != null) {
      // Anthropic: {type: "succeeded", message}
      if (field(outcome, 'type') === 'succeeded') replies.set(customId, [field(outcome, 'message')]);
      continue;
    }
    const body = field(field(line, 'response'), 'body') ?? {}; // OpenAI: {status_code, body}
    const choices: Item[] = field(body, 'choices') ?? [];
    if (choices.length) replies.set(customId, [field(choices[0]!, 'message')]);
    else if (field(body, 'output') != null) replies.set(customId, [...field(body, 'output')]);
  }
  const conversations: Array<[string, object[]]> = [];
  for (const request of requests as Iterable<Item>) {
    const customId = field(request, 'custom_id');
    const reply = replies.get(customId);
    if (!reply) continue;
    const params = field(request, 'params', 'body') ?? {};
    let history = field(params, 'messages', 'input') ?? [];
    if (typeof history === 'string') history = [{ role: 'user', content: history }]; // Responses input given as a plain string
    conversations.push([customId, [...history, ...reply]]);
  }
  return conversations;
}
