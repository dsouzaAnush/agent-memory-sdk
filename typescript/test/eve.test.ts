// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

// The eve memory provider, driven through eve's own contract: the handler
// contexts are typed by eve's exported types, and defineMemory accepts it.
import { defineMemory, type MemoryProvider, type MemoryTurnCompletedContext, type MemoryTurnStartedContext } from 'eve/memory';
import { byPrincipal } from 'eve/memory/scope';
import { afterEach, expect, it } from 'vitest';
import { EveAdapter, CONTEXT_PACKS_RECALL_ID, CONTEXT_RECALL_ID } from '../src/eve/index.ts';
import type { PerCallAuth } from '../src/index.ts';
import { quietLogger, startFakeBeacon, testAuth, type FakeBeaconOptions } from './fake-beacon.ts';

const CONTEXT = { userContext: [{ sourceType: 'ProfileFact', entry: 'Gold tier' }] };
const PACKS = [{ contextPackId: 'PlanRules', description: 'Plan rules', dataNeeds: [] }];

let stop: (() => Promise<void>) | undefined;
afterEach(() => stop?.());

async function setup(fakeOpts: FakeBeaconOptions = {}, auths: Record<string, PerCallAuth> = { 'user-1': testAuth('alice') }) {
  const fake = await startFakeBeacon({ context: CONTEXT, packs: PACKS, systemPrompt: 'CONTEXT PACKS — server instruction', ...fakeOpts });
  stop = fake.close;
  const adapter = new EveAdapter({ agentId: 'support-bot', fetch: fake.fetch, logger: quietLogger });
  const provider = adapter.memoryProvider({
    auth: ({ session }) => auths[(session.auth as { current: { principalId: string } | null }).current?.principalId ?? ''],
    validPackIds: ['PlanRules'],
  });
  return { fake, adapter, provider };
}

const session = (principalId: string | null, id = 'eve-ses-1') => ({
  id,
  auth: {
    current: principalId ? { attributes: {}, authenticator: 'test', principalId, principalType: 'user' } : null,
    initiator: null,
  },
  turn: { id: 'turn-1', sequence: 1 },
});
const base = (principalId: string | null) => ({
  session: session(principalId),
  abortSignal: new AbortController().signal,
  operationId: 'op-1',
  memory: { scope: { key: 'k', namespace: 'ns', value: 'user-1' }, slot: 'agent_memory' },
  getSandbox: async () => {
    throw new Error('no sandbox');
  },
});

const USER = { role: 'user', content: [{ type: 'text', text: 'Where is order A1?' }] };
const HISTORY = [
  { role: 'user', content: [{ type: 'text', text: 'Hi' }] },
  { role: 'assistant', content: [{ type: 'text', text: 'Hello!' }] },
  USER,
  {
    role: 'assistant',
    content: [
      { type: 'reasoning', text: 'Need the order.' },
      { type: 'tool-call', toolCallId: 'call_1', toolName: 'lookup_order', input: { orderId: 'A1' } },
    ],
  },
  { role: 'tool', content: [{ type: 'tool-result', toolCallId: 'call_1', toolName: 'lookup_order', output: { type: 'json', value: { status: 'shipped' } } }] },
  { role: 'assistant', content: [{ type: 'text', text: 'It shipped.' }] },
];

const started = (principalId: string | null) =>
  ({ ...base(principalId), messages: [USER], turn: { id: 'turn-2', input: [USER], sequence: 2 } }) as unknown as MemoryTurnStartedContext;
const completed = (principalId: string | null) =>
  ({ ...base(principalId), messages: HISTORY, turn: { id: 'turn-2', input: [USER], sequence: 2 } }) as unknown as MemoryTurnCompletedContext;

it('is a memory provider eve accepts', async () => {
  const { provider } = await setup();
  const slot = defineMemory({ description: 'Agent Memory', provider: provider as MemoryProvider, scope: byPrincipal });
  expect(slot.provider).toBe(provider);
});

it('recalls the context once and the pack catalog every turn, under stable ids', async () => {
  const { fake, provider } = await setup();
  const first = await provider.recall['turn.started'](started('user-1'));
  expect(first!.messages.map((m) => m.id)).toEqual([CONTEXT_RECALL_ID, CONTEXT_PACKS_RECALL_ID]);
  expect(first!.messages[0]!.content).toContain('Gold tier');
  expect(first!.messages[1]!.content).toMatch(/^CONTEXT PACKS — server instruction\n\n\[Available context packs\]\n\{"PlanRules"/);

  // Later turns: no second context read; the catalog message keeps its id.
  const second = await provider.recall['turn.started'](started('user-1'));
  expect(second!.messages.map((m) => m.id)).toEqual([CONTEXT_PACKS_RECALL_ID]);
  const reads = fake.seen.filter((s) => s.method === 'GET' && s.path === '/api/v1/agentic/context');
  expect(reads).toHaveLength(1);
  expect(reads[0]!.query).toMatchObject({ conversation_id: 'eve-ses-1', owner_id: 'alice', agent_id: 'support-bot' });
});

it('captures only the finished turn, in one POST under the eve turn id', async () => {
  const { fake, provider } = await setup();
  await provider.capture!['turn.completed']!(completed('user-1'));
  expect(fake.entryPosts()).toHaveLength(1);
  expect(fake.entryPosts()[0]!.headers.owner_id).toBe('alice');
  expect(fake.entries().map((e: any) => [e.type, e.participantId, e.interactionId])).toEqual([
    ['user_message', 'alice', 'turn-2'],
    ['agent_reasoning', 'support-bot', 'turn-2'],
    ['tool_call', 'support-bot', 'turn-2'],
    ['tool_result', 'support-bot', 'turn-2'],
    ['agent_response', 'support-bot', 'turn-2'],
  ]);
  expect(fake.entries()[2].variable).toMatchObject({ Name: 'lookup_order' });

  // eve may run a handler again with the same operation: nothing is sent twice.
  await provider.capture!['turn.completed']!(completed('user-1'));
  expect(fake.entryPosts()).toHaveLength(1);
});

it('gives the slot recall and pack tools bound to the caller', async () => {
  const { fake, provider } = await setup();
  await provider.recall['turn.started'](started('user-1')); // opens the conversation
  const tools = (await provider.tools!({ ...base('user-1'), channel: undefined } as never))!;
  expect(Object.keys(tools)).toEqual(['recall_customer_context', 'get_context_pack']);
  const recall = await (tools.recall_customer_context as any).execute({ topic: 'tier' }, {});
  expect(recall).toEqual(CONTEXT);
  const pack = await (tools.get_context_pack as any).execute({ context_pack_id: 'Nope', params: '{}' }, {});
  expect(pack).toMatchObject({ status: 'invalid_pack', valid_pack_ids: ['PlanRules'] });
  expect(fake.seen.filter((s) => s.method === 'GET' && s.path === '/api/v1/agentic/context').at(-1)!.query).toMatchObject({ owner_id: 'alice' });
});

it('does nothing for a session without an Agent Memory auth', async () => {
  const { fake, provider } = await setup();
  expect(await provider.recall['turn.started'](started(null))).toBeNull();
  await provider.capture!['turn.completed']!(completed('someone-else'));
  expect(await provider.tools!({ ...base(null), channel: undefined } as never)).toBeNull();
  expect(fake.seen.filter((s) => s.path.startsWith('/api/v1/agentic'))).toHaveLength(0);
});

it('keeps one owner per conversation across eve callers', async () => {
  const { provider } = await setup({}, { 'user-1': testAuth('alice'), 'user-2': testAuth('bob') });
  await provider.recall['turn.started'](started('user-1'));
  await expect(provider.recall['turn.started'](started('user-2'))).rejects.toThrow(/belongs to another owner/);
});
