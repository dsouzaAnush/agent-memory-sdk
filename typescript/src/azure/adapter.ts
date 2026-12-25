// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

/**
 * Azure AI Foundry Agent Service adapter (`@azure/ai-projects` >= 2.0).
 * TypeScript only: the Python SDK has no counterpart.
 *
 * Foundry agents run through the Responses / Conversations API of the `openai`
 * client the project hands out. Add the memory tools to the agent definition
 * once, then let `respond()` run each turn — it seeds context, answers the
 * memory tool calls client-side, and ingests the turn:
 *
 *   const project = new AIProjectClient(endpoint, credential);
 *   const openai = project.getOpenAIClient();
 *   const ace = new AzureFoundryAdapter({ agentId: 'support-bot', openai });
 *   await project.agents.createVersion('support', {
 *     kind: 'prompt', model, instructions, tools: ace.toolDefinitions(),
 *   });
 *   const conversation = await openai.conversations.create();
 *   const response = await ace.respond(userInput, {
 *     conversationId: conversation.id, agentName: 'support', auth, // the end user's auth
 *   });
 *   console.log(response.output_text);
 *   await ace.close(); // on shutdown
 *
 * Backfill or replay a stored conversation with `snapshot(conversationId)` or
 * `ingestConversation(conversationId, { auth })`. The Foundry conversation id
 * is the Agent Memory session id. One `ingest()` per turn.
 */
import type { FunctionTool } from '@azure/ai-projects';
import type OpenAI from 'openai';
import type { Response, ResponseCreateParamsNonStreaming, ResponseFunctionToolCall, ResponseInputItem } from 'openai/resources/responses/responses';
import { recordsFromResponseItems, toText } from '../mappers/responses-items.ts';
import type { AceRecord } from '../models.ts';
import { RuntimeAdapter, newTurnId, type AdapterOptions, type CallOptions, type ContextFormatter, type ContextPackToolOptions } from '../runtime.ts';
import { CONTEXT_PACK_TOOL_NAME, RECALL_TOOL_NAME, toolSpecs } from '../tool-specs.ts';

type Item = Record<string, any>;
type FunctionCallOutput = ResponseInputItem.FunctionCallOutput;

/** Largest page the list endpoints allow; iterating the pager fetches the rest. */
const PAGE_SIZE = 100;
// Model rounds per turn spent answering memory tools before handing control back.
const MAX_TOOL_ROUNDS = 8;

export interface AzureFoundryAdapterOptions extends AdapterOptions {
  /** `AIProjectClient.getOpenAIClient()`. */
  openai?: OpenAI;
}

export interface AgentReference {
  name: string;
  type: 'agent_reference';
  version?: string;
}

export interface RespondOptions extends CallOptions {
  /** Foundry conversation id; also the Agent Memory session id. */
  conversationId: string;
  agentName: string;
  agentVersion?: string;
  /** Pack-tool options; `validPackIds` stand in for the catalog until the server's loads. */
  contextPacks?: ContextPackToolOptions;
  /** Answer `get_context_pack` and send the pack catalog. Default true; match `toolDefinitions`. */
  contextPackTool?: boolean;
  formatter?: ContextFormatter;
  /** Stable per-turn id; becomes interactionId and the id prefix. */
  turnId?: string;
  /** Extra `responses.create` params (metadata, truncation, ...). */
  request?: Partial<ResponseCreateParamsNonStreaming>;
  /** Memory-tool rounds answered before control returns to the caller. Default 8. */
  maxToolRounds?: number;
}

export interface RecordsFromResponsesOptions {
  sessionId: string;
  /** The end user's participant id. Default "". */
  ownerId?: string;
  /** This turn's input: the user's text or its input items. */
  userInput?: string | ReadonlyArray<Item>;
  /** `function_call_output` items sent between responses; each lands after the call it answers. */
  toolOutputs?: ReadonlyArray<Item>;
  turnId?: string;
}

/** Responses `input` as items. With a conversation the input holds only this turn's new items. */
const asItems = (input: string | ReadonlyArray<Item> | undefined): Item[] =>
  input === undefined ? [] : typeof input === 'string' ? [{ role: 'user', content: input }] : [...input];

const epoch = (seconds: number) => new Date(seconds * 1000);

async function collect<T>(pages: AsyncIterable<T>): Promise<T[]> {
  const items: T[] = [];
  for await (const item of pages) items.push(item);
  return items;
}

export class AzureFoundryAdapter extends RuntimeAdapter {
  readonly openai?: OpenAI;
  // Our tool outputs held back when the model also called a caller-owned
  // function: they go out with the caller's outputs on the next respond().
  private readonly pendingOutputs = new Map<string, FunctionCallOutput[]>();
  // The pack catalog last sent per conversation. A Foundry conversation keeps
  // its developer messages, so the catalog is resent only when it changes.
  private readonly sentCatalogs = new Map<string, string>();

  constructor({ openai, ...opts }: AzureFoundryAdapterOptions) {
    super('AzureFoundryAdapter', 'AzureFoundry', opts);
    this.openai = openai;
  }

  private client(method: string): OpenAI {
    if (!this.openai) {
      throw new Error(
        `AzureFoundryAdapter.${method}() needs an OpenAI client. Pass ` +
          '`openai: new AIProjectClient(endpoint, credential).getOpenAIClient()` (npm install @azure/ai-projects).',
      );
    }
    return this.openai;
  }

  // ── Agent definition ──

  /**
   * Foundry function tools for the agent definition: `recall_customer_context`
   * and `get_context_pack` (unless `contextPackTool: false`), as on the official adapters.
   */
  toolDefinitions(opts: Partial<ContextPackToolOptions> & { contextPackTool?: boolean } = {}): FunctionTool[] {
    return toolSpecs(opts.contextPackTool ?? true).map(({ name, description, parameters }) => ({
      type: 'function',
      name,
      description,
      parameters: { ...parameters },
      strict: true,
    }));
  }

  /** The request-body `agent` value naming the Foundry agent a response runs as. */
  static agentReference(name: string, version?: string): AgentReference {
    return version ? { name, type: 'agent_reference', version } : { name, type: 'agent_reference' };
  }

  // ── One-call turn ──

  /**
   * Run one turn of a Foundry agent on a conversation, then ingest it.
   *
   * In "auto" mode the conversation's first turn starts with a `developer`
   * message holding the seeded FAST context; it is stored in the conversation
   * so the agent keeps it on later turns, and the record mapper skips it.
   *
   * Memory tool calls are answered client-side until the model stops calling
   * them. If the model calls a function this adapter does not own, that
   * response is returned as is: answer its `function_call` items by passing
   * `function_call_output` items back to `respond`. After `maxToolRounds`
   * memory-tool rounds the last response is returned too; the pending tool
   * outputs go out with the next `respond`.
   *
   * Ingestion is best-effort: a mapping or delivery failure is logged and never
   * fails the turn.
   */
  async respond(input: string | ResponseInputItem[], opts: RespondOptions): Promise<Response> {
    const openai = this.client('respond');
    const { conversationId } = opts;
    const contextPacks: ContextPackToolOptions | undefined = (opts.contextPackTool ?? true) ? { validPackIds: [], ...opts.contextPacks } : undefined;
    const call: CallOptions = { auth: opts.auth, ownerId: opts.ownerId };
    // Pinned so the prompt's catalog lists the same fallback ids the tool accepts.
    if (contextPacks?.validPackIds.length) this.runtime.pinPacks(contextPacks.validPackIds, 'AzureFoundryAdapter');
    const resolved = await this.runtime.resolve(conversationId, call);
    const turnId = opts.turnId ?? newTurnId();
    const items: Item[] = [...(this.pendingOutputs.get(conversationId) ?? []), ...asItems(input)];
    this.pendingOutputs.delete(conversationId);
    // Independent reads, so they run at the same time.
    const [newCatalog, context] = await Promise.all([
      contextPacks ? this.runtime.contextPackBlock(resolved) : '',
      this.runtime.seedContext(resolved, opts.formatter),
    ]);
    // The official adapters put the catalog in every turn's run instructions;
    // here it persists in the conversation, so send it again only when it changed.
    const packBlock = this.sentCatalogs.get(conversationId) === newCatalog ? '' : newCatalog;
    const seeded = [context, packBlock].filter(Boolean).join('\n\n');
    let requestInput: Item[] = seeded ? [{ role: 'developer', content: seeded }, ...items] : items;
    const owned = new Set([RECALL_TOOL_NAME, ...(contextPacks ? [CONTEXT_PACK_TOOL_NAME] : [])]);
    // In the body rather than as the `{ body: { agent } }` request option: only the
    // AIProjectClient-wrapped client merges that option; a plain OpenAI client
    // would replace the whole body with it.
    const agent = AzureFoundryAdapter.agentReference(opts.agentName, opts.agentVersion);
    const answer = async (fn: ResponseFunctionToolCall): Promise<FunctionCallOutput> => {
      const payload = await this.runtime.callTool(fn.name, fn.arguments, conversationId, call, contextPacks);
      return { type: 'function_call_output', call_id: fn.call_id, output: toText(payload) };
    };

    const responses: Response[] = [];
    const toolOutputs: FunctionCallOutput[] = [];
    for (;;) {
      const body: ResponseCreateParamsNonStreaming & { agent: AgentReference } = {
        ...opts.request,
        conversation: conversationId,
        input: requestInput as ResponseInputItem[],
        agent,
      };
      const response = await openai.responses.create(body);
      // Recorded only once Foundry has the message, so a failed request resends it.
      if (responses.length === 0 && packBlock) this.sentCatalogs.set(conversationId, newCatalog);
      responses.push(response);
      const calls = response.output.filter((i): i is ResponseFunctionToolCall => i.type === 'function_call');
      if (!calls.length) break;
      const outputs = await Promise.all(calls.filter((c) => owned.has(c.name)).map(answer));
      if (outputs.length < calls.length || responses.length > (opts.maxToolRounds ?? MAX_TOOL_ROUNDS)) {
        // Unanswered calls would wedge the conversation, so our outputs ride along with the next respond().
        if (outputs.length) this.pendingOutputs.set(conversationId, outputs);
        break;
      }
      toolOutputs.push(...outputs);
      requestInput = outputs;
    }

    const userInput = await this.storedInput(openai, responses[0]!, items);
    void this.runtime.track(
      this.runtime.ingestTurn(
        conversationId,
        (owner) => this.recordsFromResponses(responses, { sessionId: conversationId, ownerId: owner, userInput, toolOutputs, turnId }),
        call,
      ),
    );
    return responses[responses.length - 1]!;
  }

  /**
   * The turn's input as Foundry stored it, so user messages carry the same ids a
   * later `snapshot` sees. Best-effort: the local items
   * (with minted ids) if the lookup fails.
   */
  private async storedInput(openai: OpenAI, response: Response, fallback: Item[]): Promise<Item[]> {
    try {
      return await collect<Item>(openai.responses.inputItems.list(response.id, { order: 'asc', limit: PAGE_SIZE }));
    } catch (error) {
      this.runtime.log.warn(`[AzureFoundryAdapter] could not read stored input items; using local ids: ${String(error)}`);
      return fallback;
    }
  }

  // ── Mapping ──

  /**
   * Pure mapping of one turn — `userInput`, then each response's output followed
   * by the `toolOutputs` that answer its function calls — to records. Timestamps
   * start at the first response's `created_at`.
   */
  recordsFromResponses(responses: ReadonlyArray<Response>, opts: RecordsFromResponsesOptions): AceRecord[] {
    const turnId = opts.turnId ?? newTurnId();
    const items = asItems(opts.userInput);
    for (const response of responses) {
      items.push(...response.output);
      const callIds = new Set(response.output.flatMap((i) => (i.type === 'function_call' ? [i.call_id] : [])));
      items.push(...(opts.toolOutputs ?? []).filter((o) => callIds.has(o.call_id)));
    }
    return recordsFromResponseItems(items, {
      sessionId: opts.sessionId,
      agentId: this.agentId,
      ownerParticipantId: opts.ownerId ?? '',
      agentParticipantId: this.agentId,
      interactionId: turnId,
      timestamp: responses.length ? epoch(responses[0]!.created_at) : new Date(),
      idPrefix: turnId,
    });
  }

  /**
   * Every item of a stored Foundry conversation, in order. Items carry no
   * timestamps, so records are stamped from the conversation's `created_at`.
   * Each user message opens a turn whose interactionId is that message's id.
   * `ownerId` is the end user's participant id.
   */
  async snapshot(conversationId: string, ownerId = ''): Promise<AceRecord[]> {
    const openai = this.client('snapshot');
    const [conversation, items] = await Promise.all([
      openai.conversations.retrieve(conversationId),
      collect<Item>(openai.conversations.items.list(conversationId, { order: 'asc', limit: PAGE_SIZE })),
    ]);
    let turn = conversationId;
    return recordsFromResponseItems(items, {
      sessionId: conversationId,
      agentId: this.agentId,
      ownerParticipantId: ownerId,
      agentParticipantId: this.agentId,
      timestamp: epoch(conversation.created_at),
      idPrefix: conversationId,
    }).map((record) => {
      if (record.event_type === 'user_message') turn = record.event_id;
      return { ...record, interaction_id: turn };
    });
  }

  /** Backfill a stored conversation for `call`'s end user. Returns the records sent. */
  async ingestConversation(conversationId: string, call: CallOptions): Promise<AceRecord[]> {
    const { owner } = await this.runtime.resolve(conversationId, call);
    const records = await this.snapshot(conversationId, owner);
    await this.runtime.ingest(conversationId, records, call);
    return records;
  }

  /** Drop held-back tool outputs too, then drain and forget the conversation. */
  override endSession(sessionId: string): Promise<void> {
    this.pendingOutputs.delete(sessionId);
    this.sentCatalogs.delete(sessionId);
    return super.endSession(sessionId);
  }
}
