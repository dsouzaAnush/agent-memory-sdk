// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { ACTION_GROUP, BedrockAgentsAdapter, CONTEXT_ATTRIBUTE, recordsFromInvocations, turnKey } from '../src/bedrock-agents/index.ts';
import { pyBytesRepr, pyDatetimeStr } from '../src/py-json.ts';
import type { AceRecord } from '../src/models.ts';
import { afterEach } from 'vitest';
import { quietLogger, startFakeBeacon, testAuth } from './fake-beacon.ts';

// Generated from the Python adapter by scripts/build_fixtures.py.
const FIXTURE: {
  cases: Array<{
    name: string;
    session_id: string;
    include_collaborator_traces: boolean;
    invocations: any[];
    turn_key: string;
    records: Array<Record<string, unknown>>;
  }>;
} = JSON.parse(readFileSync(new URL('./fixtures/frameworks/bedrock_agents_turns.json', import.meta.url), 'utf8'));

/** `{$bytes}` / `{$datetime}` back to what the AWS JS SDK yields: Uint8Array and Date. */
function decode(value: any): any {
  if (Array.isArray(value)) return value.map(decode);
  if (value && typeof value === 'object') {
    const keys = Object.keys(value);
    if (keys.length === 1 && keys[0] === '$bytes') return new TextEncoder().encode(value.$bytes);
    if (keys.length === 1 && keys[0] === '$datetime') return new Date(value.$datetime);
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, decode(v)]));
  }
  return value;
}

/** As Python's model_dump(mode="json", exclude_none), without the timestamp. */
function comparable(r: AceRecord) {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(r)) {
    if (v === undefined || v === null || k === 'timestamp') continue;
    out[k] = v;
  }
  out.category = r.category ?? 'Message'; // the Python model's default
  return out;
}

describe('conformance: bedrock_agents_turns.json', () => {
  it.each(FIXTURE.cases)('$name', (c) => {
    const invocations = decode(c.invocations);
    expect(turnKey(c.session_id, invocations)).toBe(c.turn_key);
    const records = recordsFromInvocations(invocations, {
      sessionId: c.session_id,
      agentId: 'support-bot',
      ownerParticipantId: 'alice',
      agentParticipantId: 'support-bot',
      turnId: c.turn_key,
      includeCollaboratorTraces: c.include_collaborator_traces,
    });
    expect(records.map(comparable)).toEqual(c.records);
    const stamps = records.map((r) => (r.timestamp as Date).getTime());
    expect(new Set(stamps).size).toBe(stamps.length);
    expect([...stamps].sort((a, b) => a - b)).toEqual(stamps);
  });
});

describe('Python stringification', () => {
  it('bytes repr and datetime str', () => {
    expect(pyBytesRepr(new TextEncoder().encode("it's\n\\é"))).toBe('b"it\'s\\n\\\\\\xc3\\xa9"');
    expect(pyBytesRepr(new TextEncoder().encode('a\'b"c'))).toBe("b'a\\'b\"c'");
    expect(pyDatetimeStr(new Date('2026-11-04T12:00:00Z'))).toBe('2026-11-04 12:00:00+00:00');
    expect(pyDatetimeStr(new Date('2026-11-04T12:00:00.5Z'))).toBe('2026-11-04 12:00:00.500000+00:00');
  });
});

describe('BedrockAgentsAdapter.invoke', () => {
  const chunk = (text: string) => ({ chunk: { bytes: new TextEncoder().encode(text) } });
  const memoryCall = (topic: string) => ({
    functionInvocationInput: {
      actionGroup: ACTION_GROUP,
      function: 'recall_customer_context',
      parameters: [{ name: 'topic', type: 'string', value: topic }],
    },
  });

  let stop: (() => Promise<void>) | undefined;
  afterEach(() => stop?.());

  async function setup(script: any[][], extra: Record<string, unknown> = {}) {
    const fake = await startFakeBeacon({ context: { userContext: [{ sourceType: 'memory', entry: 'Prefers email' }] } });
    stop = fake.close;
    const requests: any[] = [];
    const client = {
      send: vi.fn(async (command: { input: unknown }) => {
        requests.push(structuredClone(command.input));
        const events = script.shift()!;
        return {
          completion: (async function* () {
            yield* events;
          })(),
        };
      }),
    };
    const ace = new BedrockAgentsAdapter({
      agentId: 'support-bot',
      fetch: fake.fetch,
      logger: quietLogger,
      client: client,
      bedrockAgentId: 'AG',
      bedrockAgentAliasId: 'AL',
      ...extra,
    });
    const recall = vi.spyOn(ace.runtime, 'recall');
    return { ace, fake, requests, recall };
  }

  it('seeds context, answers memory calls in-process, and ingests one turn', async () => {
    const t = await setup([[{ returnControl: { invocationId: 'inv-1', invocationInputs: [memoryCall('orders')] } }], [chunk('It is '), chunk('late.')]]);
    const alice = testAuth('alice');
    const turn = await t.ace.invoke('Where is 1042?', { sessionId: 's1', auth: alice });
    await t.ace.close();

    expect(turn.text).toBe('It is late.');
    expect(turn.returnControl).toBeUndefined();
    expect(t.requests[0]).toMatchObject({ agentId: 'AG', agentAliasId: 'AL', sessionId: 's1', enableTrace: true, inputText: 'Where is 1042?' });
    expect(t.requests[0].sessionState.promptSessionAttributes.agent_context).toContain('Prefers email');
    // The pack catalog rides in the same attribute, as in Python.
    expect(t.requests[0].sessionState.promptSessionAttributes.agent_context).toContain('[Available context packs]');
    expect(t.recall).toHaveBeenCalledWith('s1', { auth: alice, ownerId: undefined }, 'orders', { onMiss: 'empty' });
    const reads = t.fake.seen.filter((r) => r.method === 'GET' && r.path === '/api/v1/agentic/context');
    expect(reads.map((r) => r.query.owner_id)).toEqual(['alice', 'alice']);
    expect(t.requests[1].inputText).toBeUndefined();
    expect(t.requests[1].sessionState).toMatchObject({
      invocationId: 'inv-1',
      returnControlInvocationResults: [
        {
          functionResult: {
            actionGroup: ACTION_GROUP,
            function: 'recall_customer_context',
            responseBody: { TEXT: { body: '{"userContext":[{"sourceType":"memory","entry":"Prefers email"}]}' } },
          },
        },
      ],
    });
    expect(t.fake.entryPosts()).toHaveLength(1);
    expect(t.fake.entryPosts()[0]!.headers.owner_id).toBe('alice');
    expect(t.fake.entries().map((e: any) => e.type)).toEqual(['user_message', 'tool_call', 'tool_result', 'agent_response']);
  });

  it('holds memory results while the caller answers its own action groups', async () => {
    const own = { functionInvocationInput: { actionGroup: 'orders', function: 'refund', parameters: [] } };
    const t = await setup([[{ returnControl: { invocationId: 'inv-2', invocationInputs: [memoryCall('refunds'), own] } }], [chunk('Refunded.')]]);
    const auth = testAuth('bob');
    const first = await t.ace.invoke('Refund 1042', { sessionId: 's1', auth });
    expect(first.returnControl?.invocationId).toBe('inv-2');

    const mine = { functionResult: { actionGroup: 'orders', function: 'refund', responseBody: { TEXT: { body: 'done' } } } };
    const second = await t.ace.invoke(undefined, { sessionId: 's1', auth, returnControlResults: [mine] });
    expect(second.text).toBe('Refunded.');
    const results = t.requests[1].sessionState.returnControlInvocationResults;
    expect(results.map((r: any) => r.functionResult.function)).toEqual(['recall_customer_context', 'refund']);
    expect(t.requests[1].sessionState.invocationId).toBe('inv-2');
  });

  it('running out of round trips hands the round back; resuming with its invocationId sends the held answers', async () => {
    const t = await setup([[{ returnControl: { invocationId: 'inv-9', invocationInputs: [memoryCall('tier')] } }], [chunk("You're Gold tier.")]]);
    const auth = testAuth('dana');
    const turn = await t.ace.invoke('What tier am I?', { sessionId: 'ses-9', auth, maxRoundTrips: 1 });
    expect(t.requests).toHaveLength(1);
    expect(turn.returnControl?.invocationId).toBe('inv-9');
    const final = await t.ace.invoke(undefined, { sessionId: 'ses-9', auth, invocationId: 'inv-9' });
    await t.ace.close();

    expect(final.text).toBe("You're Gold tier.");
    const resumed = t.requests[1].sessionState;
    expect(resumed.invocationId).toBe('inv-9');
    expect(resumed.returnControlInvocationResults).toHaveLength(1);
    expect(JSON.parse(resumed.returnControlInvocationResults[0].functionResult.responseBody.TEXT.body)).toEqual({
      userContext: [{ sourceType: 'memory', entry: 'Prefers email' }],
    });
  });

  it("resuming ignores the caller's answers to our own calls", async () => {
    const t = await setup([[{ returnControl: { invocationId: 'inv-10', invocationInputs: [memoryCall('tier')] } }], [chunk('Gold.')]]);
    const auth = testAuth('erin');
    const turn = await t.ace.invoke('Tier?', { sessionId: 'ses-10', auth, maxRoundTrips: 1 });
    const theirs = {
      functionResult: { actionGroup: ACTION_GROUP, function: 'recall_customer_context', responseState: 'FAILURE', responseBody: { TEXT: { body: '?' } } },
    };
    await t.ace.invoke(undefined, { sessionId: 'ses-10', auth, returnControlResults: [theirs], invocationId: turn.returnControl?.invocationId });
    await t.ace.close();

    const results = t.requests[1].sessionState.returnControlInvocationResults;
    expect(results).toHaveLength(1);
    expect(JSON.parse(results[0].functionResult.responseBody.TEXT.body)).toEqual({
      userContext: [{ sourceType: 'memory', entry: 'Prefers email' }],
    });
  });

  it('resuming with nothing to send is a clear error', async () => {
    const t = await setup([]);
    await expect(t.ace.invoke(undefined, { sessionId: 'ses-11', auth: testAuth('f'), invocationId: 'nope' })).rejects.toThrow('needs returnControlResults');
    expect(t.requests).toHaveLength(0);
    await t.ace.close();
  });

  it('ending the session drops a held round', async () => {
    const t = await setup([[{ returnControl: { invocationId: 'inv-12', invocationInputs: [memoryCall('tier')] } }]]);
    const auth = testAuth('gil');
    await t.ace.invoke('Tier?', { sessionId: 'ses-12', auth, maxRoundTrips: 1 });
    await t.ace.endSession('ses-12');
    await expect(t.ace.invoke(undefined, { sessionId: 'ses-12', auth, invocationId: 'inv-12' })).rejects.toThrow('needs returnControlResults');
    expect(t.requests).toHaveLength(1);
    await t.ace.close();
  });

  it('a failed memory read answers FAILURE instead of ending the turn', async () => {
    const t = await setup([[{ returnControl: { invocationId: 'inv-3', invocationInputs: [memoryCall('x')] } }], [chunk('ok')]]);
    t.recall.mockRejectedValueOnce(new TypeError('network'));
    await t.ace.invoke('hi', { sessionId: 's1', auth: testAuth() });
    expect(t.requests[1].sessionState.returnControlInvocationResults[0].functionResult).toMatchObject({
      responseState: 'FAILURE',
      responseBody: { TEXT: { body: '{"status":"error","error":"TypeError"}' } },
    });
  });

  it('action group schema matches Python: both tools by default, the pack version param, under 1200 chars', () => {
    expect(ACTION_GROUP).toBe('agent_context');
    expect(CONTEXT_ATTRIBUTE).toBe('agent_context');
    const group = BedrockAgentsAdapter.actionGroup();
    expect(group.actionGroupName).toBe('agent_context');
    expect(group.actionGroupExecutor).toEqual({ customControl: 'RETURN_CONTROL' });
    expect(group.functionSchema.functions.map((f) => f.name)).toEqual(['recall_customer_context', 'get_context_pack']);
    const pack = group.functionSchema.functions[1]!;
    expect(Object.keys(pack.parameters)).toEqual(['context_pack_id', 'params', 'context_pack_version']);
    expect(pack.parameters.context_pack_version).toMatchObject({ type: 'integer', required: false });
    expect(pack.description.length).toBeLessThanOrEqual(1200);
    expect(pack.description).toMatch(/Versioning rules are in the context-pack instruction\.$/);
    expect(BedrockAgentsAdapter.actionGroup({ contextPackTool: false }).functionSchema.functions).toHaveLength(1);
    expect(BedrockAgentsAdapter.actionGroup({ contextPacks: false }).functionSchema.functions).toHaveLength(1);
  });

  it('answers get_context_pack with the string version Bedrock sends as an integer', async () => {
    const packCall = {
      functionInvocationInput: {
        actionGroup: ACTION_GROUP,
        function: 'get_context_pack',
        parameters: [
          { name: 'context_pack_id', type: 'string', value: 'Orders' },
          { name: 'context_pack_version', type: 'integer', value: '7' },
        ],
      },
    };
    const t = await setup([[{ returnControl: { invocationId: 'inv-5', invocationInputs: [packCall] } }], [chunk('ok')]]);
    const getPack = vi.spyOn(t.ace.runtime, 'getContextPack');
    await t.ace.invoke('orders?', { sessionId: 's1', auth: testAuth(), validPackIds: ['Orders'] });
    expect(getPack).toHaveBeenCalledWith('s1', expect.anything(), 'Orders', expect.objectContaining({ version: 7 }));
    expect(t.requests[0].sessionState.promptSessionAttributes.agent_context).toContain('"Orders"');
  });

  it('with contextPackTool false, get_context_pack is an unknown tool and no catalog is sent', async () => {
    const packCall = { functionInvocationInput: { actionGroup: ACTION_GROUP, function: 'get_context_pack', parameters: [] } };
    const t = await setup([[{ returnControl: { invocationId: 'inv-6', invocationInputs: [packCall] } }], [chunk('ok')]]);
    await t.ace.invoke('hi', { sessionId: 's1', auth: testAuth(), contextPackTool: false });
    expect(t.requests[0].sessionState.promptSessionAttributes.agent_context).not.toContain('[Available context packs]');
    expect(t.requests[1].sessionState.returnControlInvocationResults[0].functionResult).toMatchObject({
      responseState: 'FAILURE',
      responseBody: { TEXT: { body: '{"status":"unknown_tool","name":"get_context_pack"}' } },
    });
  });

  it('agents made with the old names keep working through actionGroupName and contextAttribute', async () => {
    const old = { functionInvocationInput: { actionGroup: 'agent_memory', function: 'recall_customer_context', parameters: [] } };
    const t = await setup([[{ returnControl: { invocationId: 'inv-7', invocationInputs: [old] } }], [chunk('ok')]], {
      actionGroupName: 'agent_memory',
      contextAttribute: 'agent_memory_context',
    });
    const turn = await t.ace.invoke('hi', { sessionId: 's1', auth: testAuth() });
    expect(turn.returnControl).toBeUndefined();
    expect(t.requests[0].sessionState.promptSessionAttributes.agent_memory_context).toContain('Prefers email');
    expect(t.requests[1].sessionState.returnControlInvocationResults[0].functionResult.actionGroup).toBe('agent_memory');
  });

  it('held results are per auth object, as in Python: a second auth for the same user does not get them', async () => {
    const own = { functionInvocationInput: { actionGroup: 'orders', function: 'refund', parameters: [] } };
    const t = await setup([[{ returnControl: { invocationId: 'inv-8', invocationInputs: [memoryCall('r'), own] } }], [chunk('x')]]);
    await t.ace.invoke('Refund', { sessionId: 's1', auth: testAuth('bob') });
    const mine = { functionResult: { actionGroup: 'orders', function: 'refund', responseBody: { TEXT: { body: 'done' } } } };
    await t.ace.invoke(undefined, { sessionId: 's1', auth: testAuth('bob'), returnControlResults: [mine] });
    expect(t.requests[1].sessionState.returnControlInvocationResults.map((r: any) => r.functionResult.function)).toEqual(['refund']);
  });

  it('snapshot is pure; pushInvocations posts calls you ran yourself', async () => {
    const t = await setup([]);
    const invocation = { inputText: 'hi', sessionState: {}, events: [chunk('hello')] };
    const records = t.ace.snapshot('s9', [invocation], { ownerId: 'alice', turnId: 'turn-x' });
    expect(records.map((r) => [r.event_type, r.interaction_id])).toEqual([
      ['user_message', 'turn-x'],
      ['agent_response', 'turn-x'],
    ]);
    await t.ace.pushInvocations('s9', [invocation], { auth: testAuth('alice'), turnId: 'turn-x' });
    await t.ace.close();
    expect(t.fake.entries().map((e: any) => e.type)).toEqual(['user_message', 'agent_response']);
  });
});
