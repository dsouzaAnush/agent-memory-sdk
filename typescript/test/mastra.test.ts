// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

import { Agent, type MastraDBMessage } from '@mastra/core/agent';
import { RequestContext } from '@mastra/core/request-context';
import { toStandardSchema } from '@mastra/core/schema';
import { createTool } from '@mastra/core/tools';
import { MockLanguageModelV3 } from 'ai/test';
import { afterEach, expect, it } from 'vitest';
import { MastraAdapter, recordsFromMessages, REQUEST_CONTEXT_KEY } from '../src/mastra/index.ts';
import { deliveryRecorder, quietLogger, startFakeBeacon, testAuth } from './fake-beacon.ts';

const ALICE = testAuth('alice');
const CONTEXT = { userContext: [{ sourceType: 'ProfileFact', entry: 'Gold tier' }] };

const usage = { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } };
const step = (content: unknown[], unified: 'tool-calls' | 'stop') => ({ content, finishReason: { unified, raw: unified }, usage, warnings: [] });
const toolCall = (toolCallId: string, toolName: string, input: unknown, reasoning?: string) =>
  step(
    [...(reasoning ? [{ type: 'reasoning', text: reasoning }] : []), { type: 'tool-call', toolCallId, toolName, input: JSON.stringify(input) }],
    'tool-calls',
  );
const reply = (text: string) => step([{ type: 'text', text }], 'stop');

/** Replays one scripted step per model call; records each call's system prompt and tool names. */
function scripted(...steps: ReturnType<typeof step>[]) {
  const calls: { system: string[]; tools: string[] }[] = [];
  const model = new MockLanguageModelV3({
    doGenerate: async (opts: any) => {
      calls.push({
        system: opts.prompt.filter((m: any) => m.role === 'system').map((m: any) => m.content),
        tools: (opts.tools ?? []).map((t: any) => t.name),
      });
      return steps.shift()! as any;
    },
  });
  return { model, calls };
}

const lookupOrder = createTool({
  id: 'lookup_order',
  description: 'Look up an order.',
  inputSchema: toStandardSchema<{ order_id: string }>({ type: 'object', properties: { order_id: { type: 'string' } }, required: ['order_id'] }),
  execute: async ({ order_id }) => ({ order_id, status: 'shipped' }),
});

let stop: (() => Promise<void>) | undefined;
afterEach(() => stop?.());

async function setup(opts: { context?: Record<string, unknown>; pack?: Record<string, unknown>; contextMode?: 'auto' | 'manual' } = {}) {
  const fake = await startFakeBeacon({ context: opts.context, pack: opts.pack });
  stop = fake.close;
  const sent = deliveryRecorder();
  const ace = new MastraAdapter({ agentId: 'support-bot', fetch: fake.fetch, logger: quietLogger, contextMode: opts.contextMode, callbacks: sent.callbacks });
  return { fake, ace, sent };
}

function agentWith(ace: MastraAdapter, model: MockLanguageModelV3, processor = ace.processor()) {
  return new Agent({
    id: 'support',
    name: 'Support',
    instructions: 'Be brief.',
    // Mastra runs AI SDK v3 models; its own type for them only lists the streaming shape.
    model: model as any,
    tools: { lookup_order: lookupOrder },
    inputProcessors: [processor],
    outputProcessors: [processor],
  });
}

it('ships one request (user, reasoning, tool call, tool result, answer) in a single entries POST', async () => {
  const { fake, ace, sent } = await setup({ contextMode: 'manual' });
  const { model } = scripted(toolCall('t1', 'lookup_order', { order_id: 'A1' }, 'Need the order.'), reply('Order A1 shipped.'));

  const result = await agentWith(ace, model).generate('Where is order A1?', { requestContext: ace.requestContext('ses-1', { auth: ALICE }) });
  await ace.close();

  expect(result.text).toBe('Order A1 shipped.');
  expect(fake.entryPosts()).toHaveLength(1);
  expect(fake.entryPosts()[0]!.headers.owner_id).toBe('alice');
  expect(sent.entries().map((e) => [e.type, e.participantId])).toEqual([
    ['user_message', 'alice'],
    ['agent_reasoning', 'support-bot'],
    ['tool_call', 'support-bot'],
    ['tool_result', 'support-bot'],
    ['agent_response', 'support-bot'],
  ]);
  const entries = fake.entries();
  expect(entries[0].content).toBe('Where is order A1?');
  expect(entries[1].variable).toEqual({ OutputValueText: 'Need the order.' });
  expect(entries[2].variable).toEqual({ Name: 'lookup_order', InputValueText: '{"order_id":"A1"}' });
  expect(entries[3].variable).toEqual({ Name: 'lookup_order', OutputValueText: '{"order_id":"A1","status":"shipped"}' });
  expect(entries[4].content).toBe('Order A1 shipped.');
  expect(
    sent
      .entries()
      .map((e) => e.id)
      .slice(2, 4),
  ).toEqual(['t1', 't1-out']);
  expect(new Set(entries.map((e: any) => e.interactionId)).size).toBe(1);
  const stamps = entries.map((e: any) => e.timestamp);
  expect(stamps).toEqual([...new Set(stamps)].sort());
});

it('adds the memory tools and the context to every step, reading the context once per conversation', async () => {
  const { fake, ace } = await setup({ context: CONTEXT });
  const { model, calls } = scripted(toolCall('c1', 'recall_customer_context', { topic: 'tier' }), reply("You're Gold tier."), reply('Anything else?'));
  const agent = agentWith(ace, model);

  await agent.generate('What tier am I?', { requestContext: ace.requestContext('ses-1', { auth: ALICE }) });
  await agent.generate('Thanks', { requestContext: ace.requestContext('ses-1', { auth: ALICE }) });
  await ace.close();

  expect(calls).toHaveLength(3);
  for (const call of calls) {
    expect(call.tools.sort()).toEqual(['get_context_pack', 'lookup_order', 'recall_customer_context']);
    expect(call.system[0]).toBe('Be brief.');
    const added = call.system.slice(1).join('\n');
    expect(added.split('Gold tier')).toHaveLength(2);
    // The pack catalog rides along every request, as on the official adapters.
    expect(added.endsWith('[Available context packs]\n{}')).toBe(true);
  }
  // One FAST read for the seed + one for the tool.
  expect(fake.seen.filter((s) => s.path === '/api/v1/agentic/context')).toHaveLength(2);
  expect(fake.entryPosts()).toHaveLength(2);
  const toolResult = fake.entries().find((e: any) => e.type === 'tool_result');
  expect(JSON.parse(toolResult.variable.OutputValueText)).toEqual(CONTEXT);
  expect(
    fake
      .entries()
      .slice(-2)
      .map((e: any) => [e.type, e.content]),
  ).toEqual([
    ['user_message', 'Thanks'],
    ['agent_response', 'Anything else?'],
  ]);
});

it('leaves a request without a binding untouched', async () => {
  const { fake, ace } = await setup({ context: CONTEXT });
  const { model, calls } = scripted(reply('Hi!'));

  const result = await agentWith(ace, model).generate('Hello');
  await ace.close();

  expect(result.text).toBe('Hi!');
  expect(calls[0]).toEqual({ system: ['Be brief.'], tools: ['lookup_order'] });
  expect(fake.seen).toHaveLength(0);
});

it('offers the context-pack tool unless turned off', async () => {
  const { ace } = await setup({ contextMode: 'manual' });
  const { model, calls } = scripted(reply('Hi!'));

  await agentWith(ace, model, ace.processor({ contextPackTool: false })).generate('Hello', { requestContext: ace.requestContext('ses-1', { auth: ALICE }) });
  await ace.close();

  expect(calls[0]!.tools.sort()).toEqual(['lookup_order', 'recall_customer_context']);
  expect(calls[0]!.system).toEqual(['Be brief.']);
});

it('runs the pack tool against the pinned packs', async () => {
  const { ace } = await setup({ pack: { rules: ['30 days'] } });
  const tools = ace.tools('ses-1', { auth: ALICE }, { validPackIds: ['PlanRules'] });
  expect(Object.keys(tools)).toEqual(['recall_customer_context', 'get_context_pack']);
  const out = await tools.get_context_pack!.execute!({ context_pack_id: 'PlanRules', params: '{}', context_pack_version: null }, {} as any);
  expect(out).toEqual({ status: 'ok', context_pack_id: 'PlanRules', context: { rules: ['30 days'] } });
  await ace.close();
});

it('never lets Agent Memory failures break the agent', async () => {
  const { fake, ace } = await setup();
  const boom = () => {
    throw new Error('beacon down');
  };
  (ace.runtime as any).seededContext = async () => boom();
  (ace.runtime as any).deliver = boom;
  const { model, calls } = scripted(reply('Hi!'));

  const result = await agentWith(ace, model).generate('Hello', { requestContext: ace.requestContext('ses-1', { auth: ALICE }) });
  await ace.close();

  expect(result.text).toBe('Hi!');
  expect(calls[0]!.system).toEqual(['Be brief.']);
  expect(fake.entryPosts()).toHaveLength(0);
});

it('keeps the auth out of a serialized request context', () => {
  const ace = new MastraAdapter({ agentId: 'support-bot', logger: quietLogger });
  const requestContext = ace.bind(new RequestContext(), 'ses-1', { auth: ALICE });
  expect(JSON.parse(JSON.stringify(requestContext.get(REQUEST_CONTEXT_KEY)))).toEqual({ sessionId: 'ses-1' });
  expect(JSON.stringify(requestContext.toJSON())).not.toContain('PRIVATE KEY');
});

it('maps stored messages with the documented id scheme, and push sends them as one turn', async () => {
  const at = new Date('2026-01-01T00:00:00Z');
  const messages: MastraDBMessage[] = [
    { id: 'm0', role: 'user', createdAt: at, content: { format: 2, parts: [], content: 'Where is A1?' } },
    {
      id: 'm1',
      role: 'assistant',
      createdAt: at,
      content: {
        format: 2,
        parts: [
          { type: 'step-start' },
          { type: 'text', text: 'Checking.' },
          { type: 'tool-invocation', toolInvocation: { state: 'result', toolCallId: 't9', toolName: 'lookup', args: { id: 1 }, result: { ok: true } } },
        ],
      },
    },
  ];
  const records = recordsFromMessages({ messages, sessionId: 'ses-1', agentId: 'support-bot', ownerId: 'bob', interactionId: 'turn-1' });
  expect(records.map((r) => [r.event_id, r.event_type, r.participant_id])).toEqual([
    ['m0', 'user_message', 'bob'],
    ['m1-0', 'agent_response', 'support-bot'],
    ['t9', 'tool_call', 'support-bot'],
    ['t9-out', 'tool_result', 'support-bot'],
  ]);
  expect(records.map((r) => (r.timestamp as Date).getTime())).toEqual([0, 1, 2, 3].map((n) => at.getTime() + n));

  const { fake, ace } = await setup({ contextMode: 'manual' });
  await ace.push('ses-1', messages, { auth: ALICE, interactionId: 'turn-1' });
  await ace.close();
  expect(fake.entryPosts()).toHaveLength(1);
  expect(fake.entries().map((e: any) => e.type)).toEqual(['user_message', 'agent_response', 'tool_call', 'tool_result']);
  await expect(ace.push('ses-1', messages, {})).rejects.toThrow();
});
