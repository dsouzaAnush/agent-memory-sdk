// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { BedrockAgentsAdapter, MEMORY_ACTION_GROUP, recordsFromInvocations, turnKey } from '../src/bedrock-agents/index.ts';
import { pyBytesRepr, pyDatetimeStr } from '../src/py-json.ts';
import type { AceRecord } from '../src/models.ts';
import { afterEach } from 'vitest';
import { quietLogger, startFakeBeacon, testAuth } from './fake-beacon.ts';

// Generated from the Python adapter by scripts/build_bedrock_fixture.py.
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

/** As Python's model_dump(mode="json", exclude_none, exclude_defaults), without the timestamp. */
function comparable(r: AceRecord) {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(r)) {
    if (v === undefined || v === null || k === 'timestamp' || (k === 'category' && v === 'Message')) continue;
    out[k] = v;
  }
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
      actionGroup: MEMORY_ACTION_GROUP,
      function: 'recall_customer_context',
      parameters: [{ name: 'topic', type: 'string', value: topic }],
    },
  });

  let stop: (() => Promise<void>) | undefined;
  afterEach(() => stop?.());

  async function setup(script: any[][]) {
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
    expect(t.requests[0].sessionState.promptSessionAttributes.agent_memory_context).toContain('Prefers email');
    expect(t.recall).toHaveBeenCalledWith('s1', { auth: alice, ownerId: undefined }, 'orders', { onMiss: 'empty' });
    const reads = t.fake.seen.filter((r) => r.method === 'GET' && r.path === '/api/v1/agentic/context');
    expect(reads.map((r) => r.query.owner_id)).toEqual(['alice', 'alice']);
    expect(t.requests[1].inputText).toBeUndefined();
    expect(t.requests[1].sessionState).toMatchObject({
      invocationId: 'inv-1',
      returnControlInvocationResults: [
        {
          functionResult: {
            actionGroup: MEMORY_ACTION_GROUP,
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

  it('a failed memory read answers FAILURE instead of ending the turn', async () => {
    const t = await setup([[{ returnControl: { invocationId: 'inv-3', invocationInputs: [memoryCall('x')] } }], [chunk('ok')]]);
    t.recall.mockRejectedValueOnce(new TypeError('network'));
    await t.ace.invoke('hi', { sessionId: 's1', auth: testAuth() });
    expect(t.requests[1].sessionState.returnControlInvocationResults[0].functionResult).toMatchObject({
      responseState: 'FAILURE',
      responseBody: { TEXT: { body: '{"status":"error","error":"TypeError"}' } },
    });
  });

  it('action group schema', () => {
    const group = BedrockAgentsAdapter.actionGroup({ contextPacks: true });
    expect(group.actionGroupExecutor).toEqual({ customControl: 'RETURN_CONTROL' });
    expect(group.functionSchema.functions.map((f) => f.name)).toEqual(['recall_customer_context', 'get_context_pack']);
  });
});
