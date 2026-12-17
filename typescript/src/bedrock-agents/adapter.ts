// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

/**
 * Amazon Bedrock Agents adapter (`@aws-sdk/client-bedrock-agent-runtime` `InvokeAgent`).
 * TypeScript only: the Python SDK has no counterpart.
 *
 * Add the memory tools to your Bedrock agent once, as a RETURN_CONTROL action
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
 * `invoke()` passes seeded context as the `agent_memory_context` prompt session
 * attribute, answers memory tool calls and re-invokes, and ingests the turn
 * with traces enabled (rationale, reasoning, action group, knowledge base, code
 * interpreter and collaborator calls with results, then the answer). A
 * `returnControl` for your own action groups ends the turn with
 * `turn.returnControl` set; answer it with `invoke(undefined, { returnControlResults, ... })`.
 * One POST per `invoke`. Record ids come from Bedrock's trace and invocation
 * ids and a hash of the events, pinned by
 * test/fixtures/frameworks/bedrock_agents_turns.json.
 */
import { createHash } from 'node:crypto';
import { InvokeAgentCommand, type BedrockAgentRuntimeClient, type InvokeAgentCommandInput, type ResponseStream } from '@aws-sdk/client-bedrock-agent-runtime';
import { toText } from '../mappers/responses-items.ts';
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
import { CONTEXT_PACK_TOOL_DESCRIPTION, CONTEXT_PACK_TOOL_NAME, RECALL_TOOL_DESCRIPTION, RECALL_TOOL_NAME } from '../tool-specs.ts';

export const MEMORY_ACTION_GROUP = 'agent_memory';
export const CONTEXT_ATTRIBUTE = 'agent_memory_context';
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
      add(`${turnId}-${number}-input`, 'user_message', undefined, { participant_id: opts.ownerParticipantId, content: invocation.inputText });
    const state = invocation.sessionState ?? {};
    const results = ((state.returnControlInvocationResults ?? []) as Obj[]).map(unwrap);
    callIds(state.invocationId ?? turnId, results).forEach((id, i) => result(`${id}-result`, nameOf(results[i]!), responseBodyText(results[i]!.responseBody)));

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
  result(`${id}-result`, name, output, when);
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
}

export interface InvokeOptions extends CallOptions {
  sessionId: string;
  bedrockAgentId?: string;
  bedrockAgentAliasId?: string;
  sessionState?: Obj;
  /** `functionResult` / `apiResult` entries answering `turn.returnControl`. */
  returnControlResults?: Obj[];
  invocationId?: string;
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
  /** session → [invocationId, memory results held while the caller answers its own action groups]. */
  private readonly held = new Map<string, [string, Obj[]]>();

  constructor({ client, bedrockAgentId = '', bedrockAgentAliasId = '', includeCollaboratorTraces = false, ...opts }: BedrockAgentsAdapterOptions) {
    super('BedrockAgentsAdapter', 'BedrockAgents', opts);
    this.client = client;
    this.bedrockAgentId = bedrockAgentId;
    this.bedrockAgentAliasId = bedrockAgentAliasId;
    this.includeCollaboratorTraces = includeCollaboratorTraces;
  }

  /**
   * `CreateAgentActionGroup` input (add `agentId` and `agentVersion`): the
   * memory tools as a RETURN_CONTROL function schema; `contextPacks` adds `get_context_pack`.
   */
  static actionGroup({ contextPacks = false, name = MEMORY_ACTION_GROUP }: { contextPacks?: boolean; name?: string } = {}) {
    const functions: Obj[] = [
      {
        name: RECALL_TOOL_NAME,
        description: RECALL_TOOL_DESCRIPTION.slice(0, 1200),
        parameters: {
          topic: { type: 'string', description: 'Short label for what you are recalling. May be empty.', required: false },
        },
      },
    ];
    if (contextPacks) {
      functions.push({
        name: CONTEXT_PACK_TOOL_NAME,
        description: CONTEXT_PACK_TOOL_DESCRIPTION.slice(0, 1200),
        parameters: {
          context_pack_id: { type: 'string', description: 'One advertised pack id.', required: true },
          params: { type: 'string', required: false, description: 'JSON object of data-need parameter values keyed by parameter name, or {}.' },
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
   * Run one turn: seed context, `InvokeAgent` with traces, answer memory tool
   * calls (up to `maxRoundTrips`), ingest. To continue after
   * `turn.returnControl`, pass `undefined` text with `returnControlResults`
   * and `invocationId`; memory results from the same round are added for you.
   */
  async invoke(inputText: string | undefined, opts: InvokeOptions): Promise<BedrockAgentTurn> {
    if (!this.client) throw new Error('BedrockAgentsAdapter.invoke needs client: new BedrockAgentRuntimeClient({...})');
    const { sessionId } = opts;
    const call: CallOptions = { auth: opts.auth, ownerId: opts.ownerId };
    const baseState: Obj = { ...(opts.sessionState ?? {}) };
    const resolved = await this.runtime.resolve(sessionId, call);
    const seeded = await this.runtime.seededContext(resolved, opts.formatter ?? defaultContextFormatter);
    if (seeded) baseState.promptSessionAttributes = { ...(baseState.promptSessionAttributes ?? {}), [CONTEXT_ATTRIBUTE]: seeded };

    let results = [...(opts.returnControlResults ?? [])];
    let invocationId = opts.invocationId;
    const held = this.held.get(sessionId);
    this.held.delete(sessionId);
    if (results.length && held && (invocationId === undefined || invocationId === held[0])) {
      invocationId = held[0];
      results = [...held[1], ...results];
    }

    const invocations: BedrockInvocation[] = [];
    const allEvents: Obj[] = [];
    let text: string | undefined = inputText;
    let pending: Obj | undefined;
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
        const control = events.find((e) => e.returnControl)?.returnControl as Obj | undefined;
        if (!control) break;
        const inputs = ((control.invocationInputs ?? []) as Obj[]).map(unwrap);
        const memory = inputs.filter((i) => i.actionGroup === MEMORY_ACTION_GROUP);
        const memoryResults: Obj[] = [];
        for (const m of memory) memoryResults.push(await this.answer(m, sessionId, call, opts.contextPacks));
        invocationId = control.invocationId;
        if (memory.length < inputs.length) {
          // Bedrock wants every result of a round together: hold ours until the caller answers its own.
          if (memoryResults.length) this.held.set(sessionId, [invocationId ?? '', memoryResults]);
          pending = control;
          break;
        }
        results = memoryResults;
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

  private async answer(invocation: Obj, sessionId: string, call: CallOptions, contextPacks?: ContextPackToolOptions): Promise<Obj> {
    const name = nameOf(invocation);
    let body: string;
    let failed = false;
    try {
      const output = await this.runtime.callTool(name, params(invocation.parameters), sessionId, call, contextPacks);
      body = toText(output ?? { status: 'unknown_tool', name });
    } catch (error) {
      // A failed read must not end the agent's turn.
      body = toText({ status: 'error', error: (error as Error)?.name ?? 'Error' });
      failed = true;
    }
    return {
      functionResult: {
        actionGroup: invocation.actionGroup ?? MEMORY_ACTION_GROUP,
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

  /** Ingest one `InvokeAgent` call you ran yourself for `auth`'s end user (non-blocking delivery). */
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
