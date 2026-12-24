// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

import type OpenAI from 'openai';
import { afterEach, expect, it } from 'vitest';
import { AzureFoundryAdapter } from '../src/azure/index.ts';
import { RECALL_TOOL_NAME } from '../src/index.ts';
import { quietLogger, startFakeBeacon, testAuth } from './fake-beacon.ts';

const ALICE = testAuth('alice');
const BOB = testAuth('bob');
const CAROL = testAuth('carol');
const DEFAULT = testAuth('default');

const CONTEXT = { userContext: [{ sourceType: 'ProfileFact', entry: 'Gold tier' }] };
const T0 = 1767268800; // 2026-01-01T12:00:00Z

const response = (id: string, createdAt: number, ...output: any[]) => ({
  id,
  object: 'response',
  created_at: createdAt,
  output,
  output_text: output
    .filter((i) => i.type === 'message')
    .map((m) => m.content[0].text)
    .join(''),
});
// Foundry returns function calls without an item id.
const call = (callId: string, name: string, args: object) => ({ type: 'function_call', call_id: callId, name, arguments: JSON.stringify(args) });
const message = (id: string, text: string) => ({
  type: 'message',
  id,
  role: 'assistant',
  status: 'completed',
  content: [{ type: 'output_text', text, annotations: [] }],
});

/** The slice of `OpenAI` the adapter uses: scripted responses and one stored conversation. */
function fakeOpenAI(script: any[], items: any[] = []) {
  const requests: any[] = [];
  const stored = new Map<string, any[]>();
  const client = {
    responses: {
      create: async (body: any) => {
        requests.push(body);
        const response = script.shift();
        if (response instanceof Error) throw response;
        // Foundry stores the request input with server-assigned item ids.
        stored.set(
          response.id,
          body.input.map((item: any, i: number) => (item.role ? { ...item, type: 'message', id: `msg_in_${requests.length}_${i}` } : item)),
        );
        return response;
      },
      inputItems: {
        list: (id: string, query: { order: string; limit: number }) => {
          expect(query).toEqual({ order: 'asc', limit: 100 });
          return (async function* () {
            yield* stored.get(id)!;
          })();
        },
      },
    },
    conversations: {
      retrieve: async (id: string) => ({ id, object: 'conversation', created_at: T0, metadata: null }),
      items: {
        list: (_id: string, query: { order: string }) => {
          expect(query.order).toBe('asc');
          return (async function* () {
            yield* items;
          })();
        },
      },
    },
  };
  return { openai: client as unknown as OpenAI, requests };
}

let stop: (() => Promise<void>) | undefined;
afterEach(() => stop?.());

async function setup(openai: OpenAI, opts: { context?: Record<string, unknown>; pack?: Record<string, unknown>; contextMode?: 'auto' | 'manual' } = {}) {
  const fake = await startFakeBeacon({ context: opts.context ?? {}, pack: opts.pack });
  stop = fake.close;
  const ace = new AzureFoundryAdapter({
    agentId: 'support-bot',
    fetch: fake.fetch,
    logger: quietLogger,
    contextMode: opts.contextMode,
    openai,
  });
  return { fake, ace };
}

it('answers recall client-side, seeds once as a developer message, and ships one POST per turn', async () => {
  const { openai, requests } = fakeOpenAI([
    response('resp_1', T0, call('call_1', RECALL_TOOL_NAME, { topic: 'tier' })),
    response('resp_2', T0 + 2, message('msg_1', "You're Gold tier.")),
    response('resp_3', T0 + 9, message('msg_2', 'Anything else?')),
  ]);
  const { fake, ace } = await setup(openai, { context: CONTEXT });

  const final = await ace.respond('What tier am I?', {
    conversationId: 'conv_1',
    agentName: 'support',
    agentVersion: '3',
    auth: ALICE,
    turnId: 'turn-1',
  });
  await ace.respond('Thanks', { conversationId: 'conv_1', agentName: 'support', auth: ALICE });
  await ace.close();

  expect(final.output_text).toBe("You're Gold tier.");
  const [first, answer, secondTurn] = requests;
  expect(first.conversation).toBe('conv_1');
  expect(first.agent).toEqual({ name: 'support', type: 'agent_reference', version: '3' });
  expect(first.input[0].role).toBe('developer');
  expect(first.input[0].content).toContain('Gold tier');
  // The pack catalog rides along with the seed; unchanged, it is not resent.
  expect(first.input[0].content).toContain('[Available context packs]\n{}');
  expect(first.input[1]).toEqual({ role: 'user', content: 'What tier am I?' });
  expect(answer.input).toEqual([{ type: 'function_call_output', call_id: 'call_1', output: JSON.stringify(CONTEXT) }]);
  expect(secondTurn.input).toEqual([{ role: 'user', content: 'Thanks' }]);

  const posts = fake.entryPosts();
  expect(posts).toHaveLength(2);
  expect(posts[0]!.headers.owner_id).toBe('alice');
  const entries = posts[0]!.body.entries;
  expect(entries.map((e: any) => [e.type, e.participantId, e.role])).toEqual([
    ['user_message', 'alice', 'owner'],
    ['tool_call', 'support-bot', 'participant'],
    ['tool_result', 'support-bot', 'participant'],
    ['agent_response', 'support-bot', 'participant'],
  ]);
  expect(entries.some((e: any) => 'id' in e)).toBe(false); // Beacon assigns entry ids
  expect(new Set(entries.map((e: any) => e.interactionId))).toEqual(new Set(['turn-1']));
  expect(entries[0].timestamp).toBe('2026-01-01T12:00:00.000Z');
  expect(JSON.parse(entries[2].variable.OutputValueText)).toEqual(CONTEXT);
  expect(fake.entries().some((e: any) => String(e.content ?? '').includes('prior conversations'))).toBe(false);
});

it('returns on a function it does not own and sends its own output with the caller’s next turn', async () => {
  const { openai, requests } = fakeOpenAI([
    response('resp_1', T0, call('call_a', RECALL_TOOL_NAME, { topic: '' }), call('call_b', 'lookupOrder', { orderId: 'A1' })),
    response('resp_2', T0 + 3, message('msg_1', 'Order A1 shipped.')),
  ]);
  const { fake, ace } = await setup(openai, { contextMode: 'manual' });

  const pending = await ace.respond('Where is A1?', { conversationId: 'conv_1', agentName: 'support', auth: BOB });
  expect(pending.id).toBe('resp_1');
  expect(requests).toHaveLength(1);

  const final = await ace.respond([{ type: 'function_call_output', call_id: 'call_b', output: '{"status":"shipped"}' }], {
    conversationId: 'conv_1',
    agentName: 'support',
    auth: BOB,
  });
  await ace.close();

  expect(final.output_text).toBe('Order A1 shipped.');
  expect(requests[1].input.map((i: any) => i.call_id)).toEqual(['call_a', 'call_b']);
  expect(fake.entryPosts()).toHaveLength(2);
  expect(fake.entries().map((e: any) => e.type)).toEqual(['user_message', 'tool_call', 'tool_call', 'tool_result', 'tool_result', 'agent_response']);
});

it('snapshots a stored conversation with Azure-specific items, stable across re-reads', async () => {
  const items = [
    { type: 'message', id: 'msg_u1', role: 'user', content: [{ type: 'input_text', text: 'Find the refund policy' }] },
    { type: 'message', id: 'msg_d1', role: 'developer', content: [{ type: 'input_text', text: '[Context from prior conversations]' }] },
    { type: 'azure_ai_search_call', id: 'as_1', call_id: 'call_s', arguments: '{"query":"refund policy"}', output: '30 days' },
    { type: 'message', id: 'msg_a1', role: 'assistant', content: [{ type: 'output_text', text: 'Refunds within 30 days.', annotations: [] }] },
    { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Thanks' }] },
  ];
  const { openai } = fakeOpenAI([], items);
  const { fake, ace } = await setup(openai);

  const records = await ace.snapshot('conv_9', 'carol');
  expect(records.map((r) => [r.event_type, r.event_id, r.interaction_id])).toEqual([
    ['user_message', 'msg_u1', 'msg_u1'],
    ['tool_call', 'call_s', 'msg_u1'],
    ['tool_result', 'call_s-result', 'msg_u1'],
    ['agent_response', 'msg_a1', 'msg_u1'],
    ['user_message', 'conv_9-4', 'conv_9-4'],
  ]);
  expect(records[1]!.variable).toEqual({ Name: 'azure_ai_search_call', InputValueText: '{"query":"refund policy"}' });
  expect(records[0]).toMatchObject({ participant_id: 'carol', timestamp: new Date('2026-01-01T12:00:00Z') });
  expect(await ace.snapshot('conv_9', 'carol')).toEqual(records);

  await ace.ingestConversation('conv_9', { auth: CAROL });
  await ace.close();
  expect(fake.entryPosts()).toHaveLength(1);
  expect(fake.entries()).toHaveLength(5);
});

it('defines strict function tools, with the pack tool on by default', async () => {
  const { ace } = await setup(fakeOpenAI([]).openai);
  expect(ace.toolDefinitions({ contextPackTool: false }).map((t) => t.name)).toEqual([RECALL_TOOL_NAME]);
  expect(ace.toolDefinitions().map((t) => [t.type, t.name, t.strict])).toEqual([
    ['function', RECALL_TOOL_NAME, true],
    ['function', 'get_context_pack', true],
  ]);
});

it('caps memory-tool rounds and answers the pending call on the next turn', async () => {
  const recall = { topic: '' };
  const { openai, requests } = fakeOpenAI([
    response('resp_1', T0, call('c1', RECALL_TOOL_NAME, recall)),
    response('resp_2', T0 + 1, call('c2', RECALL_TOOL_NAME, recall)),
    response('resp_3', T0 + 2, call('c3', RECALL_TOOL_NAME, recall)),
    response('resp_4', T0 + 3, message('msg_1', 'Done.')),
  ]);
  const { ace } = await setup(openai, { contextMode: 'manual' });
  const capped = await ace.respond('hi', { conversationId: 'conv_1', agentName: 'support', auth: DEFAULT, maxToolRounds: 2 });
  expect(capped.id).toBe('resp_3');
  expect(requests).toHaveLength(3);
  await ace.respond('still there?', { conversationId: 'conv_1', agentName: 'support', auth: DEFAULT });
  await ace.close();
  expect(requests[3].input.map((i: any) => i.call_id ?? i.content)).toEqual(['c3', 'still there?']);
});

it('answers parallel memory calls in order, and a mapping failure never fails the turn', async () => {
  const { openai, requests } = fakeOpenAI([
    response('resp_1', T0, call('c1', 'get_context_pack', { context_pack_id: 'PlanRules', params: '{}' }), call('c2', RECALL_TOOL_NAME, { topic: '' })),
    response('resp_2', T0 + 1, message('msg_1', 'Done.')),
  ]);
  const { fake, ace } = await setup(openai, { context: CONTEXT, pack: { rules: ['30 days'] }, contextMode: 'manual' });
  ace.recordsFromResponses = () => {
    throw new Error('unmappable');
  };
  const final = await ace.respond('hi', { conversationId: 'conv_1', agentName: 'support', auth: DEFAULT, contextPacks: { validPackIds: ['PlanRules'] } });
  await ace.close();

  expect(final.output_text).toBe('Done.');
  const outputs = requests[1].input;
  expect(outputs.map((o: any) => o.call_id)).toEqual(['c1', 'c2']);
  expect(JSON.parse(outputs[0].output).status).toBe('ok');
  expect(JSON.parse(outputs[1].output)).toEqual(CONTEXT);
  expect(fake.entryPosts()).toHaveLength(0);
});

it('resends the pack catalog after a request that failed', async () => {
  const { openai, requests } = fakeOpenAI([new Error('foundry down'), response('resp_1', T0, message('msg_1', 'Hi'))]);
  const { ace } = await setup(openai, { contextMode: 'manual' });
  const opts = { conversationId: 'conv_1', agentName: 'support', auth: ALICE };
  await expect(ace.respond('Hello', opts)).rejects.toThrow(/foundry down/);
  await ace.respond('Hello', opts);
  await ace.close();
  expect(requests.map((r) => r.input[0].role)).toEqual(['developer', 'developer']);
  expect(requests[1].input[0].content).toContain('[Available context packs]');
});
