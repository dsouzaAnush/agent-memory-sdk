// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

/**
 * Any-LLM-API adapter: chat messages in, memory tools out. TypeScript only:
 * the Python SDK has no counterpart. Holds no credentials: each call passes
 * the end user's `auth`.
 *
 * For code that calls a model API directly (OpenAI Chat Completions and its
 * look-alikes, Anthropic Messages and Message Batches, Gemini, Bedrock
 * Converse, the Vercel AI SDK message shape, OpenAI Responses / Conversations,
 * Realtime, Assistants and Batch) or runs a framework without its own adapter. Nothing here imports a provider SDK. A Chat Completions loop:
 *
 *   const ace = new MessagesAdapter({ agentId: 'support-bot' });
 *   const messages: ChatCompletionMessageParam[] = [
 *     { role: 'system', content: await ace.instructions('Be brief.', sessionId, { auth }) },
 *     { role: 'user', content: 'Where is my order?' },
 *   ];
 *   while (true) {
 *     const reply = await openai.chat.completions.create({ model, messages, tools: ace.tools('openai_chat') });
 *     const message = reply.choices[0].message;
 *     messages.push(message);
 *     if (!message.tool_calls?.length) break;
 *     for (const call of message.tool_calls) {
 *       if (call.type !== 'function') continue;
 *       const payload = await ace.callTool(call.function.name, call.function.arguments, { sessionId, auth });
 *       messages.push(ace.toolResultMessage(call.id, payload, { format: 'openai_chat' }));
 *     }
 *   }
 *   await ace.ingestMessages(messages, { sessionId, auth });
 *   await ace.release(auth); // when that user is done
 *   await ace.close();       // on shutdown
 *
 * `ingestMessages` takes the whole history every turn: ids are stable per
 * position, so only messages the conversation hasn't sent go out. To map only
 * the new tail, pass `offset` as its start index. One POST per call with new
 * messages.
 */
import { batchConversations, FORMATS, recordsFromMessages, type MessageFormat } from '../mappers/messages.ts';
import { toText } from '../mappers/responses-items.ts';
import type { AceRecord } from '../models.ts';
import { RuntimeAdapter, defaultContextFormatter, type AdapterOptions, type CallOptions, type ContextFormatter } from '../runtime.ts';
import { toolSpecs, type ToolParametersSchema } from '../tool-specs.ts';

export { batchConversations, detectFormat, type MessageFormat } from '../mappers/messages.ts';

export const MESSAGE_FORMATS = ['auto', ...FORMATS] as const;
export const TOOL_FORMATS = ['openai_chat', 'responses', 'realtime', 'assistants', 'anthropic', 'gemini', 'bedrock', 'json_schema'] as const;
export type ToolFormat = (typeof TOOL_FORMATS)[number];
export const TOOL_RESULT_FORMATS = ['openai_chat', 'responses', 'realtime', 'assistants', 'anthropic', 'gemini', 'bedrock'] as const;
export type ToolResultFormat = (typeof TOOL_RESULT_FORMATS)[number];

/** A memory tool's JSON schema, typed so it is assignable to each SDK's open schema type. */
export type ToolSchema = { [K in keyof ToolParametersSchema]: ToolParametersSchema[K] };

/** One tool definition per format, in the exact shape each API's `tools` parameter takes. */
export interface ToolDefinitions {
  /** Chat Completions and look-alikes (strict function tools). */
  openai_chat: { type: 'function'; function: { name: string; description: string; parameters: ToolSchema; strict: true } };
  /** OpenAI Responses function tools. */
  responses: { type: 'function'; name: string; description: string; parameters: ToolSchema; strict: true };
  /** Realtime session function tools (`session.tools`; no `strict`). */
  realtime: { type: 'function'; name: string; description: string; parameters: ToolSchema };
  /** Assistants function tools (same shape as `openai_chat`). */
  assistants: { type: 'function'; function: { name: string; description: string; parameters: ToolSchema; strict: true } };
  /** Anthropic Messages API custom tools. */
  anthropic: { name: string; description: string; input_schema: ToolSchema };
  /** One Gemini `Tool` holding every function declaration (`config.tools` in google-genai). */
  gemini: { functionDeclarations: Array<{ name: string; description: string; parametersJsonSchema: ToolSchema }> };
  /** Bedrock Converse `toolSpec` entries, for `toolConfig: { tools }`. */
  bedrock: { toolSpec: { name: string; description: string; inputSchema: { json: ToolSchema } } };
  /** Plain `{name, description, parameters}`. */
  json_schema: { name: string; description: string; parameters: ToolSchema };
}

/** A `callTool` payload in the shape each API takes it back. */
export interface ToolResultMessages {
  /** A message to append. */
  openai_chat: { role: 'tool'; tool_call_id: string; content: string };
  /** An input item to append. */
  responses: { type: 'function_call_output'; call_id: string; output: string };
  /** An item: send it as `conversation.item.create`. */
  realtime: { type: 'function_call_output'; call_id: string; output: string };
  /** A tool output for `runs.submitToolOutputs({ tool_outputs })`. */
  assistants: { tool_call_id: string; output: string };
  /** A content block: put all of a turn's results in one `user` message. */
  anthropic: { type: 'tool_result'; tool_use_id: string; content: string };
  /** A content block: put all of a turn's results in one `user` message. */
  bedrock: { toolResult: { toolUseId: string; content: Array<{ json: unknown }> } };
  /** A part (`name` required). */
  gemini: { functionResponse: { id?: string; name: string; response: Record<string, unknown> } };
}

export interface IngestMessagesOptions extends CallOptions {
  /** Conversation id. Reuse it across turns to keep one conversation. */
  sessionId: string;
  /** Wire format of `messages`; default "auto" (detected from their shape). */
  format?: MessageFormat | 'auto';
  /** Fixed turn id for every record. Unset: each user message opens a turn. */
  interactionId?: string;
  /** Index of `messages[0]` in the full history, so a re-sent tail keeps its ids. Default 0. */
  offset?: number;
  /** Fallback id prefix for messages without their own id (`{idPrefix}-{offset + index}`). Default `sessionId`. */
  idPrefix?: string;
}

export interface RecordsFromMessagesOptions extends Omit<IngestMessagesOptions, 'auth'> {
  /** Stamps the first record (default now); each next one is 1 ms later. */
  timestamp?: Date;
}

export interface BatchResultsOptions extends CallOptions {
  /** Session id per request; default the `custom_id`. */
  sessionId?: (customId: string) => string;
  /** Wire format of the messages; default "auto". */
  format?: MessageFormat | 'auto';
}

export interface CallToolOptions extends CallOptions {
  sessionId: string;
  /** Advertised context-pack ids: the catalog until the server's loads. */
  contextPacks?: string[];
  /** Fixed pack params merged into every pack call. */
  paramDefaults?: Record<string, unknown>;
  timeoutMs?: number;
}

function toolDefinition<F extends ToolFormat>(format: F, name: string, description: string, schema: ToolSchema): ToolDefinitions[F];
function toolDefinition(format: ToolFormat, name: string, description: string, schema: ToolSchema): ToolDefinitions[ToolFormat] {
  switch (format) {
    case 'openai_chat':
    case 'assistants':
      return { type: 'function', function: { name, description, parameters: schema, strict: true } };
    case 'responses':
      return { type: 'function', name, description, parameters: schema, strict: true };
    case 'realtime':
      return { type: 'function', name, description, parameters: schema };
    case 'anthropic':
      return { name, description, input_schema: schema };
    case 'gemini':
      // parametersJsonSchema takes full JSON Schema (`parameters` is an OpenAPI
      // subset); camelCase is what REST needs and @google/genai also accepts.
      return { functionDeclarations: [{ name, description, parametersJsonSchema: schema }] };
    case 'bedrock':
      return { toolSpec: { name, description, inputSchema: { json: schema } } };
    default:
      return { name, description, parameters: schema };
  }
}

/**
 * A `callTool` payload in the shape the API takes it back: a message to append
 * for `openai_chat` and `responses`; an item for `realtime` (send it as
 * `conversation.item.create`); a tool output for `assistants`; a content block
 * for `anthropic` and `bedrock` (put all of a turn's results in one `user`
 * message); a part for `gemini` (`name` required there).
 */
export function toolResultMessage<F extends ToolResultFormat = 'openai_chat'>(
  callId: string,
  payload: unknown,
  opts?: { format?: F; name?: string },
): ToolResultMessages[F];
export function toolResultMessage(
  callId: string,
  payload: unknown,
  { format = 'openai_chat', name = '' }: { format?: ToolResultFormat; name?: string } = {},
): ToolResultMessages[ToolResultFormat] {
  switch (format) {
    case 'openai_chat':
      return { role: 'tool', tool_call_id: callId, content: toText(payload) };
    case 'responses':
    case 'realtime':
      return { type: 'function_call_output', call_id: callId, output: toText(payload) };
    case 'assistants':
      return { tool_call_id: callId, output: toText(payload) };
    case 'anthropic':
      return { type: 'tool_result', tool_use_id: callId, content: toText(payload) };
    case 'bedrock':
      return { toolResult: { toolUseId: callId, content: [{ json: payload }] } };
    case 'gemini': {
      const response = isPlainObject(payload) ? payload : { result: payload };
      return { functionResponse: { ...(callId ? { id: callId } : {}), name, response } };
    }
    default:
      throw new Error(`Unknown tool result format '${String(format)}'; expected one of ${TOOL_RESULT_FORMATS.join(', ')}.`);
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Framework-neutral adapter — one instance per agent, many conversations and
 * users. Accepts every `AdapterOptions` field (agentId, contextMode,
 * callbacks, ...). In "auto" mode `instructions` carries FAST context, read
 * once per conversation.
 */
export class MessagesAdapter extends RuntimeAdapter {
  constructor(opts: AdapterOptions) {
    super('MessagesAdapter', 'Messages', opts);
  }

  // ── Memory tools ──

  /**
   * `recall_customer_context` and `get_context_pack` (unless
   * `contextPackTool: false`) as tool definitions, ready for the API's
   * `tools` parameter (see `ToolDefinitions` for each format). Gemini gets one
   * `Tool` holding both declarations.
   *
   * Definitions are data, not bound to a conversation: run the calls the model
   * makes with `callTool`, which takes the session and owner.
   */
  tools<F extends ToolFormat = 'openai_chat'>(
    format?: F,
    opts: {
      /** Fallback pack ids, listed in `instructions()` until the server's catalog loads; pass the same to `callTool`. */ contextPacks?: string[];
      contextPackTool?: boolean;
    } = {},
  ): Array<ToolDefinitions[F]> {
    const fmt = format ?? 'openai_chat';
    if (!(TOOL_FORMATS as readonly string[]).includes(fmt)) {
      throw new Error(`Unknown tool format '${fmt}'; expected one of ${TOOL_FORMATS.join(', ')}.`);
    }
    const specs = toolSpecs(opts.contextPackTool ?? true);
    // Pinned so `instructions()`'s catalog lists the same fallback ids the tool accepts.
    if (specs.length > 1 && opts.contextPacks?.length) this.runtime.pinPacks(opts.contextPacks, 'MessagesAdapter');
    if (fmt === 'gemini') {
      const functionDeclarations = specs.flatMap((s) => toolDefinition('gemini', s.name, s.description, s.parameters).functionDeclarations);
      return [{ functionDeclarations }] as Array<ToolDefinitions[F]>;
    }
    return specs.map((s) => toolDefinition(fmt, s.name, s.description, s.parameters)) as Array<ToolDefinitions[F]>;
  }

  /**
   * Run a memory tool call (`args` as an object or JSON text) and return its
   * JSON-safe payload. `null` when `name` is not a memory tool, so callers can
   * dispatch their own tools after it.
   *
   * Never throws for a failed read: recall answers `{"userContext": []}` and a
   * context pack a `not_ready` / `invalid_pack` status.
   */
  async callTool(
    name: string,
    args: Record<string, unknown> | string | null | undefined,
    { sessionId, auth, ownerId, contextPacks, paramDefaults, timeoutMs }: CallToolOptions,
  ): Promise<Record<string, unknown> | null> {
    const packs = { validPackIds: contextPacks ?? [], paramDefaults, timeoutMs };
    return (await this.runtime.callTool(name, args ?? undefined, sessionId, { auth, ownerId }, packs)) ?? null;
  }

  /** A `callTool` payload in the shape the API takes it back (see `toolResultMessage`). */
  toolResultMessage<F extends ToolResultFormat = 'openai_chat'>(callId: string, payload: unknown, opts?: { format?: F; name?: string }): ToolResultMessages[F] {
    return toolResultMessage(callId, payload, opts);
  }

  // ── Instructions ──

  /**
   * `base` plus the conversation's FAST context in "auto" mode, then the
   * context-pack instruction and `[Available context packs]` catalog (either
   * mode, as on the official adapters; `contextPackTool: false` leaves them out).
   *
   * Call it every turn for the system prompt: a raw API keeps nothing between
   * calls, so the one read per conversation is cached and appended each time.
   * Best-effort: a failed read leaves `base` alone.
   */
  async instructions(
    base: string,
    sessionId: string,
    {
      auth,
      ownerId,
      formatter = defaultContextFormatter,
      contextPackTool = true,
    }: CallOptions & { formatter?: ContextFormatter; contextPackTool?: boolean } = {},
  ): Promise<string> {
    const resolved = await this.runtime.resolve(sessionId, { auth, ownerId }, false);
    // The context read and the catalog fetch run together.
    const [seeded, packs] = await Promise.all([
      this.runtime.seededContext(resolved, formatter),
      contextPackTool ? this.runtime.contextPackBlock(resolved) : '',
    ]);
    return [base, seeded, packs].filter(Boolean).join('\n\n');
  }

  // ── Ingest ──

  /**
   * Ingest a chat history (plain objects or SDK messages) for `auth`'s user.
   * Resolves to its records once delivery is scheduled; delivery is non-blocking.
   *
   * Best-effort like every adapter's turn ingest: a mapping or delivery failure
   * (including a history whose format can't be detected) is logged and
   * reported to `callbacks.onError`, never thrown. Only an unknown `format`
   * name throws, since that is a bug at the call site.
   */
  ingestMessages(messages: Iterable<object>, opts: IngestMessagesOptions): Promise<AceRecord[]> {
    checkMessageFormat(opts.format);
    const { auth, ownerId, ...rest } = opts;
    return this.runtime.track(
      this.runtime.ingestTurn(opts.sessionId, (owner) => this.recordsFromMessages(messages, { ...rest, ownerId: owner }), { auth, ownerId }),
    );
  }

  /** Pure mapping behind `ingestMessages`; `ownerId` is the user's participant id. Throws for an unknown or undetectable format. */
  recordsFromMessages(messages: Iterable<object>, opts: RecordsFromMessagesOptions): AceRecord[] {
    const { sessionId, ownerId, format = 'auto', interactionId, offset = 0, idPrefix, timestamp } = opts;
    checkMessageFormat(format);
    return recordsFromMessages(
      messages,
      {
        sessionId,
        agentId: this.agentId,
        ownerParticipantId: ownerId ?? '',
        agentParticipantId: this.agentId,
        interactionId,
        timestamp: timestamp ?? new Date(),
        idPrefix: idPrefix || sessionId,
        offset,
      },
      format,
    );
  }

  // ── Batches ──

  /**
   * Records per succeeded batch request, keyed by `custom_id`: the request's
   * messages followed by the model's reply (see `batchConversations`).
   * Anthropic Message Batches (`{custom_id, params}` requests and the
   * `messages.batches.results` lines) and OpenAI Batch (input and output file
   * lines). Each conversation is its own session, `custom_id` unless
   * `sessionId` maps it to another.
   */
  recordsFromBatchResults(
    requests: Iterable<object>,
    results: Iterable<object>,
    { sessionId, timestamp, auth: _auth, ...opts }: BatchResultsOptions & { timestamp?: Date } = {},
  ): Record<string, AceRecord[]> {
    const out: Record<string, AceRecord[]> = {};
    for (const [customId, messages] of batchConversations(requests, results)) {
      out[customId] = this.recordsFromMessages(messages, { ...opts, timestamp, sessionId: sessionId ? sessionId(customId) : customId });
    }
    return out;
  }

  /**
   * Ingest every succeeded batch request as its own conversation (one POST
   * each, best-effort like `ingestMessages`). Returns the records sent per `custom_id`.
   */
  async ingestBatchResults(
    requests: Iterable<object>,
    results: Iterable<object>,
    { sessionId, ...opts }: BatchResultsOptions = {},
  ): Promise<Record<string, AceRecord[]>> {
    const out: Record<string, AceRecord[]> = {};
    for (const [customId, messages] of batchConversations(requests, results)) {
      out[customId] = await this.ingestMessages(messages, { ...opts, sessionId: sessionId ? sessionId(customId) : customId });
    }
    return out;
  }
}

function checkMessageFormat(format: string | undefined): void {
  if (format !== undefined && !(MESSAGE_FORMATS as readonly string[]).includes(format)) {
    throw new Error(`Unknown message format '${format}'; expected one of ${MESSAGE_FORMATS.join(', ')}.`);
  }
}
