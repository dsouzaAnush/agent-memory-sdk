// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

/**
 * AWS Strands Agents adapter (`@strands-agents/sdk` >= 1.21). The Python
 * reference is `agentic_context_strands.StrandsAdapter`.
 *
 * One plugin per conversation adds the memory tools, seeds FAST context into
 * the system prompt, and ingests every invocation:
 *
 *   const ace = new StrandsAdapter({ agentId });
 *   const agent = new Agent({
 *     model, systemPrompt: BASE_PROMPT, tools: myTools,
 *     plugins: [ace.plugin(sessionId, { auth })], // the end user's auth
 *   });
 *   await agent.invoke('Where is my order?');
 *   await ace.close(); // on shutdown
 *
 * The turn is read from `MessageAddedEvent`s between `BeforeInvocationEvent`
 * and `AfterInvocationEvent` (the user prompt plus every assistant and
 * tool-result message), so prior history is never re-sent. One `ingest()`
 * per invocation.
 */
import {
  AfterInvocationEvent,
  BeforeInvocationEvent,
  MessageAddedEvent,
  TextBlock,
  tool,
  type Message,
  type Plugin,
  type SystemPrompt,
  type Tool,
} from '@strands-agents/sdk';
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

/** The plugin's `name` in Strands. */
export const PLUGIN_NAME = 'agentic-context';

export interface RecordsFromMessagesInput {
  /** One invocation's messages, in order. */
  messages: ReadonlyArray<Message>;
  sessionId: string;
  agentId: string;
  ownerId: string;
  /** Groups the invocation's records; one per invocation. */
  interactionId: string;
  /** When each message was added (messages carry none). Defaults to now. */
  timestamps?: ReadonlyArray<Date>;
}

/**
 * Pure mapping from Strands messages to Records. One record per content block.
 * Ids come from the message's `trackingId`: the id itself for a single-block
 * message, else `{trackingId}-{blockIndex}`. Tool uses take their `toolUseId`
 * and tool results `{toolUseId}-out` (as in Python, where they map through the
 * OpenAI transformer) so calls and results pair up.
 * Timestamps are bumped by 1 ms where needed so record order is strict.
 * Participants are the plain `ownerId` and `agentId`, as the lifecycle
 * registers them.
 */
export function recordsFromMessages(input: RecordsFromMessagesInput): AceRecord[] {
  const { messages, sessionId, agentId, ownerId, interactionId, timestamps } = input;
  const now = new Date();
  const records: AceRecord[] = [];
  const toolNames = new Map<string, string>();
  const base = { session_id: sessionId, agent_id: agentId, interaction_id: interactionId };
  const agent = { ...base, participant_id: agentId };
  const add = (record: Omit<AceRecord, 'timestamp'>, at: Date) => {
    const previous = records.at(-1)?.timestamp as Date | undefined;
    const timestamp = previous && at.getTime() <= previous.getTime() ? new Date(previous.getTime() + 1) : at;
    records.push({ ...record, timestamp });
  };

  messages.forEach((message, index) => {
    const at = timestamps?.[index] ?? now;
    const messageId = message.trackingId || `${interactionId}-m${index}`;
    message.content.forEach((block, blockIndex) => {
      const blockId = message.content.length === 1 ? messageId : `${messageId}-${blockIndex}`;
      switch (block.type) {
        case 'textBlock':
          if (!block.text) return;
          if (message.role === 'user') {
            add({ ...base, event_id: blockId, event_type: 'user_message', participant_id: ownerId, content: block.text }, at);
          } else {
            add({ ...agent, event_id: blockId, event_type: 'agent_response', content: block.text }, at);
          }
          return;
        case 'toolUseBlock':
          toolNames.set(block.toolUseId, block.name);
          add(
            {
              ...agent,
              event_id: block.toolUseId,
              event_type: 'tool_call',
              category: 'Trace',
              variable: { Name: block.name, InputValueText: toText(block.input) },
            },
            at,
          );
          return;
        case 'toolResultBlock':
          add(
            {
              ...agent,
              event_id: `${block.toolUseId}-out`,
              event_type: 'tool_result',
              category: 'Trace',
              variable: {
                Name: toolNames.get(block.toolUseId) ?? '',
                OutputValueText: block.content
                  .flatMap((part) => (part.type === 'textBlock' ? [part.text] : part.type === 'jsonBlock' ? [toText(part.json)] : []))
                  .join('\n'),
              },
            },
            at,
          );
          return;
        case 'reasoningBlock':
          if (block.text) {
            add({ ...agent, event_id: blockId, event_type: 'agent_reasoning', category: 'Trace', variable: { OutputValueText: block.text } }, at);
          }
          return;
        default:
          // Images, documents, cache points and redacted reasoning carry no text.
          return;
      }
    });
  });
  return records;
}

export interface StrandsPluginOptions extends CallOptions {
  /** Pack-tool options; `validPackIds` stand in for the catalog until the server's loads. */
  contextPacks?: ContextPackToolOptions;
  /** Offer `get_context_pack` and add the pack catalog to the prompt. Default true, as on the official adapters. */
  contextPackTool?: boolean;
  formatter?: ContextFormatter;
}

/** Accepts every `AdapterOptions` field (agentId, contextMode, callbacks, ...). */
export class StrandsAdapter extends RuntimeAdapter {
  constructor(opts: AdapterOptions) {
    super('StrandsAdapter', 'Strands', opts);
  }

  /** `recordsFromMessages` with this adapter's agent id filled in. */
  recordsFromMessages(input: Omit<RecordsFromMessagesInput, 'agentId'>): AceRecord[] {
    return recordsFromMessages({ ...input, agentId: this.agentId });
  }

  /**
   * A Strands `Plugin` for one conversation and its end user (`auth`): the
   * memory tools, FAST context seeded into the system prompt ("auto" mode),
   * and one ingest per invocation. Agent Memory failures are logged and never
   * break the agent.
   */
  plugin(sessionId: string, { auth, ownerId, contextPacks, contextPackTool = true, formatter = defaultContextFormatter }: StrandsPluginOptions = {}): Plugin {
    const call: CallOptions = { auth, ownerId };
    const packs: ContextPackToolOptions | undefined = contextPackTool ? { validPackIds: [], ...contextPacks } : undefined;
    // Pinned so the prompt's catalog lists the same fallback ids the tool accepts.
    if (packs?.validPackIds.length) this.runtime.pinPacks(packs.validPackIds, 'StrandsAdapter');
    // trackingId → message and when it was added. A continuation can
    // re-announce a merged message under the same id; the latest wins.
    let turn = new Map<string, { message: Message; at: Date }>();
    let basePrompt: SystemPrompt | undefined;
    let appliedPrompt: SystemPrompt | undefined;

    return {
      name: PLUGIN_NAME,
      getTools: () => this.tools(sessionId, call, packs),
      initAgent: (agent) => {
        agent.addHook(BeforeInvocationEvent, async (event) => {
          turn = new Map();
          let current = event.agent.systemPrompt;
          // An invocation that never reached AfterInvocation left our prompt
          // in place; start from the caller's prompt so context never accumulates.
          if (appliedPrompt !== undefined && current === appliedPrompt) current = basePrompt;
          basePrompt = current;
          appliedPrompt = undefined;
          let context: string;
          try {
            // Strands re-reads systemPrompt on every model call and we restore the
            // caller's after each invocation, so the cached seed is re-applied.
            const resolved = await this.runtime.resolve(sessionId, call, false);
            // The pack instruction and catalog ride along every invocation, in either context mode;
            // the context read and the catalog fetch run together.
            const [seeded, packBlock] = await Promise.all([
              this.runtime.seededContext(resolved, formatter),
              packs ? this.runtime.contextPackBlock(resolved) : '',
            ]);
            context = [seeded, packBlock].filter(Boolean).join('\n\n');
          } catch (error) {
            // A custom formatter must not break the agent.
            this.runtime.log.warn(`[StrandsAdapter] context seeding failed; continuing without it: ${String(error)}`);
            return;
          }
          if (context) {
            appliedPrompt = withContext(current, context);
            event.agent.systemPrompt = appliedPrompt;
          }
        });
        agent.addHook(MessageAddedEvent, (event) => {
          const key = event.message.trackingId || `untracked-${turn.size}`;
          turn.set(key, { message: event.message, at: turn.get(key)?.at ?? new Date() });
        });
        agent.addHook(AfterInvocationEvent, (event) => {
          if (appliedPrompt !== undefined && event.agent.systemPrompt === appliedPrompt) event.agent.systemPrompt = basePrompt;
          appliedPrompt = undefined;
          const collected = [...turn.values()];
          turn = new Map();
          if (!collected.length) return;
          void this.runtime.track(
            this.runtime.ingestTurn(
              sessionId,
              (owner) =>
                recordsFromMessages({
                  messages: collected.map((c) => c.message),
                  sessionId,
                  agentId: this.agentId,
                  ownerId: owner,
                  interactionId: newTurnId(),
                  timestamps: collected.map((c) => c.at),
                }),
              call,
            ),
          );
        });
      },
    };
  }

  /**
   * Ingest messages as one turn (a new interaction id unless `interactionId`
   * is given). `plugin()` does this once per invocation; call it yourself for
   * a stored history (a re-push writes again: nothing is deduped). Unlike the
   * plugin, it throws when the turn can't be sent.
   */
  async push(
    sessionId: string,
    messages: ReadonlyArray<Message>,
    { timestamps, interactionId, ...call }: CallOptions & { timestamps?: ReadonlyArray<Date>; interactionId?: string } = {},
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
      timestamps,
    });
    if (records.length) this.runtime.deliver(sid, records, resolved);
  }

  /**
   * The recall tool (and the context-pack tool when `contextPacks` is given;
   * `plugin()` gives it by default), bound to one conversation and its end
   * user so the model never supplies one.
   */
  tools(sessionId: string, call: CallOptions, contextPacks?: ContextPackToolOptions): Tool[] {
    const runtime = this.runtime;
    const memoryTool = (name: string, description: string, inputSchema: ToolParametersSchema) =>
      tool({
        name,
        description,
        inputSchema,
        callback: async (input) => toText(await runtime.callTool(name, input as Record<string, unknown>, sessionId, call, contextPacks)),
      });
    const tools: Tool[] = [memoryTool(RECALL_TOOL_NAME, RECALL_TOOL_DESCRIPTION, RECALL_TOOL_PARAMETERS)];
    if (contextPacks) tools.push(memoryTool(CONTEXT_PACK_TOOL_NAME, CONTEXT_PACK_TOOL_DESCRIPTION, CONTEXT_PACK_TOOL_PARAMETERS));
    return tools;
  }
}

function withContext(base: SystemPrompt | undefined, context: string): SystemPrompt {
  if (Array.isArray(base)) return [...base, new TextBlock(context)];
  return base ? `${base}\n\n${context}` : context;
}
