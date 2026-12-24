// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

// Mirrors adapters/openai/tests/test_adapter.py.
import { Agent, RunContext, run, setTracingDisabled, tool, type AgentInputItem } from '@openai/agents';
import { ScriptedModel, assistantMessage, functionCall } from '@openai/agents/testing';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { CONTEXT_PACK_INSTRUCTION, CONTEXT_PACK_LIST_MARKER, type AdapterOptions } from '../src/index.ts';
import { OpenAIAdapter } from '../src/openai/index.ts';
import { deliveryRecorder, quietLogger, startFakeBeacon, testAuth, testUserAuth, type FakeBeaconOptions } from './fake-beacon.ts';

const CONTEXT = { userContext: [{ sourceType: 'ProfileFact', entry: 'Gold tier' }] };

// Offline tests: no trace export to OpenAI.
beforeAll(() => setTracingDisabled(true));

let stop: (() => Promise<void>) | undefined;
afterEach(() => stop?.());

async function setup(fakeOpts: FakeBeaconOptions = {}, opts: Partial<AdapterOptions> = {}) {
  const fake = await startFakeBeacon(fakeOpts);
  stop = fake.close;
  const sent = deliveryRecorder();
  const adapter = new OpenAIAdapter({ agentId: 'support-bot', fetch: fake.fetch, logger: quietLogger, callbacks: sent.callbacks, ...opts });
  return { fake, adapter, sent };
}

const contextReads = (fake: Awaited<ReturnType<typeof startFakeBeacon>>) => fake.seen.filter((s) => s.method === 'GET' && s.path === '/api/v1/agentic/context');

const lookupOrder = tool({
  name: 'lookup_order',
  description: 'Look up an order.',
  parameters: {
    type: 'object',
    properties: { order_id: { type: 'string' } },
    required: ['order_id'],
    additionalProperties: false,
  },
  execute: (input) => ({ order_id: (input as { order_id: string }).order_id, status: 'shipped' }),
});

describe('run', () => {
  it('ingests one tool-using turn in a single entries POST, owned by the auth', async () => {
    const { fake, adapter, sent } = await setup({}, { contextMode: 'manual' });
    const model = new ScriptedModel([
      [functionCall('lookup_order', { order_id: 'A1' }, { callId: 'call_1' })],
      [assistantMessage('Order A1 shipped.', { id: 'msg_1' })],
    ]);
    const agent = new Agent({ name: 'support', instructions: 'Be brief.', tools: [lookupOrder], model });

    const result = await adapter.run(agent, 'Where is order A1?', { sessionId: 'ses-1', auth: testAuth('alice') });
    await adapter.close();

    expect(result.finalOutput).toBe('Order A1 shipped.');
    expect(fake.entryPosts()).toHaveLength(1);
    const entries = fake.entries();
    expect(entries.map((e: any) => [e.type, e.participantId, e.role])).toEqual([
      ['user_message', 'alice', 'owner'],
      ['tool_call', 'support-bot', 'participant'],
      ['tool_result', 'support-bot', 'participant'],
      ['agent_response', 'support-bot', 'participant'],
    ]);
    expect(
      sent
        .entries()
        .map((e) => e.id)
        .slice(1),
    ).toEqual(['call_1', 'call_1-out', 'msg_1']);
    expect(entries[1].variable).toEqual({ Name: 'lookup_order', InputValueText: '{"order_id":"A1"}' });
    // The tool's real return value, as Python json.dumps text.
    expect(entries[2]).toMatchObject({ variable: { Name: 'lookup_order', OutputValueText: '{"order_id": "A1", "status": "shipped"}' } });
    expect(entries[3]).toMatchObject({ content: 'Order A1 shipped.' });
    expect(new Set(entries.map((e: any) => e.interactionId)).size).toBe(1);
    expect(fake.entryPosts()[0]!.headers.owner_id).toBe('alice');
    expect(fake.entryPosts()[0]!.headers.authorization).toBe('Bearer cdp-005SVC');
  });

  it("serves the first recall from the turn's seed read, then reads live", async () => {
    const { fake, adapter } = await setup({ context: CONTEXT });
    const model = new ScriptedModel([
      [functionCall('recall_customer_context', { topic: 'tier' }, { callId: 'c1' })],
      [assistantMessage("You're Gold tier.")],
      [functionCall('recall_customer_context', { topic: 'again' }, { callId: 'c2' })],
      [assistantMessage('Still Gold.')],
    ]);
    const agent = new Agent({ name: 'support', instructions: 'Be brief.', model });
    const auth = testAuth('alice');

    await adapter.run(agent, 'What tier am I?', { sessionId: 'ses-1', auth });
    expect(contextReads(fake)).toHaveLength(1); // the seed; the recall reused it
    await adapter.run(agent, 'Sure?', { sessionId: 'ses-1', auth });
    await adapter.close();

    expect(contextReads(fake)).toHaveLength(2);
    // Seeded context reaches the model through the tool, not the instructions.
    expect(model.calls[0]!.request.systemInstructions).not.toContain('Gold tier');
    const toolResult = fake.entries().find((e: any) => e.type === 'tool_result');
    expect(JSON.parse(toolResult.variable.OutputValueText)).toEqual(CONTEXT);
  });

  it('ingests a streamed run once it completes', async () => {
    const { fake, adapter, sent } = await setup({}, { contextMode: 'manual' });
    const model = new ScriptedModel([
      [functionCall('lookup_order', { order_id: 'B2' }, { callId: 'call_2' })],
      [assistantMessage('B2 shipped.', { id: 'msg_3' })],
    ]);
    const agent = new Agent({ name: 'support', tools: [lookupOrder], model });

    const streamed = await adapter.run(agent, 'And B2?', { sessionId: 'ses-3', auth: testAuth('carol'), stream: true });
    expect(fake.entryPosts()).toHaveLength(0);
    for await (const _event of streamed) {
      // drain
    }
    await streamed.completed;
    await adapter.close();

    expect(streamed.finalOutput).toBe('B2 shipped.');
    expect(sent.entries().map((e) => [e.type, e.id])).toEqual([
      ['user_message', expect.stringMatching(/^msg-ses-3-turn-[0-9a-f]{12}-0-u$/)],
      ['tool_call', 'call_2'],
      ['tool_result', 'call_2-out'],
      ['agent_response', 'msg_3'],
    ]);
  });

  it('records only the new user message when the input carries history', async () => {
    const { fake, adapter } = await setup({}, { contextMode: 'manual' });
    const model = new ScriptedModel([[assistantMessage('Hi again.', { id: 'msg_2' })]]);
    const agent = new Agent({ name: 'support', model });
    const history: AgentInputItem[] = [
      { role: 'user', content: 'Hello' },
      { type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'Hi!' }] },
      { role: 'user', content: 'Me again' },
    ];
    const result = await run(agent, history);
    await adapter.ingestResult(result, 'ses-2', { userInput: history, auth: testAuth('bob') });
    await adapter.close();
    expect(fake.entries().map((e: any) => [e.type, e.content])).toEqual([
      ['user_message', 'Me again'],
      ['agent_response', 'Hi again.'],
    ]);
  });
});

describe('push and snapshot', () => {
  it('maps Chat Completions messages and Responses items with the shared transformer', async () => {
    const { fake, adapter } = await setup({}, { contextMode: 'manual' });
    const auth = testAuth('alice');
    await adapter.push('ses-1', {
      auth,
      interactionId: 'turn-1',
      messages: [
        { role: 'system', content: 'ignored' },
        { role: 'user', content: 'Refund?' },
        { role: 'assistant', content: 'Yes.' },
      ],
    });
    await adapter.close();
    expect(fake.entries().map((e: any) => [e.type, e.participantId, e.interactionId])).toEqual([
      ['user_message', 'alice', 'turn-1'],
      ['agent_response', 'support-bot', 'turn-1'],
    ]);
  });

  it('snapshot needs no auth and sends nothing', async () => {
    const { fake, adapter } = await setup();
    const records = adapter.snapshot('ses-1', { messages: [{ role: 'user', content: 'hi' }], ownerId: 'alice' });
    expect(records.map((r) => [r.event_id, r.participant_id])).toEqual([['msg-ses-1-snap-0-u', 'alice']]);
    expect(fake.seen).toHaveLength(0);
  });

  it("a call without a session goes to the owner's last-written session", async () => {
    const { fake, adapter } = await setup({ context: CONTEXT }, { contextMode: 'manual' });
    const alice = testAuth('alice');
    await expect(adapter.push(undefined, { auth: alice, messages: [{ role: 'user', content: 'hi' }] })).rejects.toThrow(/no session yet/);
    await adapter.push('ses-a', { auth: alice, messages: [{ role: 'user', content: 'hi' }] });
    await adapter.getContext(undefined, { auth: alice });
    // Another owner never falls back to alice's session.
    expect(await adapter.getContext(undefined, { auth: testAuth('bob') })).toBeUndefined();
    await adapter.close();
    expect(contextReads(fake).map((r) => [r.query.conversation_id, r.query.owner_id])).toEqual([['ses-a', 'alice']]);
  });
});

describe('per-call auth', () => {
  it('requires auth on every Beacon call', async () => {
    const { adapter } = await setup();
    await expect(adapter.getContext('ses-1', {})).rejects.toThrow(/auth is required/);
    expect(() => adapter.makeContextRetrievalTool('ses-1')).toThrow(/auth is required/);
    expect(() => adapter.instructionsProvider('base', 'ses-1', undefined, { auth: 'token' as any })).toThrow(/auth takes a UserContextAuth/);
    // The bundled instruction needs no auth.
    expect(await adapter.getContextPackInstruction('ses-1')).toBe(CONTEXT_PACK_INSTRUCTION);
  });

  it('one session serves one owner until endSession frees it', async () => {
    const { adapter } = await setup({}, { contextMode: 'manual' });
    await adapter.push('ses-1', { auth: testAuth('alice'), messages: [{ role: 'user', content: 'hi' }] });
    // The same owner with a new auth (re-sign-in) is fine.
    await adapter.push('ses-1', { auth: testAuth('alice'), messages: [{ role: 'user', content: 'again' }] });
    await expect(adapter.push('ses-1', { auth: testAuth('bob'), messages: [{ role: 'user', content: 'x' }] })).rejects.toThrow(/belongs to another owner/);
    await adapter.endSession('ses-1');
    await adapter.push('ses-1', { auth: testAuth('bob'), messages: [{ role: 'user', content: 'mine now' }] });
    await adapter.close();
  });

  it('a UserContextAuth owns its calls as the signed-in user; another ownerId throws', async () => {
    const { fake, adapter } = await setup({}, { contextMode: 'manual' });
    const auth = testUserAuth('005ALICE');
    await expect(adapter.push('ses-1', { auth, ownerId: '005BOB', messages: [{ role: 'user', content: 'x' }] })).rejects.toThrow(
      /doesn't match the signed-in user/,
    );
    await adapter.push('ses-1', { auth, messages: [{ role: 'user', content: 'hi' }] });
    await adapter.close();
    expect(fake.entries()[0]).toMatchObject({ participantId: '005ALICE', role: 'owner' });
    expect(fake.seen.find((s) => s.method === 'POST' && s.path.endsWith('/conversations'))!.headers.owner_id).toBe('005ALICE');
  });

  it('release is final for the auth: tools answer not_ready, new tools throw', async () => {
    const { adapter } = await setup({ context: CONTEXT }, { contextMode: 'manual' });
    const auth = testAuth('alice');
    await adapter.push('ses-1', { auth, messages: [{ role: 'user', content: 'hi' }] });
    const recall = adapter.makeContextRetrievalTool('ses-1', undefined, { auth });
    expect(JSON.parse((await recall.invoke(new RunContext(), JSON.stringify({ topic: '' }))) as string)).toEqual(CONTEXT);

    await adapter.release(auth);
    expect(JSON.parse((await recall.invoke(new RunContext(), JSON.stringify({ topic: '' }))) as string)).toMatchObject({ status: 'not_ready' });
    expect(() => adapter.makeContextRetrievalTool('ses-1', undefined, { auth })).toThrow(/released/);
    await expect(adapter.getContext('ses-1', { auth })).rejects.toThrow(/released/);
    await adapter.close();
  });
});

describe('context packs', () => {
  const PACKS = [
    {
      contextPackId: 'PlanRules',
      description: 'Refund rules',
      version: 3,
      dataNeeds: [{ name: 'rules', description: 'Rules by plan', parameters: [{ name: 'plan', description: 'Plan id' }] }],
    },
  ];

  it('instructions carry the server prompt and the catalog block, fetched once per session', async () => {
    const { fake, adapter } = await setup({ packs: PACKS, systemPrompt: 'SERVER PACK PROMPT' });
    const auth = testAuth('alice');
    adapter.makeGetContextPackTool(['PlanRules'], 'ses-1', undefined, { auth });
    const provider = adapter.instructionsProvider('Be brief.', 'ses-1', undefined, { auth });
    const agent = new Agent({ name: 'support' });

    const first = await provider(new RunContext(), agent);
    await provider(new RunContext(), agent);
    await adapter.close();

    const [base, prompt, block] = first.split('\n\n');
    expect([base, prompt]).toEqual(['Be brief.', 'SERVER PACK PROMPT']);
    expect(block).toBe(
      `${CONTEXT_PACK_LIST_MARKER}\n{"PlanRules": {"description": "Refund rules", "dataNeeds": [{"name": "rules", "dataNeedDescription": "Rules by plan", "parameters": [{"name": "plan", "description": "Plan id"}]}], "version": 3}}`,
    );
    expect(fake.seen.filter((s) => s.path === '/api/v1/agentic/runtime-context-packs')).toHaveLength(1);
    expect(fake.seen.filter((s) => s.path.startsWith('/api/v1/agentic/prompts/system/'))).toHaveLength(1);
  });

  it('falls back to the bundled instruction and the pinned ids', async () => {
    const { adapter } = await setup();
    const auth = testAuth('alice');
    adapter.makeGetContextPackTool(['PlanRules'], 'ses-1', undefined, { auth });
    const text = await adapter.instructionsProvider(undefined, 'ses-1', undefined, { auth })(new RunContext(), new Agent({ name: 'a' }));
    await adapter.close();
    expect(text).toBe(`${CONTEXT_PACK_INSTRUCTION}\n\n${CONTEXT_PACK_LIST_MARKER}\n{"PlanRules": {"description": "", "dataNeeds": []}}`);
  });

  it('the strict pack tool pins the catalog version, and a stale one answers version_expired', async () => {
    const { fake, adapter } = await setup({
      packs: PACKS,
      pack: { userContext: [{ sourceType: 'contextPack', entry: 'id: PlanRules\nversion: 4' }] },
    });
    const auth = testAuth('alice');
    await adapter.push('ses-1', { auth, messages: [{ role: 'user', content: 'hi' }] });
    const packTool = adapter.makeGetContextPackTool(['PlanRules'], 'ses-1', undefined, { auth });
    expect(packTool.strict).toBe(true);
    await adapter.instructionsProvider('', 'ses-1', undefined, { auth })(new RunContext(), new Agent({ name: 'a' }));

    const call = (args: Record<string, unknown>) =>
      packTool.invoke(new RunContext(), JSON.stringify({ params: '', context_pack_version: null, ...args })).then((o) => JSON.parse(o as string));
    expect(await call({ context_pack_id: 'Nope' })).toMatchObject({ status: 'invalid_pack', valid_pack_ids: ['PlanRules'] });
    expect(await call({ context_pack_id: 'PlanRules', params: '{"plan": "gold"}' })).toMatchObject({
      status: 'version_expired',
      requested_version: 3,
      latest_version: 4,
      latest: 'id: PlanRules\nversion: 4',
    });
    await adapter.close();

    const posts = fake.seen.filter((s) => s.method === 'POST' && s.path === '/api/v1/agentic/context');
    expect(posts[0]!.body).toMatchObject({ context_pack: 'PlanRules', context_pack_version: 3, params: { plan: 'gold', owner_id: 'alice' } });
  });

  it('a second, different pinned set throws', async () => {
    const { adapter } = await setup();
    const auth = testAuth('alice');
    adapter.makeGetContextPackTool(['A'], 'ses-1', undefined, { auth });
    expect(() => adapter.makeGetContextPackTool(['B'], 'ses-1', undefined, { auth })).toThrow(/already built with pinned ids/);
    expect(adapter.defaultTools('ses-1', undefined, { auth }).map((t) => t.name)).toEqual(['recall_customer_context', 'get_context_pack']);
  });
});

describe('sessions', () => {
  it('reads are best-effort', async () => {
    const { adapter } = await setup({ script: (req) => (req.method === 'GET' ? 500 : 200) });
    const auth = testAuth('alice');
    expect(await adapter.listSessions({ auth })).toEqual([]);
    expect(await adapter.getSession('ses-1', { auth })).toBeUndefined();
    await adapter.close();
  }, 30_000);
});
