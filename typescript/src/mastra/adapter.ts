// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

/**
 * Mastra adapter (`@mastra/core` >= 1.50; verified against 1.91). TypeScript
 * only: Mastra has no Python SDK.
 *
 * One processor, shared by every user, goes in the agent's input and output
 * processors. Each request names its conversation and end user in its
 * `requestContext`, as Mastra apps already do for the user's identity:
 *
 *   const ace = new MastraAdapter({ agentId: 'support-bot' });
 *   const memory = ace.processor();
 *   const agent = new Agent({
 *     id: 'support', name: 'Support', instructions: BASE_PROMPT, model, tools: myTools,
 *     inputProcessors: [memory], outputProcessors: [memory],
 *   });
 *
 *   // Per request: the conversation and the end user's auth.
 *   const requestContext = ace.requestContext(sessionId, { auth });
 *   await agent.generate('Where is my order?', { requestContext });
 *   await ace.close(); // on shutdown
 *
 * Bound requests get the memory tools for each step, the FAST context and the
 * context-pack catalog as a system message, and one ingest per request: the
 * input messages plus the response (reasoning, tool calls and results,
 * text). The response is read after the earlier output processors ran, so a
 * redaction processor placed before this one also redacts what is ingested.
 * A request without a binding passes through untouched.
 */
import type { MastraDBMessage } from '@mastra/core/agent';
import type { Processor } from '@mastra/core/processors';
import { RequestContext } from '@mastra/core/request-context';
import { toStandardSchema } from '@mastra/core/schema';
import { createTool } from '@mastra/core/tools';
import { toText } from '../mappers/responses-items.ts';
import type { AceRecord } from '../models.ts';
import {
  RuntimeAdapter,
  defaultContextFormatter,
  newTurnId,
  type AdapterOptions,
  type CallOptions,
  type ContextFormatter,
  type ContextPackToolOptions,
} from '../runtime.ts';
import {
  CONTEXT_PACK_TOOL_DESCRIPTION,
  CONTEXT_PACK_TOOL_NAME,
  CONTEXT_PACK_TOOL_PARAMETERS,
  RECALL_TOOL_DESCRIPTION,
  RECALL_TOOL_NAME,
  RECALL_TOOL_PARAMETERS,
  type ToolParametersSchema,
} from '../tool-specs.ts';

/** The processor's `id` in Mastra. */
export const PROCESSOR_ID = 'agent-memory';

/** The `requestContext` key that holds a request's {@link AgentMemoryBinding}. */
export const REQUEST_CONTEXT_KEY = 'agentMemory';

/**
 * One request's conversation and end user. The auth stays in a private field,
 * so serializing the request context (traces, workflow snapshots) shows only
 * the session id.
 */
export class AgentMemoryBinding {
  readonly #call: CallOptions;
  constructor(
    readonly sessionId: string,
    call: CallOptions,
  ) {
    this.#call = { auth: call.auth, ownerId: call.ownerId };
  }
  get call(): CallOptions {
    return this.#call;
  }
  toJSON(): { sessionId: string } {
    return { sessionId: this.sessionId };
  }
}

export interface RecordsFromMessagesInput {
  /** The request's messages, in order: input first, then the response. */
  messages: ReadonlyArray<MastraDBMessage>;
  sessionId: string;
  agentId: string;
  ownerId: string;
  /** Groups the request's records; one per request. */
  interactionId: string;
}

type Part = MastraDBMessage['content']['parts'][number];

const partTime = (part: Part, message: MastraDBMessage): Date => {
  const at = (part as { createdAt?: number }).createdAt ?? (part as { updatedAt?: number }).updatedAt;
  return typeof at === 'number' ? new Date(at) : new Date(message.createdAt);
};

const reasoningText = (part: Extract<Part, { type: 'reasoning' }>): string =>
  part.reasoning || part.details.flatMap((detail) => (detail.type === 'text' ? [detail.text] : [])).join('');

/**
 * Pure mapping from Mastra messages to Records. Ids come from the message id:
 * the id itself for a message with one content part, else `{id}-{partIndex}`.
 * Tool calls take their `toolCallId` and tool results `{toolCallId}-out`, as
 * on the other adapters. Timestamps come from each part (else the message)
 * and are bumped by 1 ms where needed so record order is strict.
 * Participants are the plain `ownerId` and `agentId`, as the lifecycle
 * registers them.
 */
export function recordsFromMessages(input: RecordsFromMessagesInput): AceRecord[] {
  const { messages, sessionId, agentId, ownerId, interactionId } = input;
  const records: AceRecord[] = [];
  const base = { session_id: sessionId, agent_id: agentId, interaction_id: interactionId };
  const agent = { ...base, participant_id: agentId };
  const add = (record: Omit<AceRecord, 'timestamp'>, at: Date) => {
    const previous = records.at(-1)?.timestamp as Date | undefined;
    const timestamp = previous && at.getTime() <= previous.getTime() ? new Date(previous.getTime() + 1) : at;
    records.push({ ...record, timestamp });
  };

  for (const message of messages) {
    if (message.role === 'system' || message.role === 'signal') continue;
    const parts = message.content.parts.filter((part) => part.type !== 'step-start');
    // A message stored with plain `content` only (older history) has no parts.
    if (!parts.length && message.content.content) {
      parts.push({ type: 'text', text: message.content.content });
    }
    parts.forEach((part, index) => {
      const id = parts.length === 1 ? message.id : `${message.id}-${index}`;
      const at = partTime(part, message);
      switch (part.type) {
        case 'text':
          if (!part.text) return;
          if (message.role === 'user') {
            add({ ...base, event_id: id, event_type: 'user_message', participant_id: ownerId, content: part.text }, at);
          } else {
            add({ ...agent, event_id: id, event_type: 'agent_response', content: part.text }, at);
          }
          return;
        case 'reasoning': {
          const text = reasoningText(part);
          if (text) add({ ...agent, event_id: id, event_type: 'agent_reasoning', category: 'Trace', variable: { OutputValueText: text } }, at);
          return;
        }
        case 'tool-invocation': {
          const call = part.toolInvocation;
          add(
            {
              ...agent,
              event_id: call.toolCallId,
              event_type: 'tool_call',
              category: 'Trace',
              variable: { Name: call.toolName, InputValueText: toText(call.args) },
            },
            at,
          );
          if (call.state === 'result') {
            add(
              {
                ...agent,
                event_id: `${call.toolCallId}-out`,
                event_type: 'tool_result',
                category: 'Trace',
                variable: { Name: call.toolName, OutputValueText: toText(call.result) },
              },
              at,
            );
          }
          return;
        }
        default:
          // Files, sources, step markers, data parts and errors carry no conversation text.
          return;
      }
    });
  }
  return records;
}

export interface MastraProcessorOptions {
  /** Pack-tool options; `validPackIds` stand in for the catalog until the server's loads. */
  contextPacks?: ContextPackToolOptions;
  /** Offer `get_context_pack` and add the pack catalog to the prompt. Default true, as on the official adapters. */
  contextPackTool?: boolean;
  formatter?: ContextFormatter;
}

/** The processor `processor()` returns: an input and an output processor in one. */
export type AgentMemoryProcessor = Processor<typeof PROCESSOR_ID> &
  Required<Pick<Processor<typeof PROCESSOR_ID>, 'processInput' | 'processInputStep' | 'processOutputResult'>>;

/** A Mastra tool, as `createTool` returns it. */
export type MastraTool = ReturnType<typeof createTool>;

/** Accepts every `AdapterOptions` field (agentId, contextMode, callbacks, ...). */
export class MastraAdapter extends RuntimeAdapter {
  constructor(opts: AdapterOptions) {
    super('MastraAdapter', 'Mastra', opts);
  }

  /** `recordsFromMessages` with this adapter's agent id filled in. */
  recordsFromMessages(input: Omit<RecordsFromMessagesInput, 'agentId'>): AceRecord[] {
    return recordsFromMessages({ ...input, agentId: this.agentId });
  }

  /** Name the conversation and end user (`auth`) of one request on an existing request context. */
  bind(requestContext: RequestContext, sessionId: string, call: CallOptions): RequestContext {
    requestContext.set(REQUEST_CONTEXT_KEY, new AgentMemoryBinding(sessionId, call));
    return requestContext;
  }

  /** A new request context bound to one conversation and end user. */
  requestContext(sessionId: string, call: CallOptions): RequestContext {
    return this.bind(new RequestContext(), sessionId, call);
  }

  /**
   * A Mastra processor for the agent's `inputProcessors` and
   * `outputProcessors` (the same instance in both). It serves every user:
   * each request's conversation and end user come from its request context
   * (`bind()` / `requestContext()`). Agent Memory failures are logged and
   * never fail the request.
   */
  processor({ contextPacks, contextPackTool = true, formatter = defaultContextFormatter }: MastraProcessorOptions = {}): AgentMemoryProcessor {
    const packs: ContextPackToolOptions | undefined = contextPackTool ? { validPackIds: [], ...contextPacks } : undefined;
    // Pinned so the prompt's catalog lists the same fallback ids the tool accepts.
    if (packs?.validPackIds.length) this.runtime.pinPacks(packs.validPackIds, 'MastraAdapter');
    const bindingOf = (requestContext: RequestContext | undefined): AgentMemoryBinding | undefined => {
      const value: unknown = requestContext?.get(REQUEST_CONTEXT_KEY);
      return value instanceof AgentMemoryBinding ? value : undefined;
    };

    return {
      id: PROCESSOR_ID,
      name: 'Agent Memory',
      processInput: async ({ messages, systemMessages, requestContext }) => {
        const binding = bindingOf(requestContext);
        if (!binding) return messages;
        let context: string;
        try {
          const resolved = await this.runtime.resolve(binding.sessionId, binding.call, false);
          // The pack instruction and catalog ride along every request, in either context mode;
          // the context read and the catalog fetch run together.
          const [seeded, packBlock] = await Promise.all([
            this.runtime.seededContext(resolved, formatter),
            packs ? this.runtime.contextPackBlock(resolved) : '',
          ]);
          context = [seeded, packBlock].filter(Boolean).join('\n\n');
        } catch (error) {
          // A custom formatter must not break the agent.
          this.runtime.log.warn(`[MastraAdapter] context seeding failed; continuing without it: ${String(error)}`);
          return messages;
        }
        if (!context) return messages;
        return { messages, systemMessages: [...systemMessages, { role: 'system', content: context }] };
      },
      processInputStep: ({ tools, requestContext, state }) => {
        const binding = bindingOf(requestContext);
        if (!binding) return {};
        state.memoryTools ??= this.tools(binding.sessionId, binding.call, packs);
        return { tools: { ...tools, ...(state.memoryTools as Record<string, MastraTool>) } };
      },
      processOutputResult: ({ messages, messageList, requestContext }) => {
        const binding = bindingOf(requestContext);
        if (!binding) return messages;
        const turn = [...messageList.get.input.db(), ...messages];
        if (turn.length) {
          void this.runtime.track(
            this.runtime.ingestTurn(
              binding.sessionId,
              (owner) =>
                recordsFromMessages({ messages: turn, sessionId: binding.sessionId, agentId: this.agentId, ownerId: owner, interactionId: newTurnId() }),
              binding.call,
            ),
          );
        }
        return messages;
      },
    };
  }

  /**
   * The recall tool (and the context-pack tool when `contextPacks` is given;
   * `processor()` gives it by default), bound to one conversation and its end
   * user so the model never supplies one.
   */
  tools(sessionId: string, call: CallOptions, contextPacks?: ContextPackToolOptions): Record<string, MastraTool> {
    const runtime = this.runtime;
    const memoryTool = (id: string, description: string, inputSchema: ToolParametersSchema) =>
      createTool({
        id,
        description,
        inputSchema: toStandardSchema<Record<string, unknown>>(inputSchema),
        execute: async (input) => runtime.callTool(id, input, sessionId, call, contextPacks),
      });
    const tools: Record<string, MastraTool> = { [RECALL_TOOL_NAME]: memoryTool(RECALL_TOOL_NAME, RECALL_TOOL_DESCRIPTION, RECALL_TOOL_PARAMETERS) };
    if (contextPacks) tools[CONTEXT_PACK_TOOL_NAME] = memoryTool(CONTEXT_PACK_TOOL_NAME, CONTEXT_PACK_TOOL_DESCRIPTION, CONTEXT_PACK_TOOL_PARAMETERS);
    return tools;
  }

  /**
   * Ingest stored messages (a Mastra thread's `MastraDBMessage`s) as one turn.
   * Throws when the turn can't be sent (a re-push writes again: nothing is
   * deduped).
   */
  async push(
    sessionId: string,
    messages: ReadonlyArray<MastraDBMessage>,
    { interactionId, ...call }: CallOptions & { interactionId?: string } = {},
  ): Promise<void> {
    if (!messages.length) return;
    const resolved = await this.runtime.resolve(sessionId, call);
    const sid = this.runtime.requireSession(resolved);
    const records = recordsFromMessages({
      messages,
      sessionId: sid,
      agentId: this.agentId,
      ownerId: resolved.owner,
      interactionId: interactionId ?? newTurnId(),
    });
    if (records.length) this.runtime.deliver(sid, records, resolved);
  }
}
