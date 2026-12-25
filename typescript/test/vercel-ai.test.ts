// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

import { generateText, jsonSchema, stepCountIs, tool } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import { afterEach, expect, it } from 'vitest';
import { VercelAiAdapter } from '../src/vercel-ai/index.ts';
import { RECALL_TOOL_NAME } from '../src/index.ts';
import { deliveryRecorder, quietLogger, startFakeBeacon, testAuth, isContextRead } from './fake-beacon.ts';

const usage = {
  inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 5, text: 5, reasoning: 0 },
};
const step = (content: any[], unified: 'tool-calls' | 'stop', at: string) => ({
  content,
  finishReason: { unified, raw: undefined },
  usage,
  warnings: [],
  response: { id: at, timestamp: new Date(at), modelId: 'mock' },
});

let stop: (() => Promise<void>) | undefined;
afterEach(() => stop?.());

async function setup(context: Record<string, unknown> = {}) {
  const fake = await startFakeBeacon({ context });
  stop = fake.close;
  const sent = deliveryRecorder();
  const ace = new VercelAiAdapter({ agentId: 'support-bot', fetch: fake.fetch, logger: quietLogger, callbacks: sent.callbacks });
  return { fake, ace, sent };
}

it('ships one turn (user, reasoning, tool call, tool result, answer) in a single entries POST', async () => {
  const { fake, ace, sent } = await setup();
  const model = new MockLanguageModelV4({
    doGenerate: [
      step(
        [
          { type: 'reasoning', text: 'Need the order status.' },
          { type: 'tool-call', toolCallId: 'call_1', toolName: 'lookupOrder', input: '{"orderId":"A1"}' },
        ],
        'tool-calls',
        '2026-01-01T12:00:01Z',
      ),
      step([{ type: 'text', text: 'Order A1 ships tomorrow.' }], 'stop', '2026-01-01T12:00:02Z'),
    ],
  });

  const prompt = 'Where is order A1?';
  const result = await generateText({
    model,
    prompt,
    stopWhen: stepCountIs(3),
    tools: {
      lookupOrder: tool({
        inputSchema: jsonSchema<{ orderId: string }>({ type: 'object', properties: { orderId: { type: 'string' } }, required: ['orderId'] }),
        execute: async ({ orderId }) => ({ orderId, status: 'shipped' }),
      }),
    },
    onFinish: ace.onFinish({ sessionId: 'ses-9', auth: testAuth('u@x.com'), userMessage: prompt, turnId: 'turn-1' }),
  });
  expect(result.text).toBe('Order A1 ships tomorrow.');
  await ace.close();

  expect(fake.entryPosts()).toHaveLength(1);
  const entries = fake.entries();
  expect(sent.entries().map((e) => [e.type, e.id])).toEqual([
    ['user_message', 'turn-1-user'],
    ['agent_reasoning', 'turn-1-s0-reasoning'],
    ['tool_call', 'call_1'],
    ['tool_result', 'call_1-result'],
    ['agent_response', 'turn-1-s1-response'],
  ]);
  expect(entries[0]).toMatchObject({ participantId: 'u@x.com', content: prompt, interactionId: 'turn-1' });
  expect(entries[2].variable).toEqual({ Name: 'lookupOrder', InputValueText: '{"orderId":"A1"}' });
  expect(entries[3].variable).toEqual({ Name: 'lookupOrder', OutputValueText: '{"orderId":"A1","status":"shipped"}' });
  expect(entries[4]).toMatchObject({ participantId: 'support-bot', content: 'Order A1 ships tomorrow.', timestamp: '2026-01-01T12:00:02.000Z' });
  expect(fake.entryPosts()[0]!.headers.owner_id).toBe('u@x.com');
});

it('lets the model call the bound recall tool and returns the one seed read every turn', async () => {
  const context = { userContext: [{ sourceType: 'ProfileFact', entry: 'Gold tier' }] };
  const { fake, ace } = await setup(context);
  const alice = testAuth('alice');
  const seeded = await ace.seedContext('ses-1', { auth: alice });
  expect(seeded).toContain('Gold tier');
  // The pack catalog follows the context, as on the official adapters.
  expect(seeded.endsWith('[Available context packs]\n{}')).toBe(true);
  expect(await ace.seedContext('ses-1', { auth: alice, contextPackTool: false })).not.toContain('[Available context packs]');
  expect(await ace.seedContext('ses-1', { auth: alice })).toBe(seeded);
  expect(fake.seen.filter((s) => s.path === '/api/v1/agentic/context')).toHaveLength(1);

  const model = new MockLanguageModelV4({
    doGenerate: [
      step([{ type: 'tool-call', toolCallId: 'c1', toolName: RECALL_TOOL_NAME, input: '{"topic":"tier"}' }], 'tool-calls', '2026-01-01T00:00:01Z'),
      step([{ type: 'text', text: 'You are Gold tier.' }], 'stop', '2026-01-01T00:00:02Z'),
    ],
  });
  const result = await generateText({ model, prompt: 'What tier am I?', stopWhen: stepCountIs(3), tools: ace.tools('ses-1', { auth: alice }) });
  expect(result.steps[0]!.toolResults[0]!.output).toEqual(context);
  const reads = fake.seen.filter(isContextRead);
  expect(reads.at(-1)!.body).toMatchObject({ conversation_id: 'ses-1', owner_id: 'alice' });
});

it('reads the context, the pack catalog and the pack instruction at the same time', async () => {
  const fake = await startFakeBeacon({});
  stop = fake.close;
  let inFlight = 0;
  let most = 0;
  const slowFetch = (async (...args: Parameters<typeof fetch>) => {
    most = Math.max(most, ++inFlight);
    try {
      await new Promise((r) => setTimeout(r, 20));
      return await fake.fetch(...args);
    } finally {
      inFlight--;
    }
  }) as typeof fetch;
  const ace = new VercelAiAdapter({ agentId: 'support-bot', fetch: slowFetch, logger: quietLogger });
  await ace.seedContext('ses-1', { auth: testAuth('alice') });
  expect(fake.seen.map((s) => `${s.method} ${s.path}`).sort()).toEqual([
    'GET /api/v1/agentic/prompts/system/context_pack_instruction',
    'GET /api/v1/agentic/runtime-context-packs',
    'POST /api/v1/agentic/context',
  ]);
  expect(most).toBe(3);
  await ace.close();
});

it('offers the context-pack tool by default, and needs auth per turn', async () => {
  const { ace } = await setup();
  expect(Object.keys(ace.tools('ses-1', { auth: testAuth() }))).toEqual([RECALL_TOOL_NAME, 'get_context_pack']);
  expect(Object.keys(ace.tools('ses-1', { auth: testAuth(), contextPackTool: false }))).toEqual([RECALL_TOOL_NAME]);
  const tools = ace.tools('ses-1', { validPackIds: ['PlanRules'] });
  expect(Object.keys(tools)).toEqual([RECALL_TOOL_NAME, 'get_context_pack']);
  // No auth: never a throw into the model loop, a status.
  const out = await (tools.get_context_pack as any).execute({ context_pack_id: 'PlanRules', params: '{}' }, { toolCallId: 'x', messages: [] });
  expect(out).toMatchObject({ status: 'not_ready', detail: 'no open connection for this turn' });
  await expect(ace.seedContext('ses-1')).rejects.toThrow(/auth is required/);
});

it('lists the tool’s fallback pack ids in the prompt catalog until the server’s loads', async () => {
  const fake = await startFakeBeacon({ script: (req) => (req.path.endsWith('/runtime-context-packs') ? 403 : 200) });
  stop = fake.close;
  const ace = new VercelAiAdapter({ agentId: 'support-bot', fetch: fake.fetch, logger: quietLogger });
  const auth = testAuth('alice');
  ace.tools('ses-1', { auth, validPackIds: ['PlanRules'] });
  expect(await ace.seedContext('ses-1', { auth })).toMatch(/\[Available context packs\]\n\{"PlanRules"/);
  await ace.close();
});
