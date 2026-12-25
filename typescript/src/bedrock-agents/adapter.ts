// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

/**
 * Amazon Bedrock Agents adapter (`@aws-sdk/client-bedrock-agent-runtime` `InvokeAgent`).
 * Port of `agentic_context_bedrock_agents`.
 *
 * Add the memory tools every adapter offers (`recall_customer_context` and
 * `get_context_pack`) to your Bedrock agent once, as a RETURN_CONTROL action
 * group (no Lambda: the adapter answers them in your process):
 *
 *   await bedrockAgent.send(new CreateAgentActionGroupCommand({
 *     agentId: BEDROCK_AGENT_ID, agentVersion: 'DRAFT', ...BedrockAgentsAdapter.actionGroup(),
 *   }));
 *
 * Then run each turn through `invoke()`:
 *
 *   const ace = new BedrockAgentsAdapter({ agentId: 'support-bot', client: new BedrockAgentRuntimeClient({}),
 *     bedrockAgentId: BEDROCK_AGENT_ID, bedrockAgentAliasId: ALIAS_ID });
 *   const turn = await ace.invoke('Where is my order?', { sessionId, auth }); // the end user's auth
 *
 * `invoke()` passes the conversation's context and the context-pack catalog as
 * the `agent_context` prompt session attribute (the default orchestration
 * template includes `$prompt_session_attributes$`), answers
 * `recall_customer_context` and `get_context_pack` calls and re-invokes, and ingests the turn
 * with traces enabled (rationale, reasoning, action group, knowledge base, code
 * interpreter and collaborator calls with results, then the answer). A
 * `returnControl` for your own action groups ends the turn with
 * `turn.returnControl` set; answer it with `invoke(undefined, { returnControlResults, ... })`.
 * One POST per `invoke`. Record ids come from Bedrock's trace and invocation
 * ids and a hash of the events, pinned by
 * test/fixtures/frameworks/bedrock_agents_turns.json. `pushInvocations` posts
 * `InvokeAgent` calls you ran yourself.
 *
 * Agents set up with an earlier version of this adapter used the action group
 * `agent_memory` and the attribute `agent_memory_context`: pass
 * `actionGroupName: 'agent_memory', contextAttribute: 'agent_memory_context'`
 * to keep them working, or re-create the action group.
 */
import { createHash } from 'node:crypto';
import { InvokeAgentCommand, type BedrockAgentRuntimeClient, type InvokeAgentCommandInput, type ResponseStream } from '@aws-sdk/client-bedrock-agent-runtime';
import { toText } from '../mappers/responses-items.ts';
import type { PerCallAuth } from '../connections.ts';
import type { AceRecord } from '../models.ts';
import { pyJsonDumps } from '../py-json.ts';
import {
  RuntimeAdapter,
  defaultContextFormatter,
  type AdapterOptions,
  type CallOptions,
  type ContextFormatter,
  type ContextPackToolOptions,
} from '../runtime.ts';
import {
  CONTEXT_PACK_TOOL_DESCRIPTION,
  CONTEXT_PACK_TOOL_NAME,
  CONTEXT_PACK_VERSION_GUIDANCE,
  RECALL_TOOL_DESCRIPTION,
  RECALL_TOOL_NAME,
} from '../tool-specs.ts';

// Python re-exports these from agentic_context.
export { CONTEXT_PACK_INSTRUCTION, CONTEXT_PACK_TIMEOUT_MS } from '../tool-specs.ts';

/** The RETURN_CONTROL action group the memory tools live in (Python's `ACTION_GROUP`; formerly `MEMORY_ACTION_GROUP` = "agent_memory"). */
export const ACTION_GROUP = 'agent_context';
/** The prompt session attribute that carries context and the pack catalog. */
export const CONTEXT_ATTRIBUTE = 'agent_context';

// Bedrock caps a function description at 1200 characters. The versioning rules
// the full description ends with also reach the model through the
// context-pack instruction in CONTEXT_ATTRIBUTE, so they are left out here.
const PACK_DESCRIPTION = `${CONTEXT_PACK_TOOL_DESCRIPTION.slice(0, CONTEXT_PACK_TOOL_DESCRIPTION.lastIndexOf(CONTEXT_PACK_VERSION_GUIDANCE)).trim()}\n\nVersioning rules are in the context-pack instruction.`;
// The parameter descriptions Python's action group uses.
const RECALL_TOPIC_DESCRIPTION = 'Short label for what you are recalling. May be empty.';
const CONTEXT_PACK_ID_DESCRIPTION = 'One advertised pack id.';
const CONTEXT_PACK_PARAMS_DESCRIPTION = 'JSON object of data-need parameter values keyed by parameter name, or {}.';
const CONTEXT_PACK_VERSION_DESCRIPTION = "The pack's catalog `version`, when the entry has one.";
/** Trace invocation types that are not tool use. */
const NOT_TOOLS = new Set(['FINISH', 'ASK_USER']);

type Obj = Record<string, any>;
/** One `InvokeAgent` call: the request's `inputText` and `sessionState`, and the events it streamed. */
export interface BedrockInvocation {
  inputText?: string | null;
  sessionState?: Obj;
  events: Obj[];
}

const nameOf = (invocation: Obj): string => invocation.function || invocation.apiPath || '';
const params = (parameters: Obj[] | undefined) => Object.fromEntries((parameters ?? []).map((p) => [p.name ?? '', p.value ?? null]));

/** Bedrock sends every parameter value as a string: "7" -> 7. Anything else is passed on, for the pack tool to refuse. */
function packVersion(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  const text = value.trim();
  if (!text) return null;
  return /^[-+]?\d+$/.test(text) ? Number.parseInt(text, 10) : value;
}

/** Stable ids for one return-control round, `{invocationId}-{name}-{n}`, so calls and results pair up across invokes. */
function callIds(invocationId: string, invocations: Obj[]): string[] {
  const seen = new Map<string, number>();
  return invocations.map((invocation) => {
    const name = nameOf(invocation);
    const n = seen.get(name) ?? 0;
    seen.set(name, n + 1);
    return `${invocationId}-${name}-${n}`;
  });
}

function unwrap(entry: Obj): Obj {
  for (const key of ['functionInvocationInput', 'apiInvocationInput', 'functionResult', 'apiResult']) if (key in entry) return entry[key];
  return entry;
}

function responseBodyText(body: Obj | undefined): string {
  if (!body || !Object.keys(body).length) return '';
  const texts = Object.values(body)
    .filter((p) => p && typeof p === 'object' && !Array.isArray(p))
    .map((p) => p.body ?? '');
  return texts.length ? texts.filter(Boolean).join('\n') : toText(body);
}

function referencesText(references: Obj[] | undefined): string {
  return toText(
    (references ?? []).map((ref) => {
      const location = ref.location ?? {};
      const source = (Object.values(location).find((v) => v && typeof v === 'object' && !Array.isArray(v)) ?? {}) as Obj;
      return { text: ref.content?.text ?? '', source: source.uri || source.url || location.type || '' };
    }),
  );
}

const chunkText = (bytes: unknown) => (bytes instanceof Uint8Array ? new TextDecoder().decode(bytes) : String(bytes ?? ''));

/** A deterministic turn id: the same calls and events give the same id. */
export function turnKey(sessionId: string, invocations: ReadonlyArray<BedrockInvocation>): string {
  const digest = createHash('sha256').update(sessionId, 'utf8');
  for (const invocation of invocations) {
    digest.update(pyJsonDumps(invocation.inputText || ''), 'utf8');
    for (const event of invocation.events ?? []) digest.update(pyJsonDumps(event, { sortKeys: true }), 'utf8');
  }
  return `bedrock-${digest.digest('hex').slice(0, 24)}`;
}

export interface RecordsFromInvocationsOptions {
  sessionId: string;
  agentId: string;
  ownerParticipantId: string;
  agentParticipantId: string;
  turnId: string;
  /** Also map sub-agents' own traces (`callerChain` longer than one). The collaborator call and answer are always kept. */
  includeCollaboratorTraces?: boolean;
}

/** Pure mapping of `InvokeAgent` calls to records, in order. */
export function recordsFromInvocations(invocations: ReadonlyArray<BedrockInvocation>, opts: RecordsFromInvocationsOptions): AceRecord[] {
  const { sessionId, agentId, turnId } = opts;
  const agent = opts.agentParticipantId;
  const records: AceRecord[] = [];
  const answer: string[] = [];
  let last: number | undefined;

  const add = (event_id: string, event_type: AceRecord['event_type'], when: Date | undefined, fields: Partial<AceRecord>) => {
    let stamp = when?.getTime() ?? last ?? Date.now();
    if (last !== undefined && stamp <= last) stamp = last + 1;
    last = stamp;
    records.push({ event_id, session_id: sessionId, agent_id: agentId, event_type, interaction_id: turnId, timestamp: new Date(stamp), ...fields });
  };
  const call = (id: string, name: string, args: unknown, when?: Date) =>
    add(id, 'tool_call', when, { participant_id: agent, category: 'Trace', variable: { Name: name, InputValueText: toText(args) } });
  const result = (id: string, name: string, output: unknown, when?: Date) =>
    add(id, 'tool_result', when, { participant_id: agent, category: 'Trace', variable: { Name: name, OutputValueText: toText(output) } });

  invocations.forEach((invocation, number) => {
    if (invocation.inputText)
      add(`${turnId}-${number}-input`, 'user_message', undefined, {
        participant_id: opts.ownerParticipantId,
        content: invocation.inputText,
      });
    const state = invocation.sessionState ?? {};
    const results = ((state.returnControlInvocationResults ?? []) as Obj[]).map(unwrap);
    callIds(state.invocationId ?? turnId, results).forEach((id, i) => result(`${id}-out`, nameOf(results[i]!), responseBodyText(results[i]!.responseBody)));

    const open = new Map<string, [string, string]>(); // traceId → [record id, tool name]
    for (const event of invocation.events ?? []) {
      if ('chunk' in event) {
        answer.push(chunkText(event.chunk?.bytes));
      } else if ('returnControl' in event) {
        const control = event.returnControl ?? {};
        const inputs = ((control.invocationInputs ?? []) as Obj[]).map(unwrap);
        callIds(control.invocationId ?? turnId, inputs).forEach((id, i) => {
          const inp = inputs[i]!;
          const args = inp.requestBody ? { ...params(inp.parameters), requestBody: inp.requestBody } : params(inp.parameters);
          call(id, nameOf(inp), args);
        });
      } else if ('trace' in event) {
        const envelope = event.trace ?? {};
        if ((envelope.callerChain ?? []).length > 1 && !opts.includeCollaboratorTraces) continue;
        const when = envelope.eventTime instanceof Date ? envelope.eventTime : undefined;
        const orch: Obj = envelope.trace?.orchestrationTrace ?? {};
        if (orch.rationale?.text) {
          add(`${orch.rationale.traceId ?? turnId}-rationale`, 'agent_reasoning', when, {
            participant_id: agent,
            category: 'Trace',
            variable: { OutputValueText: orch.rationale.text },
          });
        }
        const reasoning = orch.modelInvocationOutput?.reasoningContent?.reasoningText?.text;
        if (reasoning) {
          add(`${orch.modelInvocationOutput.traceId ?? turnId}-reasoning`, 'agent_reasoning', when, {
            participant_id: agent,
            category: 'Trace',
            variable: { OutputValueText: reasoning },
          });
        }
        if (orch.invocationInput) traceCall(orch.invocationInput, when, call, open);
        if (orch.observation) traceResult(orch.observation, when, result, open);
      }
      // files, and exception events (the SDK throws those), carry no conversation content.
    }
  });
  const text = answer.join('');
  if (text.trim()) add(`${turnId}-answer`, 'agent_response', undefined, { participant_id: agent, content: text });
  return records;
}

type Emit = (id: string, name: string, value: unknown, when?: Date) => void;

function traceCall(inp: Obj, when: Date | undefined, call: Emit, open: Map<string, [string, string]>): void {
  if (NOT_TOOLS.has(inp.invocationType ?? '')) return;
  let name: string;
  let args: unknown;
  if (inp.actionGroupInvocationInput) {
    const group = inp.actionGroupInvocationInput;
    if (group.executionType === 'RETURN_CONTROL') return; // the returnControl event that follows is the call
    name = nameOf(group);
    args = group.requestBody ? { ...params(group.parameters), requestBody: group.requestBody } : params(group.parameters);
  } else if (inp.knowledgeBaseLookupInput) {
    name = `knowledge_base:${inp.knowledgeBaseLookupInput.knowledgeBaseId ?? ''}`;
    args = inp.knowledgeBaseLookupInput.text ?? '';
  } else if (inp.codeInterpreterInvocationInput) {
    name = 'code_interpreter';
    args = inp.codeInterpreterInvocationInput.code ?? '';
  } else if (inp.agentCollaboratorInvocationInput) {
    name = `agent:${inp.agentCollaboratorInvocationInput.agentCollaboratorName ?? ''}`;
    args = inp.agentCollaboratorInvocationInput.input?.text ?? '';
  } else {
    return;
  }
  const traceId = inp.traceId ?? '';
  open.set(traceId, [`${traceId}-call`, name]);
  call(`${traceId}-call`, name, args, when);
}

function traceResult(obs: Obj, when: Date | undefined, result: Emit, open: Map<string, [string, string]>): void {
  const traceId = obs.traceId ?? '';
  const opened = open.get(traceId);
  if (!opened) return; // FINISH / ASK_USER / reprompt, or a call this mapping skipped
  open.delete(traceId);
  const [id, name] = opened;
  let output: unknown;
  if (obs.actionGroupInvocationOutput) output = obs.actionGroupInvocationOutput.text ?? '';
  else if (obs.knowledgeBaseLookupOutput) output = referencesText(obs.knowledgeBaseLookupOutput.retrievedReferences);
  else if (obs.codeInterpreterInvocationOutput) {
    const code = obs.codeInterpreterInvocationOutput;
    output = code.executionError || code.executionOutput || (code.executionTimeout ? '[timeout]' : '');
  } else if (obs.agentCollaboratorInvocationOutput) output = obs.agentCollaboratorInvocationOutput.output?.text ?? '';
  else return;
  result(`${id}-out`, name, output, when);
}

/** One `invoke()`: the answer, every raw event, and any return control left for the caller. */
export interface BedrockAgentTurn {
  text: string;
  sessionId: string;
  events: Obj[];
  returnControl?: Obj;
}

export interface BedrockAgentsAdapterOptions extends AdapterOptions {
  client?: Pick<BedrockAgentRuntimeClient, 'send'>;
  bedrockAgentId?: string;
  bedrockAgentAliasId?: string;
  includeCollaboratorTraces?: boolean;
  /** The action group the memory tools were created in. Default `ACTION_GROUP`. */
  actionGroupName?: string;
  /** The prompt session attribute for context. Default `CONTEXT_ATTRIBUTE`. */
  contextAttribute?: string;
}

export interface InvokeOptions extends CallOptions {
  sessionId: string;
  bedrockAgentId?: string;
  bedrockAgentAliasId?: string;
  sessionState?: Obj;
  /** `functionResult` / `apiResult` entries answering `turn.returnControl`. */
  returnControlResults?: Obj[];
  invocationId?: string;
  /** Answer `get_context_pack` and add the pack catalog. Must match the `actionGroup` the agent was created with. Default true. */
  contextPackTool?: boolean;
  /** Pack ids this agent advertises: the catalog until the server's pack list loads. */
  validPackIds?: string[];
  /** Pack-tool tuning (`paramDefaults`, `timeoutMs`); its `validPackIds` count as `validPackIds`. */
  contextPacks?: ContextPackToolOptions;
  formatter?: ContextFormatter;
  maxRoundTrips?: number;
  /** Passed through to `InvokeAgent` (`memoryId`, `endSession`, ...). */
  invokeInput?: Partial<InvokeAgentCommandInput>;
}

/** Amazon Bedrock Agents adapter: one instance per Bedrock agent alias. */
export class BedrockAgentsAdapter extends RuntimeAdapter {
  readonly client?: Pick<BedrockAgentRuntimeClient, 'send'>;
  readonly bedrockAgentId: string;
  readonly bedrockAgentAliasId: string;
  readonly includeCollaboratorTraces: boolean;
  readonly actionGroupName: string;
  readonly contextAttribute: string;
  /** (session, auth) → [invocationId, memory results held while the caller answers its own action groups]. */
  private readonly held = new Map<string, Map<unknown, [string | undefined, Obj[]]>>();

  constructor({
    client,
    bedrockAgentId = '',
    bedrockAgentAliasId = '',
    includeCollaboratorTraces = false,
    actionGroupName = ACTION_GROUP,
    contextAttribute = CONTEXT_ATTRIBUTE,
    ...opts
  }: BedrockAgentsAdapterOptions) {
    super('BedrockAgentsAdapter', 'BedrockAgents', opts);
    this.client = client;
    this.bedrockAgentId = bedrockAgentId;
    this.bedrockAgentAliasId = bedrockAgentAliasId;
    this.includeCollaboratorTraces = includeCollaboratorTraces;
    this.actionGroupName = actionGroupName;
    this.contextAttribute = contextAttribute;
  }

  /**
   * `CreateAgentActionGroup` input (add `agentId` and `agentVersion`):
   * `recall_customer_context` and `get_context_pack` as a RETURN_CONTROL
   * function schema. Pass the same `contextPackTool` to `invoke`.
   * (`contextPacks` is the earlier name of `contextPackTool`.)
   */
  static actionGroup({
    name = ACTION_GROUP,
    contextPackTool,
    contextPacks,
  }: { name?: string; contextPackTool?: boolean; /** @deprecated use contextPackTool */ contextPacks?: boolean } = {}) {
    const functions: Obj[] = [
      {
        name: RECALL_TOOL_NAME,
        description: RECALL_TOOL_DESCRIPTION.slice(0, 1200),
        parameters: {
          topic: { type: 'string', description: RECALL_TOPIC_DESCRIPTION, required: false },
        },
      },
    ];
    if (contextPackTool ?? contextPacks ?? true) {
      functions.push({
        name: CONTEXT_PACK_TOOL_NAME,
        description: PACK_DESCRIPTION,
        parameters: {
          context_pack_id: { type: 'string', description: CONTEXT_PACK_ID_DESCRIPTION, required: true },
          params: { type: 'string', description: CONTEXT_PACK_PARAMS_DESCRIPTION, required: false },
          context_pack_version: { type: 'integer', description: CONTEXT_PACK_VERSION_DESCRIPTION, required: false },
        },
      });
    }
    return {
      actionGroupName: name,
      actionGroupExecutor: { customControl: 'RETURN_CONTROL' as const },
      functionSchema: { functions },
      actionGroupState: 'ENABLED' as const,
    };
  }

  /**
   * Run one turn: add context, `InvokeAgent` with traces, answer recall and
   * pack calls (up to `maxRoundTrips`), ingest. `contextPackTool` must match
   * the `actionGroup` your agent was created with; `validPackIds` pins the pack
   * ids this agent advertises. To continue after `turn.returnControl`, pass
   * `undefined` text with `returnControlResults` and `invocationId`; memory
   * results from the same round are added for you. If `maxRoundTrips` runs
   * out while Bedrock waits on recall or pack answers, `turn.returnControl` is
   * set too; resume with `undefined` text and that `invocationId` alone.
   */
  async invoke(inputText: string | undefined, opts: InvokeOptions): Promise<BedrockAgentTurn> {
    if (!this.client) throw new Error('BedrockAgentsAdapter.invoke needs client: new BedrockAgentRuntimeClient({...})');
    const { sessionId } = opts;
    const call: CallOptions = { auth: opts.auth, ownerId: opts.ownerId };
    const baseState: Obj = { ...(opts.sessionState ?? {}) };
    const resolved = await this.runtime.resolve(sessionId, call);
    const contextPackTool = opts.contextPackTool ?? true;
    const validPackIds = opts.validPackIds ?? opts.contextPacks?.validPackIds;
    const packs: ContextPackToolOptions | undefined = contextPackTool ? { ...opts.contextPacks, validPackIds: validPackIds ?? [] } : undefined;
    if (contextPackTool && validPackIds?.length) this.runtime.pinPacks(validPackIds, 'BedrockAgentsAdapter');
    // The context read and the catalog fetch run together.
    const seeded = (
      await Promise.all([
        this.runtime.seededContext(resolved, opts.formatter ?? defaultContextFormatter),
        contextPackTool ? this.runtime.contextPackBlock(resolved) : '',
      ])
    )
      .filter(Boolean)
      .join('\n\n');
    if (seeded) baseState.promptSessionAttributes = { ...(baseState.promptSessionAttributes ?? {}), [this.contextAttribute]: seeded };

    let results = [...(opts.returnControlResults ?? [])];
    let invocationId = opts.invocationId;
    const held = this.held.get(sessionId)?.get(opts.auth);
    // Held results go with the caller's own, or alone when the caller
    // resumes (undefined text) a round that ran out of round trips.
    if (held && (invocationId === undefined || invocationId === held[0]) && (results.length || inputText === undefined)) {
      invocationId = held[0];
      // Our action group's calls are answered already: drop any answer the caller gave them.
      results = [...held[1], ...results.filter((r) => unwrap(r).actionGroup !== this.actionGroupName)];
    } else if (inputText === undefined && !results.length) {
      throw new Error(
        'BedrockAgentsAdapter.invoke(undefined, ...) needs returnControlResults, or the invocationId of a round handed back with turn.returnControl',
      );
    }
    this.forget(sessionId, opts.auth);

    const invocations: BedrockInvocation[] = [];
    const allEvents: Obj[] = [];
    let text: string | undefined = inputText;
    let pending: Obj | undefined;
    let control: Obj | undefined;
    const hold = (id: string | undefined, memoryResults: Obj[]) => {
      if (!this.held.has(sessionId)) this.held.set(sessionId, new Map());
      this.held.get(sessionId)!.set(opts.auth, [id, memoryResults]);
    };
    try {
      for (let round = 0; round < Math.max(1, opts.maxRoundTrips ?? 5); round++) {
        const state: Obj = { ...baseState };
        if (results.length) Object.assign(state, { returnControlInvocationResults: results, invocationId });
        const request: InvokeAgentCommandInput = {
          agentId: opts.bedrockAgentId || this.bedrockAgentId,
          agentAliasId: opts.bedrockAgentAliasId || this.bedrockAgentAliasId,
          sessionId,
          enableTrace: true,
          ...opts.invokeInput,
          ...(text ? { inputText: text } : {}),
          ...(Object.keys(state).length ? { sessionState: state } : {}),
        };
        const response = await this.client.send(new InvokeAgentCommand(request));
        const events: Obj[] = [];
        for await (const event of (response.completion ?? []) as AsyncIterable<ResponseStream>) events.push(event);
        allEvents.push(...events);
        invocations.push({ inputText: text ?? null, sessionState: state, events });
        text = undefined;
        results = [];
        control = events.find((e) => e.returnControl)?.returnControl as Obj | undefined;
        if (!control) break;
        const inputs = ((control.invocationInputs ?? []) as Obj[]).map(unwrap);
        const memory = inputs.filter((i) => i.actionGroup === this.actionGroupName);
        const memoryResults: Obj[] = [];
        for (const m of memory) memoryResults.push(await this.answer(m, sessionId, call, packs));
        invocationId = control.invocationId;
        if (memory.length < inputs.length) {
          // Bedrock wants every result of a round together: hold ours until the caller answers its own.
          if (memoryResults.length) hold(invocationId, memoryResults);
          pending = control;
          break;
        }
        results = memoryResults;
      }
      if (results.length) {
        // Out of round trips with our answers unsent: Bedrock is still waiting,
        // so hold them and hand the round back (resume with
        // invoke(undefined, { invocationId: turn.returnControl.invocationId })).
        hold(invocationId, results);
        pending = control;
      }
    } finally {
      if (invocations.length) {
        void this.runtime.track(this.runtime.ingestTurn(sessionId, (owner) => this.recordsFromInvocations(invocations, { sessionId, ownerId: owner }), call));
      }
    }
    const answer = allEvents
      .filter((e) => e.chunk)
      .map((e) => chunkText(e.chunk.bytes))
      .join('');
    return { text: answer, sessionId, events: allEvents, returnControl: pending };
  }

  /** Drop `auth`'s held answers in `sessionId`, and the session's entry once it is empty. */
  private forget(sessionId: string, auth: unknown): void {
    const bySession = this.held.get(sessionId);
    if (bySession?.delete(auth) && !bySession.size) this.held.delete(sessionId);
  }

  /** Also forget that user's held round-trip answers. */
  override async release(auth: PerCallAuth): Promise<void> {
    for (const sessionId of [...this.held.keys()]) this.forget(sessionId, auth);
    await super.release(auth);
  }

  /** Also forget the conversation's held round-trip answers. */
  override async endSession(sessionId: string): Promise<void> {
    this.held.delete(sessionId);
    await super.endSession(sessionId);
  }

  /** Also forget every held round-trip answer. */
  override async close(): Promise<void> {
    this.held.clear();
    await super.close();
  }

  private async answer(invocation: Obj, sessionId: string, call: CallOptions, contextPacks?: ContextPackToolOptions): Promise<Obj> {
    const name = nameOf(invocation);
    let body: string;
    let failed = false;
    try {
      const args = params(invocation.parameters);
      if (name === CONTEXT_PACK_TOOL_NAME && 'context_pack_version' in args) args.context_pack_version = packVersion(args.context_pack_version);
      // Only the tools this turn offers: get_context_pack is unknown when contextPackTool is false.
      const output = name === CONTEXT_PACK_TOOL_NAME && !contextPacks ? undefined : await this.runtime.callTool(name, args, sessionId, call, contextPacks);
      body = toText(output ?? { status: 'unknown_tool', name });
      failed = output === undefined;
    } catch (error) {
      // A failed read must not end the agent's turn.
      body = toText({ status: 'error', error: (error as Error)?.name ?? 'Error' });
      failed = true;
    }
    return {
      functionResult: {
        actionGroup: invocation.actionGroup ?? this.actionGroupName,
        function: name,
        responseBody: { TEXT: { body } },
        ...(failed ? { responseState: 'FAILURE' } : {}),
      },
    };
  }

  /** Map `InvokeAgent` calls (request + events) to records; `ownerId` is the end user's participant id. */
  recordsFromInvocations(
    invocations: ReadonlyArray<BedrockInvocation>,
    { sessionId, ownerId = '', turnId }: { sessionId: string; ownerId?: string; turnId?: string },
  ): AceRecord[] {
    return recordsFromInvocations(invocations, {
      sessionId,
      agentId: this.agentId,
      ownerParticipantId: ownerId,
      agentParticipantId: this.agentId,
      turnId: turnId ?? turnKey(sessionId, invocations),
      includeCollaboratorTraces: this.includeCollaboratorTraces,
    });
  }

  /** Records for `InvokeAgent` calls (request + events). Pure. */
  snapshot(
    sessionId: string,
    invocations: ReadonlyArray<BedrockInvocation> = [],
    { ownerId, turnId }: { ownerId?: string; turnId?: string } = {},
  ): AceRecord[] {
    return this.recordsFromInvocations(invocations, { sessionId, ownerId, turnId });
  }

  /** Post `InvokeAgent` calls you ran yourself: each `{ inputText, sessionState, events }`. */
  async pushInvocations(
    sessionId: string,
    invocations: ReadonlyArray<BedrockInvocation>,
    { ownerId, turnId, auth }: CallOptions & { turnId?: string } = {},
  ): Promise<void> {
    await this.runtime.track(
      this.runtime.ingestTurn(sessionId, (owner) => this.recordsFromInvocations(invocations, { sessionId, ownerId: owner, turnId }), { auth, ownerId }),
    );
  }

  /**
   * Ingest one `InvokeAgent` call you ran yourself for `auth`'s end user (non-blocking delivery).
   * @deprecated Use `pushInvocations(sessionId, [{ inputText, sessionState, events }], { auth })`, as in Python.
   */
  async ingestInvocation(
    events: Obj[],
    opts: CallOptions & { sessionId: string; inputText?: string; sessionState?: Obj; turnId?: string },
  ): Promise<AceRecord[]> {
    const { auth, ownerId, ...rest } = opts;
    const { owner } = await this.runtime.resolve(opts.sessionId, { auth, ownerId });
    const invocation = { inputText: opts.inputText ?? null, sessionState: opts.sessionState ?? {}, events };
    const records = this.recordsFromInvocations([invocation], { ...rest, ownerId: owner });
    return this.runtime.ingest(opts.sessionId, records, { auth, ownerId });
  }
}
