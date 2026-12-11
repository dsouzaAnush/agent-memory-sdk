// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

/**
 * OpenTelemetry GenAI spans → records. Port of src/agentic_context/_otel.py;
 * both are pinned to conformance/otel_spans.json, byte for byte. OpenTelemetry
 * is never imported here: OTLP JSON payloads and live `ReadableSpan`s (OTel JS
 * v1 and v2 field names) are normalized into `OtelSpan` first.
 *
 * Conventions, in priority order (the first one present on a span wins):
 *
 * 1. Current GenAI semconv: `gen_ai.input.messages` / `gen_ai.output.messages`
 *    (JSON, on the span or on a `gen_ai.client.inference.operation.details`
 *    event), parts `text`, `tool_call`, `tool_call_response`, `reasoning`.
 * 2. Older GenAI semconv span events: `gen_ai.{user,assistant,tool}.message`,
 *    `gen_ai.choice`, and `gen_ai.content.prompt` / `gen_ai.content.completion`.
 * 3. OpenLLMetry indexed attributes: `gen_ai.prompt.{i}.*`, `gen_ai.completion.{i}.*`.
 * 4. OpenInference indexed attributes: `llm.input_messages.{i}.message.*`,
 *    `llm.output_messages.{i}.message.*`.
 * 5. Google ADK: `gcp.vertex.agent.llm_request` (a JSON `LlmRequest` whose
 *    `contents` are the input) and `gcp.vertex.agent.llm_response` (a JSON
 *    `LlmResponse` whose `content` is the output), with Gemini parts.
 *
 * Content parts are read alike under every convention: semconv `{type}` parts,
 * Strands/Bedrock blocks (`toolUse`, `toolResult`, `reasoningContent`, `{text}`)
 * and Gemini parts (`function_call` / `functionCall`, `function_response` /
 * `functionResponse`, `{text, thought: true}`).
 *
 * Tool execution spans (`gen_ai.operation.name=execute_tool`, or OpenInference
 * `openinference.span.kind=TOOL`) map to one tool call and its result.
 * Innermost content wins: a non-tool span's messages are dropped when a
 * descendant span yields entries of its own (agent spans summarize the chat
 * spans beneath them). System prompts are never emitted; only the first output
 * choice is kept.
 *
 * Identity, resolved once per trace: conversation `gen_ai.conversation.id` >
 * `session.id` > `gcp.vertex.agent.session_id` > a caller resolver > the trace
 * id; owner `ace.owner_id` > `enduser.id` > `user.id` > the adapter default;
 * agent `ace.agent_id` > the adapter's. The interaction id is the trace id.
 *
 * Chat spans re-send the whole history, so each message is emitted once: tool
 * calls and results take their native call id (`{id}` / `{id}-result`);
 * everything else gets `otel-` + 32 hex of SHA-256 over `session, kind, role,
 * name, text, ordinal` joined by U+001F (see `derivedId`).
 *
 * JSON fidelity: payloads are re-serialized exactly as Python's
 * `json.dumps(separators=(",", ":"), ensure_ascii=False)` would, including
 * floats (`1.0`, `1e-05`) and integers beyond 2^53, by keeping each decoded
 * number's Python text (`JSON.rawJSON`, Node >= 21). Known gaps: integer-like
 * object keys are reordered first by JavaScript, and live-span numeric
 * attributes cannot tell `1` from `1.0`.
 */
import { createHash } from 'node:crypto';
import type { AceRecord } from '../models.ts';
import { toText } from './responses-items.ts';

type Dict = Record<string, any>;

export interface OtelEvent {
  name: string;
  /** Unix nanoseconds. */
  timeNs: bigint;
  attributes: Dict;
}

/** One span, normalized. Ids are lowercase hex; times are unix nanoseconds. `isRoot`: no parent, or a remote one. */
export interface OtelSpan {
  traceId: string;
  spanId: string;
  parentSpanId: string;
  name: string;
  startNs: bigint;
  endNs: bigint;
  attributes: Dict;
  resource: Dict;
  events: OtelEvent[];
  isRoot: boolean;
  /**
   * Position in the order spans ended, when known (set by the span processor).
   * OTel JS stamps span starts at millisecond resolution, so spans that start
   * in the same millisecond are ordered by when they ended instead.
   */
  endOrder?: number;
}

/** The spans of one conversation. `ownerId` / `agentId` are undefined when no span names them. */
export interface SpanGroup {
  sessionId: string;
  ownerId?: string;
  agentId?: string;
  spans: OtelSpan[];
}

export interface OtelConversation {
  sessionId: string;
  ownerId: string;
  agentId: string;
  records: AceRecord[];
}

export type ConversationResolver = (span: OtelSpan) => unknown;

/** `[seconds, nanoseconds]`, as OTel JS reports times. */
export type HrTime = readonly [number, number];

/** The fields of an OTel JS `ReadableSpan` (sdk-trace-base 1.x / 2.x, sdk-trace 3.x) the mapper reads. */
export interface ReadableSpanLike {
  readonly name: string;
  spanContext(): { traceId: string; spanId: string };
  /** OTel JS 2.x+. */
  readonly parentSpanContext?: { spanId: string; isRemote?: boolean };
  /** OTel JS 1.x. */
  readonly parentSpanId?: string;
  readonly startTime?: HrTime;
  readonly endTime?: HrTime;
  readonly attributes?: Dict;
  readonly resource?: { readonly attributes?: Dict };
  readonly events?: ReadonlyArray<{ name: string; time?: HrTime; attributes?: Dict }>;
}

/** An OTLP/JSON export request, its text or bytes, or an iterable of spans (live, OTLP span objects or `OtelSpan`s). */
export type SpanSource = string | Uint8Array | Dict | Iterable<ReadableSpanLike | OtelSpan | Dict>;

const SKIPPED_ROLES = new Set(['system', 'developer']);
const USER_ROLES = new Set(['user', 'human']);
const TOOL_ROLES = new Set(['tool', 'function', 'ipython']);
const CALL_TYPES = new Set(['tool_call', 'function_call', 'tool_use']);
const RESULT_TYPES = new Set(['tool_call_response', 'tool_result', 'function_call_output']);
const TEXT_TYPES = new Set(['text', 'input_text', 'output_text']);
const REASONING_TYPES = new Set(['reasoning', 'thinking']);
const RESULT_FIELDS = ['response', 'result', 'output', 'content'];

const CONVERSATION_KEYS = [
  'gen_ai.conversation.id', 'session.id', 'gcp.vertex.agent.session_id', 'traceloop.association.properties.session_id',
];
const OWNER_KEYS = ['ace.owner_id', 'enduser.id', 'user.id', 'traceloop.association.properties.user_id'];
const AGENT_KEY = 'ace.agent_id';
export const IDENTITY_KEYS: readonly string[] = [...CONVERSATION_KEYS, ...OWNER_KEYS, AGENT_KEY];
const ADK_REQUEST = 'gcp.vertex.agent.llm_request';
const ADK_RESPONSE = 'gcp.vertex.agent.llm_response';
const ADK_TOOL_ARGS = 'gcp.vertex.agent.tool_call_args';
const ADK_TOOL_RESPONSE = 'gcp.vertex.agent.tool_response';
// Attributes that make a span worth buffering; everything else (HTTP, DB, ...) is ignored.
const RELEVANT_PREFIXES = [
  'gen_ai.', 'llm.', 'tool.', 'ace.', 'openinference.', 'gcp.vertex.agent.', 'traceloop.association.properties.',
];
const RELEVANT_KEYS = new Set(['session.id', 'user.id', 'enduser.id', 'input.value', 'output.value']);

// ─── Python value semantics ───────────────────────────────────────────────

const rawJSON = (JSON as any).rawJSON as ((text: string) => object) | undefined;
const isRawJSON = (value: unknown): boolean => typeof value === 'object' && value !== null && Boolean((JSON as any).isRawJSON?.(value));

function isDict(value: unknown): value is Dict {
  return typeof value === 'object' && value !== null && !Array.isArray(value) && !isRawJSON(value);
}

function has(value: unknown, key: string): boolean {
  return isDict(value) && Object.hasOwn(value, key);
}

function get(value: unknown, key: string): any {
  return has(value, key) ? (value as Dict)[key] : undefined;
}

/** Own property assignment, safe for keys such as `__proto__`. */
function put(target: Dict, key: string, value: unknown): void {
  Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
}

/** Python `repr(float)`: shortest digits, scientific below 1e-4 and from 1e16, always a `.0` otherwise. */
function pyFloat(x: number): string {
  if (x === 0) return Object.is(x, -0) ? '-0.0' : '0.0';
  const [digits, exponent] = x.toExponential().split('e');
  const e = Number(exponent);
  if (e < -4 || e >= 16) return `${digits}e${e < 0 ? '-' : '+'}${String(Math.abs(e)).padStart(2, '0')}`;
  const fixed = String(x);
  return fixed.includes('.') ? fixed : `${fixed}.0`;
}

/** A Python float as a value that serializes (and stringifies) with Python's text. */
function floatValue(x: number): unknown {
  return rawJSON && Number.isFinite(x) ? rawJSON(pyFloat(x)) : x;
}

/** `json.loads`: floats keep their Python text, integers beyond 2^53 their digits. */
function parseJson(text: string): unknown {
  if (!rawJSON) return JSON.parse(text);
  // Reviver source text access (Node >= 21) tells `1.0` from `1`.
  const revive = (_key: string, value: unknown, context?: { source?: string }) => {
    if (typeof value !== 'number' || context?.source === undefined) return value;
    if (/[.eE]/.test(context.source)) return floatValue(value);
    return Number.isSafeInteger(value) ? value : rawJSON(context.source);
  };
  return JSON.parse(text, revive as (key: string, value: unknown) => unknown);
}

/** Python truthiness. */
function truthy(value: unknown): boolean {
  if (isRawJSON(value)) return Number((value as { rawJSON: string }).rawJSON) !== 0;
  if (Array.isArray(value)) return value.length > 0;
  if (isDict(value)) return Object.keys(value).length > 0;
  return Boolean(value);
}

/** Python `str()`. */
function pyStr(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value === null || value === undefined) return 'None';
  if (typeof value === 'boolean') return value ? 'True' : 'False';
  if (typeof value === 'number' || typeof value === 'bigint') return String(value);
  if (isRawJSON(value)) return (value as { rawJSON: string }).rawJSON;
  return toText(value);
}

/** Python `str(value or "")`. */
function idText(value: unknown): string {
  return truthy(value) ? pyStr(value) : '';
}

/** First non-null field among `keys` (Python `_first`). */
function first(mapping: unknown, ...keys: string[]): any {
  for (const key of keys) {
    const value = get(mapping, key);
    if (value != null) return value;
  }
  return undefined;
}

function asList(value: unknown): any[] {
  if (value == null) return [];
  return Array.isArray(value) ? value : [value];
}

// ─── Normalization ────────────────────────────────────────────────────────

/** Whether a span can carry conversation content or identity. */
export function isRelevant(attributes: Dict, eventNames: Iterable<string> = []): boolean {
  for (const key of Object.keys(attributes)) {
    if (RELEVANT_KEYS.has(key) || RELEVANT_PREFIXES.some((p) => key.startsWith(p))) return true;
  }
  for (const name of eventNames) if (name.startsWith('gen_ai.')) return true;
  return false;
}

/** `OtelSpan`s from an OTLP/JSON payload (object, text or bytes) or an iterable of spans. */
export function normalizeSpans(source: SpanSource): OtelSpan[] {
  if (typeof source === 'string') source = JSON.parse(source) as Dict;
  else if (source instanceof Uint8Array) source = JSON.parse(new TextDecoder().decode(source)) as Dict;
  if (isDict(source) && typeof (source as any)[Symbol.iterator] !== 'function') {
    const spans: OtelSpan[] = [];
    for (const resourceSpans of asList(get(source, 'resourceSpans'))) {
      const resource = otlpAttributes(get(get(resourceSpans, 'resource'), 'attributes'));
      for (const scopeSpans of asList(get(resourceSpans, 'scopeSpans'))) {
        for (const span of asList(get(scopeSpans, 'spans'))) spans.push(fromOtlpSpan(span, resource));
      }
    }
    return spans;
  }
  const spans: OtelSpan[] = [];
  for (const span of source as Iterable<any>) {
    if (typeof span?.spanContext === 'function') spans.push(fromReadableSpan(span));
    else if (typeof span?.startNs === 'bigint') spans.push(span as OtelSpan);
    else spans.push(fromOtlpSpan(span, {}));
  }
  return spans;
}

function hrTimeNs(time: unknown): bigint {
  if (typeof time === 'bigint') return time;
  if (Array.isArray(time) && time.length === 2) return BigInt(Math.trunc(time[0])) * 1_000_000_000n + BigInt(Math.trunc(time[1]));
  return 0n;
}

function plain(attributes: unknown): Dict {
  if (!attributes || typeof attributes !== 'object') return {};
  return Object.fromEntries(Object.entries(attributes).map(([k, v]) => [k, Array.isArray(v) ? [...v] : v]));
}

/** An OTel JS `ReadableSpan` (duck-typed; v1 `parentSpanId` or v2 `parentSpanContext`) as an `OtelSpan`. */
export function fromReadableSpan(span: ReadableSpanLike): OtelSpan {
  const context = span.spanContext();
  const parent = span.parentSpanContext;
  const parentSpanId = parent?.spanId ?? span.parentSpanId ?? '';
  const startNs = hrTimeNs(span.startTime);
  const endNs = hrTimeNs(span.endTime);
  let resource: Dict = {};
  try {
    resource = plain(span.resource?.attributes);
  } catch {
    // A resource with pending async attributes may refuse to be read.
  }
  return {
    traceId: context.traceId.toLowerCase(),
    spanId: context.spanId.toLowerCase(),
    parentSpanId: parentSpanId.toLowerCase(),
    name: String(span.name),
    startNs,
    endNs: endNs || startNs,
    attributes: plain(span.attributes),
    resource,
    events: (span.events ?? []).map((e) => ({ name: String(e.name), timeNs: hrTimeNs(e.time) || startNs, attributes: plain(e.attributes) })),
    isRoot: !parentSpanId || Boolean(parent?.isRemote),
  };
}

function nanos(value: unknown): bigint {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number') return BigInt(Math.trunc(value));
  if (typeof value === 'string' && /^\s*-?\d+\s*$/.test(value)) return BigInt(value.trim());
  return 0n;
}

function fromOtlpSpan(span: Dict, resource: Dict): OtelSpan {
  const startNs = nanos(get(span, 'startTimeUnixNano'));
  const parent = hexId(get(span, 'parentSpanId'));
  return {
    traceId: hexId(get(span, 'traceId')),
    spanId: hexId(get(span, 'spanId')),
    parentSpanId: parent,
    name: idText(get(span, 'name')),
    startNs,
    endNs: nanos(get(span, 'endTimeUnixNano')) || startNs,
    attributes: otlpAttributes(get(span, 'attributes')),
    resource,
    events: asList(get(span, 'events')).map((e) => ({
      name: idText(get(e, 'name')),
      timeNs: nanos(get(e, 'timeUnixNano')) || startNs,
      attributes: otlpAttributes(get(e, 'attributes')),
    })),
    isRoot: !parent,
  };
}

function otlpAttributes(items: unknown): Dict {
  return Object.fromEntries(asList(items).filter((item) => has(item, 'key')).map((item) => [pyStr(item.key), otlpValue(get(item, 'value'))]));
}

/** An OTLP `AnyValue` as a JSON-native value (int64 arrives as a string). */
function otlpValue(value: unknown): unknown {
  if (!isDict(value)) return value;
  if (has(value, 'stringValue')) return value.stringValue;
  if (has(value, 'intValue')) {
    const n = BigInt(String(value.intValue));
    return n >= BigInt(Number.MIN_SAFE_INTEGER) && n <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(n) : (rawJSON?.(n.toString()) ?? Number(n));
  }
  if (has(value, 'boolValue')) return Boolean(value.boolValue);
  if (has(value, 'doubleValue')) return floatValue(Number(value.doubleValue));
  if (has(value, 'arrayValue')) return asList(get(value.arrayValue, 'values')).map(otlpValue);
  if (has(value, 'kvlistValue')) return otlpAttributes(get(value.kvlistValue, 'values'));
  if (has(value, 'bytesValue')) return value.bytesValue;
  return null;
}

const HEX = /^[0-9a-fA-F]*$/;
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

/** OTLP/JSON ids are hex; protobuf converted to JSON is base64. */
function hexId(value: unknown): string {
  const text = idText(value);
  if (HEX.test(text)) return text.toLowerCase();
  return BASE64.test(text) ? Buffer.from(text, 'base64').toString('hex') : text;
}

// ─── Grouping ─────────────────────────────────────────────────────────────

function spanAttr(span: OtelSpan, key: string): unknown {
  const value = get(span.attributes, key);
  return value == null ? get(span.resource, key) : value;
}

function firstAttr(spans: OtelSpan[], keys: readonly string[]): string | undefined {
  for (const key of keys) {
    for (const span of spans) {
      const value = spanAttr(span, key);
      if (value != null && value !== '') return pyStr(value);
    }
  }
  return undefined;
}

function bySpanOrder(a: OtelSpan, b: OtelSpan): number {
  if (a.startNs !== b.startNs) return a.startNs < b.startNs ? -1 : 1;
  if (a.endOrder !== undefined && b.endOrder !== undefined && a.endOrder !== b.endOrder) return a.endOrder - b.endOrder;
  if (a.endNs !== b.endNs) return a.endNs < b.endNs ? -1 : 1;
  return a.spanId < b.spanId ? -1 : a.spanId > b.spanId ? 1 : 0;
}

export interface GroupOptions {
  conversationResolver?: ConversationResolver;
  /** Caller-owned memory of each resolved trace's identity, so later spans of a trace without the identifying attributes land in the same conversation. */
  traces?: Map<string, SpanGroup>;
}

/** Spans grouped by conversation, in order of each conversation's first span. */
export function groupSpans(source: SpanSource, opts: GroupOptions = {}): SpanGroup[] {
  const spans = normalizeSpans(source).sort(bySpanOrder);
  const byTrace = new Map<string, OtelSpan[]>();
  for (const span of spans) {
    const list = byTrace.get(span.traceId);
    if (list) list.push(span);
    else byTrace.set(span.traceId, [span]);
  }

  const groups = new Map<string, SpanGroup>();
  for (const [traceId, traceSpans] of byTrace) {
    let sessionId = firstAttr(traceSpans, CONVERSATION_KEYS);
    if (sessionId === undefined && opts.conversationResolver) {
      for (const span of traceSpans) {
        const resolved = opts.conversationResolver(span);
        if (truthy(resolved)) {
          sessionId = pyStr(resolved);
          break;
        }
      }
    }
    let ownerId = firstAttr(traceSpans, OWNER_KEYS);
    let agentId = firstAttr(traceSpans, [AGENT_KEY]);
    const known = opts.traces?.get(traceId);
    if (known) {
      sessionId ||= known.sessionId;
      ownerId ||= known.ownerId;
      agentId ||= known.agentId;
    }
    sessionId ||= traceId;
    opts.traces?.set(traceId, { sessionId, ownerId, agentId, spans: [] });
    const key = JSON.stringify([agentId ?? '', sessionId]);
    const group = groups.get(key);
    if (!group) groups.set(key, { sessionId, ownerId, agentId, spans: [...traceSpans] });
    else {
      group.spans.push(...traceSpans);
      if (group.ownerId === undefined && ownerId !== undefined) group.ownerId = ownerId;
    }
  }
  for (const group of groups.values()) group.spans.sort(bySpanOrder);
  return [...groups.values()];
}

// ─── Message extraction ───────────────────────────────────────────────────

type PartKind = 'text' | 'reasoning' | 'tool_call' | 'tool_result';

interface Part {
  kind: PartKind;
  text: string;
  callId: string;
  name: string;
  value?: unknown;
}

interface Message {
  role: string;
  parts: Part[];
  timeNs: bigint;
}

interface Item {
  kind: PartKind;
  role: string;
  timeNs: bigint;
  seq: number;
  traceId: string;
  text: string;
  callId: string;
  name: string;
  ordinal: number;
  /** Set on the call and result of a tool execution span. */
  toolSpanId: string;
  /** The model message this part came from (`{spanId}/{index}`); '' for tool spans. */
  message: string;
}

const part = (kind: PartKind, fields: Partial<Part> = {}): Part => ({ kind, text: '', callId: '', name: '', ...fields });

/** A JSON-encoded list/object attribute, decoded; anything else unchanged. */
function decode(value: unknown): unknown {
  if (typeof value === 'string' && /^[[{]/.test(value.trimStart())) {
    let decoded: unknown;
    try {
      decoded = parseJson(value);
    } catch {
      return value;
    }
    if (Array.isArray(decoded) || isDict(decoded)) return decoded;
  }
  return value;
}

function looksLikeBlock(block: unknown): boolean {
  return isDict(block) && ['type', 'text', 'toolUse', 'toolResult', 'reasoningContent', 'json'].some((k) => has(block, k));
}

/** Content that is a JSON-encoded list of content blocks (Strands events, OpenLLMetry multimodal), decoded; plain text unchanged. */
function maybeBlocks(content: unknown): unknown {
  if (typeof content === 'string' && content.trimStart().startsWith('[')) {
    const decoded = decode(content);
    if (Array.isArray(decoded) && decoded.length && decoded.every(looksLikeBlock)) return decoded;
  }
  return content;
}

function blockText(block: unknown): string | undefined {
  if (!isDict(block)) return undefined;
  if (typeof get(block, 'text') === 'string') return block.text;
  if (get(block, 'type') === 'text' && typeof get(block, 'content') === 'string') return block.content;
  if (has(block, 'json')) return toText(block.json);
  return undefined;
}

/** A tool payload as text: strings verbatim, a list of text blocks joined by newlines, anything else as compact JSON. */
export function payloadText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value) && value.length) {
    const texts = value.map(blockText);
    if (texts.every((t) => t !== undefined)) return texts.join('\n');
  }
  return value == null ? '' : toText(value);
}

function callPart(raw: unknown): Part | undefined {
  if (!isDict(raw)) return undefined;
  const call = has(raw, 'tool_call') ? raw.tool_call : raw; // OpenInference wraps each call
  if (!isDict(call)) return undefined;
  const fn = isDict(get(call, 'function')) ? call.function : {};
  const name = first(call, 'name');
  let args = first(call, 'arguments', 'input');
  if (args == null) args = first(fn, 'arguments');
  return part('tool_call', {
    callId: idText(first(call, 'id', 'call_id', 'toolUseId')),
    name: idText(truthy(name) ? name : first(fn, 'name')),
    value: args,
  });
}

function blockPart(block: unknown): Part | undefined {
  if (typeof block === 'string') return part('text', { text: block });
  if (!isDict(block)) return undefined;
  const kind = get(block, 'type');
  if (has(block, 'toolUse')) {
    const use = truthy(block.toolUse) ? block.toolUse : {};
    return part('tool_call', { callId: idText(get(use, 'toolUseId')), name: idText(get(use, 'name')), value: get(use, 'input') });
  }
  if (has(block, 'toolResult')) {
    const result = truthy(block.toolResult) ? block.toolResult : {};
    return part('tool_result', { callId: idText(get(result, 'toolUseId')), value: get(result, 'content') });
  }
  if (has(block, 'reasoningContent')) {
    const reasoning = truthy(block.reasoningContent) ? block.reasoningContent : {};
    const text = get(truthy(get(reasoning, 'reasoningText')) ? reasoning.reasoningText : {}, 'text');
    return part('reasoning', { text: idText(text) });
  }
  // Gemini parts (Google ADK): snake_case from Python, camelCase from the other SDKs.
  const geminiCall = first(block, 'function_call', 'functionCall');
  if (isDict(geminiCall)) {
    return part('tool_call', { callId: idText(get(geminiCall, 'id')), name: idText(get(geminiCall, 'name')), value: get(geminiCall, 'args') });
  }
  const geminiResponse = first(block, 'function_response', 'functionResponse');
  if (isDict(geminiResponse)) {
    return part('tool_result', {
      callId: idText(get(geminiResponse, 'id')),
      name: idText(get(geminiResponse, 'name')),
      value: get(geminiResponse, 'response'),
    });
  }
  if (get(block, 'thought') === true && typeof get(block, 'text') === 'string') return part('reasoning', { text: block.text });
  if (CALL_TYPES.has(kind)) return callPart(block);
  if (RESULT_TYPES.has(kind)) {
    return part('tool_result', {
      callId: idText(first(block, 'id', 'call_id', 'tool_use_id', 'toolUseId')),
      name: idText(get(block, 'name')),
      value: first(block, ...RESULT_FIELDS),
    });
  }
  if (REASONING_TYPES.has(kind)) return part('reasoning', { text: idText(first(block, 'content', 'text', 'thinking')) });
  if (kind == null || TEXT_TYPES.has(kind)) {
    const text = has(block, 'json') ? undefined : blockText(block);
    return text === undefined ? undefined : part('text', { text });
  }
  return undefined; // images, files, blobs, uris carry no text
}

function contentParts(content: unknown): Part[] {
  content = maybeBlocks(content);
  if (content == null) return [];
  if (typeof content === 'string') return [part('text', { text: content })];
  return asList(content).map(blockPart).filter((p): p is Part => p !== undefined);
}

function role(value: unknown, fallback = 'assistant'): string {
  const r = pyStr(truthy(value) ? value : fallback).toLowerCase();
  if (USER_ROLES.has(r)) return 'user';
  if (TOOL_ROLES.has(r)) return 'tool';
  if (SKIPPED_ROLES.has(r)) return 'system';
  return 'assistant';
}

/** One message object (any convention's field names) → `Message`. */
function message(raw: unknown, timeNs: bigint, fallbackRole = 'assistant'): Message | undefined {
  if (!isDict(raw)) return undefined;
  const r = role(get(raw, 'role'), fallbackRole);
  const content = get(raw, 'parts') != null ? raw.parts : get(raw, 'content');
  let parts = contentParts(content);
  parts.push(...asList(decode(get(raw, 'tool_calls'))).map(callPart).filter((p): p is Part => p !== undefined));
  if (r === 'tool' && !parts.some((p) => p.kind === 'tool_result')) {
    // A tool message is the result of one call: its whole content is the payload.
    parts = [part('tool_result', { callId: idText(first(raw, 'tool_call_id', 'id')), name: idText(get(raw, 'name')), value: maybeBlocks(content) })];
  }
  return { role: r, parts, timeNs };
}

function messages(raw: unknown, timeNs: bigint, firstOnly = false): Message[] {
  const items = asList(decode(raw));
  return (firstOnly ? items.slice(0, 1) : items).map((item) => message(item, timeNs)).filter((m): m is Message => m !== undefined);
}

function eventAttr(span: OtelSpan, key: string): unknown {
  const value = get(span.attributes, key);
  if (value != null) return value;
  for (let i = span.events.length - 1; i >= 0; i--) if (has(span.events[i].attributes, key)) return span.events[i].attributes[key];
  return undefined;
}

function semconvMessages(span: OtelSpan): Message[] | undefined {
  const inputs = eventAttr(span, 'gen_ai.input.messages');
  const outputs = eventAttr(span, 'gen_ai.output.messages');
  if (inputs == null && outputs == null) return undefined;
  return [...messages(inputs, span.startNs), ...messages(outputs, span.endNs, true)];
}

const EVENT_ROLES: Record<string, string> = {
  'gen_ai.system.message': 'system',
  'gen_ai.user.message': 'user',
  'gen_ai.assistant.message': 'assistant',
  'gen_ai.tool.message': 'tool',
};

function eventMessages(span: OtelSpan): Message[] | undefined {
  let found = false;
  const out: Message[] = [];
  for (const event of span.events) {
    const attrs = event.attributes;
    let m: Message | undefined;
    if (Object.hasOwn(EVENT_ROLES, event.name)) {
      found = true;
      m = message({ ...attrs, role: truthy(get(attrs, 'role')) ? attrs.role : EVENT_ROLES[event.name] }, event.timeNs);
    } else if (event.name === 'gen_ai.choice') {
      found = true;
      // Python `index in (None, 0, "0")`: also 0.0 and False.
      const index = get(attrs, 'index');
      const scalar = typeof index === 'number' || typeof index === 'boolean' || isRawJSON(index);
      if (!(index == null || index === '0' || (scalar && !truthy(index)))) continue;
      const decoded = decode(get(attrs, 'message'));
      const raw: Dict = isDict(decoded) ? { ...decoded } : { content: decoded };
      if (!has(raw, 'tool_calls')) raw.tool_calls = get(attrs, 'tool_calls');
      m = message(raw, event.timeNs);
    } else if (event.name === 'gen_ai.content.prompt') {
      found = true;
      out.push(...messages(get(attrs, 'gen_ai.prompt'), event.timeNs));
      continue;
    } else if (event.name === 'gen_ai.content.completion') {
      found = true;
      const choices = asList(decode(get(attrs, 'gen_ai.completion'))).map((c) => (isDict(c) && has(c, 'message') ? c.message : c));
      out.push(...messages(choices, event.timeNs, true));
      continue;
    } else {
      continue;
    }
    if (m) out.push(m);
  }
  return found ? out : undefined;
}

/** `{prefix}{i}.a.{j}.b` flattened attributes rebuilt as nested lists/objects. */
function indexed(attributes: Dict, prefix: string): any[] {
  const tree: Dict = {};
  for (const [key, value] of Object.entries(attributes)) {
    if (!key.startsWith(prefix)) continue;
    const path = key.slice(prefix.length).split('.');
    const leaf = path.pop()!;
    let node = tree;
    for (const p of path) {
      let child = get(node, p);
      if (!isDict(child)) {
        child = {};
        put(node, p, child);
      }
      node = child;
    }
    put(node, leaf, value);
  }
  const listed = listify(tree);
  return Array.isArray(listed) ? listed : [];
}

function listify(node: unknown): unknown {
  if (!isDict(node)) return node;
  const keys = Object.keys(node);
  if (keys.length && keys.every((k) => /^\d+$/.test(k))) {
    return keys.sort((a, b) => Number(a) - Number(b)).map((k) => listify(node[k]));
  }
  return Object.fromEntries(keys.map((k) => [k, listify(node[k])]));
}

function openllmetryMessages(span: OtelSpan): Message[] | undefined {
  const prompts = indexed(span.attributes, 'gen_ai.prompt.');
  const completions = indexed(span.attributes, 'gen_ai.completion.');
  if (!prompts.length && !completions.length) return undefined;
  return [...messages(prompts, span.startNs), ...messages(completions, span.endNs, true)];
}

function openinferenceMessage(entry: unknown): unknown {
  let m = get(entry, 'message');
  if (!isDict(m)) return undefined;
  if (get(m, 'content') == null && get(m, 'contents') != null) {
    m = { ...m, content: asList(m.contents).filter(isDict).map((c) => (has(c, 'message_content') ? c.message_content : c)) };
  }
  return m;
}

function openinferenceMessages(span: OtelSpan): Message[] | undefined {
  const inputs = indexed(span.attributes, 'llm.input_messages.').map(openinferenceMessage);
  const outputs = indexed(span.attributes, 'llm.output_messages.').map(openinferenceMessage);
  if (!inputs.length && !outputs.length) return undefined;
  return [...messages(inputs, span.startNs), ...messages(outputs, span.endNs, true)];
}

function adkMessages(span: OtelSpan): Message[] | undefined {
  const request = decode(get(span.attributes, ADK_REQUEST));
  const response = decode(get(span.attributes, ADK_RESPONSE));
  const contents = isDict(request) ? get(request, 'contents') : undefined;
  const content = isDict(response) ? get(response, 'content') : undefined;
  if (!truthy(contents) && !truthy(content)) return undefined;
  return [...messages(contents, span.startNs), ...messages(content, span.endNs, true)];
}

const CONVENTIONS = [semconvMessages, eventMessages, openllmetryMessages, openinferenceMessages, adkMessages];

function isToolSpan(span: OtelSpan): boolean {
  const kind = get(span.attributes, 'openinference.span.kind');
  return get(span.attributes, 'gen_ai.operation.name') === 'execute_tool' || idText(kind).toUpperCase() === 'TOOL';
}

/**
 * `[arguments, result]` of a tool span, from attributes (GenAI semconv,
 * OpenInference, Google ADK), then legacy events (Strands: `gen_ai.tool.message`
 * in, `gen_ai.choice` out), then semconv messages. Undefined where absent.
 */
function toolSpanParts(span: OtelSpan): [unknown, unknown] {
  const attrs = span.attributes;
  let args = first(attrs, 'gen_ai.tool.call.arguments', 'input.value', ADK_TOOL_ARGS);
  let result = first(attrs, 'gen_ai.tool.call.result', 'output.value', ADK_TOOL_RESPONSE);
  for (const event of span.events) {
    if (args == null && event.name === 'gen_ai.tool.message') args = get(event.attributes, 'content');
    if (result == null && event.name === 'gen_ai.choice') result = get(event.attributes, 'message');
  }
  if (args == null || result == null) {
    for (const m of semconvMessages(span) ?? []) {
      for (const p of m.parts) {
        if (args == null && p.kind === 'tool_call') args = p.value;
        if (result == null && p.kind === 'tool_result') result = p.value;
      }
    }
  }
  return [toolArguments(args), maybeBlocks(toolResult(result))];
}

/**
 * OpenInference LlamaIndex / DSPy TOOL spans record the bound call,
 * `{"kwargs": {...}}` (`{"args": [], "kwargs": {...}}`): the arguments are the kwargs.
 */
function toolArguments(args: unknown): unknown {
  const decoded = decode(args);
  if (isDict(decoded)) {
    const keys = Object.keys(decoded);
    const kwargs = decoded.kwargs;
    const positional = decoded.args;
    const emptyArgs = positional == null || (Array.isArray(positional) && positional.length === 0);
    if (keys.length && keys.every((k) => k === 'args' || k === 'kwargs') && isDict(kwargs) && emptyArgs) return kwargs;
  }
  return args;
}

/**
 * A LlamaIndex `ToolOutput` (OpenInference `output.value`) is what the model
 * sees: its `blocks`. A JSON-encoded string (crewAI's `gen_ai.tool.call.result`)
 * is the string.
 */
function toolResult(result: unknown): unknown {
  const decoded = decode(result);
  if (isDict(decoded) && 'raw_output' in decoded && Array.isArray(decoded.blocks)) return decoded.blocks;
  if (typeof result === 'string' && result.startsWith('"')) {
    try {
      const text: unknown = JSON.parse(result);
      if (typeof text === 'string') return text;
    } catch {
      return result;
    }
  }
  return result;
}

// ─── Records ──────────────────────────────────────────────────────────────

function spanItems(span: OtelSpan, nextSeq: () => number): Item[] {
  const items: Item[] = [];
  const item = (kind: PartKind, itemRole: string, timeNs: bigint, fields: Partial<Item> = {}): Item => ({
    kind,
    role: itemRole,
    timeNs,
    seq: nextSeq(),
    traceId: span.traceId,
    text: '',
    callId: '',
    name: '',
    ordinal: 0,
    toolSpanId: '',
    message: '',
    ...fields,
  });
  if (isToolSpan(span)) {
    let name = idText(first(span.attributes, 'gen_ai.tool.name', 'tool.name'));
    if (!name && idText(get(span.attributes, 'openinference.span.kind')).toUpperCase() === 'TOOL') {
      const suffix = ['.__call__', '.acall'].find((s) => span.name.endsWith(s));
      name = suffix ? span.name.slice(0, -suffix.length) : '';
    }
    const callId = idText(first(span.attributes, 'gen_ai.tool.call.id', 'tool_call.id'));
    const [args, result] = toolSpanParts(span);
    items.push(item('tool_call', 'assistant', span.startNs, { text: args == null ? '' : toText(args), callId, name, toolSpanId: span.spanId }));
    if (result != null) {
      items.push(item('tool_result', 'tool', span.endNs, { text: payloadText(result), callId, name, toolSpanId: span.spanId }));
    }
  } else {
    let found: Message[] = [];
    for (const parse of CONVENTIONS) {
      const parsed = parse(span);
      if (parsed !== undefined) {
        found = parsed;
        break;
      }
    }
    const unanswered: string[] = [];
    for (const [index, m] of found.entries()) {
      if (m.role === 'system') continue;
      const message = `${span.spanId}/${index}`;
      for (let p of m.parts) {
        if ((p.kind === 'text' || p.kind === 'reasoning') && !p.text) continue;
        if (p.kind === 'text' && m.role === 'tool') p = part('tool_result', { value: p.text });
        if (p.kind === 'text') items.push(item('text', m.role === 'user' ? 'user' : 'assistant', m.timeNs, { text: p.text, message }));
        else if (p.kind === 'reasoning') items.push(item('reasoning', 'assistant', m.timeNs, { text: p.text, message }));
        else if (p.kind === 'tool_call') {
          items.push(item('tool_call', 'assistant', m.timeNs, { text: p.value == null ? '' : toText(p.value), callId: p.callId, name: p.name, message }));
          if (p.callId) unanswered.push(p.callId);
        } else {
          // A result without an id answers the oldest unanswered call before it.
          const callId = p.callId || (unanswered[0] ?? '');
          const at = unanswered.indexOf(callId);
          if (at >= 0) unanswered.splice(at, 1);
          items.push(item('tool_result', 'tool', m.timeNs, { text: payloadText(p.value), callId, name: p.name }));
        }
      }
    }
  }
  // Ordinals count identical content earlier in this span's transcript.
  const counts = new Map<string, number>();
  for (const i of items) {
    const key = JSON.stringify([i.kind, i.role, i.name, i.text]);
    i.ordinal = counts.get(key) ?? 0;
    counts.set(key, i.ordinal + 1);
  }
  return items;
}

/** Python `==` over decoded JSON values. */
function jsonEqual(a: unknown, b: unknown): boolean {
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => jsonEqual(v, b[i]));
  }
  if (isDict(a) || isDict(b)) {
    if (!isDict(a) || !isDict(b)) return false;
    const keys = Object.keys(a);
    return keys.length === Object.keys(b).length && keys.every((k) => Object.hasOwn(b, k) && jsonEqual(a[k], b[k]));
  }
  // Python: True == 1 and False == 0.
  const scalar = (v: unknown) => (typeof v === 'boolean' ? Number(v) : v);
  return scalar(a) === scalar(b);
}

/** Equal as text, or as JSON (instrumentations differ in spacing and key order). */
function sameJson(a: string, b: string): boolean {
  if (a === b) return true;
  try {
    return jsonEqual(JSON.parse(a), JSON.parse(b));
  } catch {
    return false;
  }
}

/**
 * A tool span can start before the model span that issued its call has ended,
 * and the model's output message is stamped at that end. The call keeps the
 * tool span's time, so the parts of the issuing message before the call (its
 * reasoning or text) move back to that time: they never sort after the call.
 */
function keepIssuingMessageFirst(items: Item[]): void {
  const toolSpanCalls = new Map<string, Item>();
  for (const i of items) if (i.kind === 'tool_call' && i.callId && i.toolSpanId && !toolSpanCalls.has(i.callId)) toolSpanCalls.set(i.callId, i);
  for (const call of items) {
    if (call.kind !== 'tool_call' || !call.callId || call.toolSpanId || !call.message) continue;
    const early = toolSpanCalls.get(call.callId);
    if (!early || early.timeNs >= call.timeNs) continue;
    for (const part of items) {
      if (part.message === call.message && part.seq < call.seq && part.timeNs > early.timeNs) part.timeNs = early.timeNs;
    }
  }
}

function byItemOrder(a: Item, b: Item): number {
  if (a.timeNs !== b.timeNs) return a.timeNs < b.timeNs ? -1 : 1;
  return a.seq - b.seq;
}

/** Give an id-less tool span (OpenInference TOOL spans) the id of the earliest unclaimed model-issued call with the same name and arguments. */
function claimToolSpanIds(items: Item[]): void {
  const calls = items.filter((i) => i.kind === 'tool_call' && i.callId && !i.toolSpanId);
  const claimed = new Set<string>();
  for (const item of [...items].sort(byItemOrder)) {
    if (item.kind !== 'tool_call' || !item.toolSpanId || item.callId) continue;
    const match = calls.find((c) => !claimed.has(c.callId) && c.name === item.name && (!item.text || sameJson(c.text, item.text)));
    if (!match) continue;
    claimed.add(match.callId);
    for (const sibling of items) if (sibling.toolSpanId === item.toolSpanId) sibling.callId = match.callId;
  }
}

/** Every ancestor of a span in `contentSpans` ("innermost content wins"). Keys are `traceId/spanId`. */
function supersededSpans(spans: OtelSpan[], contentSpans: OtelSpan[]): Set<string> {
  const parents = new Map<string, string>();
  for (const s of spans) if (s.parentSpanId) parents.set(`${s.traceId}/${s.spanId}`, s.parentSpanId);
  const superseded = new Set<string>();
  for (const span of contentSpans) {
    let parent = parents.get(`${span.traceId}/${span.spanId}`) ?? '';
    while (parent && !superseded.has(`${span.traceId}/${parent}`)) {
      superseded.add(`${span.traceId}/${parent}`);
      parent = parents.get(`${span.traceId}/${parent}`) ?? '';
    }
  }
  return superseded;
}

/** Stable id for content without a native id: `otel-` + 32 hex of SHA-256 over the U+001F-joined key. */
export function derivedId(sessionId: string, kind: string, itemRole: string, name: string, text: string, ordinal: number): string {
  const key = [sessionId, kind, itemRole, name, text, String(ordinal)].join('\x1f');
  return `otel-${createHash('sha256').update(key, 'utf8').digest('hex').slice(0, 32)}`;
}

export interface RecordsFromSpansOptions {
  sessionId: string;
  agentId: string;
  ownerParticipantId: string;
  agentParticipantId: string;
  /** Caller-owned ids already emitted for this conversation: skipped, and the new ids are added. */
  seen?: Set<string>;
}

/** Map one conversation's spans to records, each message once, in time order. */
export function recordsFromSpans(spans: Iterable<OtelSpan>, opts: RecordsFromSpansOptions): AceRecord[] {
  let counter = 0;
  const nextSeq = () => counter++;
  const ordered = [...spans].sort(bySpanOrder);
  const perSpan = ordered.map((span) => [span, spanItems(span, nextSeq)] as const);
  const superseded = supersededSpans(
    ordered,
    perSpan.filter(([s, found]) => found.length && !isToolSpan(s)).map(([s]) => s),
  );
  const items = perSpan
    .filter(([span]) => isToolSpan(span) || !superseded.has(`${span.traceId}/${span.spanId}`))
    .flatMap(([, found]) => found);
  claimToolSpanIds(items);
  keepIssuingMessageFirst(items);
  const names = new Map<string, string>();
  for (const i of items) if (i.kind === 'tool_call' && i.callId && i.name) names.set(i.callId, i.name);
  const sorted = [...items].sort(byItemOrder);
  const payloads = new Map<string, string>();
  for (const i of sorted) {
    const key = `${i.kind}/${i.callId}`;
    if (i.callId && i.text && !payloads.has(key)) payloads.set(key, i.text);
  }

  const records: AceRecord[] = [];
  const emitted = new Set<string>();
  let last = -Infinity;
  for (const item of sorted) {
    const eventId = item.callId
      ? item.kind === 'tool_call'
        ? item.callId
        : `${item.callId}-result`
      : derivedId(opts.sessionId, item.kind, item.role, item.name, item.text, item.ordinal);
    if (emitted.has(eventId) || opts.seen?.has(eventId)) continue;
    emitted.add(eventId);
    // Beacon keeps milliseconds; keep record order strict at that resolution.
    let at = Number(item.timeNs / 1_000_000n);
    if (at <= last) at = last + 1;
    last = at;
    const name = item.name || names.get(item.callId) || '';
    if (item.callId && !item.text) item.text = payloads.get(`${item.kind}/${item.callId}`) ?? '';
    const base = { event_id: eventId, session_id: opts.sessionId, agent_id: opts.agentId, interaction_id: item.traceId, timestamp: new Date(at) };
    const agent = { ...base, participant_id: opts.agentParticipantId };
    if (item.kind === 'text' && item.role === 'user') {
      records.push({ ...base, event_type: 'user_message', participant_id: opts.ownerParticipantId, content: item.text });
    } else if (item.kind === 'text') {
      records.push({ ...agent, event_type: 'agent_response', content: item.text });
    } else if (item.kind === 'reasoning') {
      records.push({ ...agent, event_type: 'agent_reasoning', category: 'Trace', variable: { OutputValueText: item.text } });
    } else if (item.kind === 'tool_call') {
      records.push({ ...agent, event_type: 'tool_call', category: 'Trace', variable: { Name: name, InputValueText: item.text } });
    } else {
      records.push({ ...agent, event_type: 'tool_result', category: 'Trace', variable: { Name: name, OutputValueText: item.text } });
    }
  }
  if (opts.seen) for (const id of emitted) opts.seen.add(id);
  return records;
}

export interface ConversationsFromSpansOptions {
  agentId: string;
  /** Owner when no span names one. Default "default". */
  ownerId?: string;
  conversationResolver?: ConversationResolver;
}

/**
 * Pure end-to-end mapping: spans → one `OtelConversation` per conversation,
 * with participants `owner` / `agent` (the plain ids) exactly as the
 * lifecycle registers them.
 */
export function conversationsFromSpans(source: SpanSource, opts: ConversationsFromSpansOptions): OtelConversation[] {
  return groupSpans(source, { conversationResolver: opts.conversationResolver }).map((group) => {
    const ownerId = group.ownerId ?? opts.ownerId ?? 'default';
    const agentId = group.agentId ?? opts.agentId;
    return {
      sessionId: group.sessionId,
      ownerId,
      agentId,
      records: recordsFromSpans(group.spans, {
        sessionId: group.sessionId,
        agentId,
        ownerParticipantId: ownerId,
        agentParticipantId: agentId,
      }),
    };
  });
}
