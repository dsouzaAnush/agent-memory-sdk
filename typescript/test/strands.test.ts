// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

import {
  Agent,
  Message,
  Model,
  TextBlock,
  tool,
  ToolResultBlock,
  ToolUseBlock,
  JsonBlock,
  type ModelStreamEvent,
  type StreamOptions,
} from '@strands-agents/sdk';
import { afterEach, expect, it } from 'vitest';
import { recordsFromMessages, StrandsAdapter } from '../src/strands/index.ts';
import { deliveryRecorder, quietLogger, startFakeBeacon, testAuth } from './fake-beacon.ts';

const ALICE = testAuth('alice');

const CONTEXT = { userContext: [{ sourceType: 'ProfileFact', entry: 'Gold tier' }] };
const METADATA: ModelStreamEvent = { type: 'modelMetadataEvent', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } };

const toolCall = (toolUseId: string, name: string, input: unknown, reasoning = ''): ModelStreamEvent[] => [
  { type: 'modelMessageStartEvent', role: 'assistant' },
  ...(reasoning
    ? ([
        { type: 'modelContentBlockDeltaEvent', delta: { type: 'reasoningContentDelta', text: reasoning } },
        { type: 'modelContentBlockStopEvent' },
      ] as ModelStreamEvent[])
    : []),
  { type: 'modelContentBlockStartEvent', start: { type: 'toolUseStart', name, toolUseId } },
  { type: 'modelContentBlockDeltaEvent', delta: { type: 'toolUseInputDelta', input: JSON.stringify(input) } },
  { type: 'modelContentBlockStopEvent' },
  { type: 'modelMessageStopEvent', stopReason: 'toolUse' },
  METADATA,
];

const reply = (text: string): ModelStreamEvent[] => [
  { type: 'modelMessageStartEvent', role: 'assistant' },
  { type: 'modelContentBlockDeltaEvent', delta: { type: 'textDelta', text } },
  { type: 'modelContentBlockStopEvent' },
  { type: 'modelMessageStopEvent', stopReason: 'endTurn' },
  METADATA,
];

/** Replays one scripted event list per model call; records each call's system prompt. */
class ScriptedModel extends Model {
  readonly systemPrompts: unknown[] = [];
  constructor(private readonly turns: ModelStreamEvent[][]) {
    super();
  }
  updateConfig(): void {}
  getConfig() {
    return {};
  }
  async *stream(_messages: Message[], options?: StreamOptions): AsyncIterable<ModelStreamEvent> {
    this.systemPrompts.push(options?.systemPrompt);
    yield* this.turns.shift()!;
  }
}

const lookupOrder = tool({
  name: 'lookup_order',
  description: 'Look up an order.',
  inputSchema: { type: 'object', properties: { order_id: { type: 'string' } }, required: ['order_id'] },
  callback: (input) => ({ order_id: (input as { order_id: string }).order_id, status: 'shipped' }),
});

let stop: (() => Promise<void>) | undefined;
afterEach(() => stop?.());

async function setup(opts: { context?: Record<string, unknown>; pack?: Record<string, unknown>; contextMode?: 'auto' | 'manual' } = {}) {
  const fake = await startFakeBeacon({ context: opts.context, pack: opts.pack });
  stop = fake.close;
  const sent = deliveryRecorder();
  const ace = new StrandsAdapter({
    agentId: 'support-bot',
    fetch: fake.fetch,
    logger: quietLogger,
    contextMode: opts.contextMode,
    callbacks: sent.callbacks,
  });
  return { fake, ace, sent };
}

it('ships one invocation (user, reasoning, tool call, tool result, answer) in a single entries POST', async () => {
  const { fake, ace, sent } = await setup({ contextMode: 'manual' });
  const model = new ScriptedModel([toolCall('t1', 'lookup_order', { order_id: 'A1' }, 'Need the order.'), reply('Order A1 shipped.')]);
  const agent = new Agent({ model, systemPrompt: 'Be brief.', tools: [lookupOrder], plugins: [ace.plugin('ses-1', { auth: ALICE })], printer: false });

  const result = await agent.invoke('Where is order A1?');
  await ace.close();

  expect(result.toString().trim()).toBe('Order A1 shipped.');
  expect(fake.entryPosts()).toHaveLength(1);
  expect(fake.entryPosts()[0]!.headers.owner_id).toBe('alice');
  const [user, call, , answer] = agent.messages.map((m) => m.trackingId);
  const entries = fake.entries();
  expect(sent.entries().map((e) => [e.type, e.id, e.participantId])).toEqual([
    ['user_message', user, 'alice'],
    ['agent_reasoning', `${call}-0`, 'support-bot'],
    ['tool_call', 't1', 'support-bot'],
    ['tool_result', 't1-out', 'support-bot'],
    ['agent_response', answer, 'support-bot'],
  ]);
  expect(entries[1].variable).toEqual({ OutputValueText: 'Need the order.' });
  expect(entries[2].variable).toEqual({ Name: 'lookup_order', InputValueText: '{"order_id":"A1"}' });
  expect(entries[3].variable).toEqual({ Name: 'lookup_order', OutputValueText: '{"order_id":"A1","status":"shipped"}' });
  expect(entries[4].content).toBe('Order A1 shipped.');
  expect(new Set(entries.map((e: any) => e.interactionId)).size).toBe(1);
  const stamps = entries.map((e: any) => e.timestamp);
  expect(stamps).toEqual([...new Set(stamps)].sort());
});

it('lets the model call the bound recall tool and seeds context once across invocations', async () => {
  const { fake, ace } = await setup({ context: CONTEXT });
  const model = new ScriptedModel([toolCall('c1', 'recall_customer_context', { topic: 'tier' }), reply("You're Gold tier."), reply('Anything else?')]);
  const agent = new Agent({ model, systemPrompt: 'Be brief.', plugins: [ace.plugin('ses-1', { auth: ALICE })], printer: false });

  await agent.invoke('What tier am I?');
  expect(agent.systemPrompt).toBe('Be brief.');
  await agent.invoke('Thanks');
  await ace.close();

  // One FAST read for the seed + one for the tool; the seed stays in every call's prompt, once.
  const reads = fake.seen.filter((s) => s.path === '/api/v1/agentic/context');
  expect(reads).toHaveLength(2);
  expect(reads.at(-1)!.query).toMatchObject({ conversation_id: 'ses-1', owner_id: 'alice' });
  expect(model.systemPrompts).toHaveLength(3);
  for (const prompt of model.systemPrompts) {
    expect(prompt).toMatch(/^Be brief\./);
    expect((prompt as string).split('Gold tier')).toHaveLength(2);
    // The pack catalog rides along every call, as on the official adapters.
    expect((prompt as string).endsWith('[Available context packs]\n{}')).toBe(true);
  }
  expect(agent.systemPrompt).toBe('Be brief.');
  expect(fake.entryPosts()).toHaveLength(2);
  const toolResult = fake.entries().find((e: any) => e.type === 'tool_result');
  expect(toolResult.variable.Name).toBe('recall_customer_context');
  expect(JSON.parse(toolResult.variable.OutputValueText)).toEqual(CONTEXT);
});

it('plugin() offers the context-pack tool unless turned off', async () => {
  const { ace } = await setup();
  const names = (plugin: any) => plugin.getTools().map((t: any) => t.toolSpec.name);
  expect(names(ace.plugin('ses-1', { auth: ALICE }))).toEqual(['recall_customer_context', 'get_context_pack']);
  expect(names(ace.plugin('ses-1', { auth: ALICE, contextPackTool: false }))).toEqual(['recall_customer_context']);
  await ace.close();
});

it('tools() adds the context-pack tool only when packs are given', async () => {
  const { ace } = await setup({ pack: { rules: ['30 days'] } });
  expect(ace.tools('ses-1', { auth: ALICE }).map((t) => t.name)).toEqual(['recall_customer_context']);
  const packTool = ace.tools('ses-1', { auth: ALICE }, { validPackIds: ['PlanRules'] })[1]!;
  expect(packTool.toolSpec.name).toBe('get_context_pack');
  const out = await (packTool as any).invoke({ context_pack_id: 'PlanRules', params: '{}' });
  expect(JSON.parse(out)).toEqual({ status: 'ok', context_pack_id: 'PlanRules', context: { rules: ['30 days'] } });
  await ace.close();
});

it('never lets ACE failures break the agent', async () => {
  const { fake, ace } = await setup();
  const boom = () => {
    throw new Error('beacon down');
  };
  (ace.runtime as any).seededContext = async () => boom();
  (ace.runtime as any).deliver = boom;
  const model = new ScriptedModel([reply('Hi!')]);
  const agent = new Agent({ model, systemPrompt: 'Be brief.', plugins: [ace.plugin('ses-1', { auth: ALICE })], printer: false });

  const result = await agent.invoke('Hello');
  await ace.close();

  expect(result.toString().trim()).toBe('Hi!');
  expect(model.systemPrompts).toEqual(['Be brief.']);
  expect(fake.entryPosts()).toHaveLength(0);
});

it('maps messages with the documented id scheme', () => {
  const at = new Date('2026-01-01T00:00:00Z');
  const records = recordsFromMessages({
    messages: [
      new Message({
        role: 'assistant',
        trackingId: 'm1',
        content: [new TextBlock('Checking.'), new ToolUseBlock({ toolUseId: 't9', name: 'lookup', input: { id: 1 } })],
      }),
      new Message({
        role: 'user',
        content: [new ToolResultBlock({ toolUseId: 't9', status: 'success', content: [new JsonBlock({ json: { ok: true } })] })],
      }),
    ],
    sessionId: 'ses-1',
    agentId: 'support-bot',
    ownerId: 'bob',
    interactionId: 'turn-1',
    timestamps: [at, at],
  });
  expect(records.map((r) => [r.event_id, r.event_type])).toEqual([
    ['m1-0', 'agent_response'],
    ['t9', 'tool_call'],
    ['t9-out', 'tool_result'],
  ]);
  expect(records[2]!.variable).toEqual({ Name: 'lookup', OutputValueText: '{"ok":true}' });
  expect(new Set(records.map((r) => r.participant_id))).toEqual(new Set(['support-bot']));
  expect(records.map((r) => (r.timestamp as Date).getTime())).toEqual([at.getTime(), at.getTime() + 1, at.getTime() + 2]);
});

it('pushes stored messages as one turn, and throws when it cannot send', async () => {
  const { fake, ace } = await setup({ contextMode: 'manual' });
  await ace.push(
    'ses-9',
    [new Message({ role: 'user', content: [new TextBlock('Hi')] }), new Message({ role: 'assistant', content: [new TextBlock('Hello.')] })],
    { auth: ALICE, interactionId: 'turn-9' },
  );
  await ace.close();

  expect(fake.entryPosts()).toHaveLength(1);
  expect(fake.entries().map((e: any) => [e.type, e.content, e.interactionId])).toEqual([
    ['user_message', 'Hi', 'turn-9'],
    ['agent_response', 'Hello.', 'turn-9'],
  ]);
  await expect(ace.push('ses-9', [new Message({ role: 'user', content: [new TextBlock('Hi')] })], {})).rejects.toThrow();
});
