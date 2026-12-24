// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

// Real @langchain/core and @langchain/langgraph against the fake Beacon; only the model is scripted.
import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { AIMessage, HumanMessage, SystemMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import type { ChatResult } from '@langchain/core/outputs';
import { tool, type StructuredToolInterface } from '@langchain/core/tools';
import { MemorySaver, MessagesAnnotation, START, StateGraph } from '@langchain/langgraph';
import { ToolNode, toolsCondition } from '@langchain/langgraph/prebuilt';
import { afterEach, expect, it } from 'vitest';
import { LangGraphAdapter } from '../src/langgraph/index.ts';
import type { AceRecord, AdapterOptions } from '../src/index.ts';
import { deliveryRecorder, quietLogger, startFakeBeacon, testAuth, type FakeBeaconOptions } from './fake-beacon.ts';

const CONTEXT = { userContext: [{ sourceType: 'ProfileFact', entry: 'Gold tier' }] };

/** Replies with the queued messages in order, through the real BaseChatModel callback path. */
class ScriptedChatModel extends BaseChatModel {
  constructor(private readonly replies: AIMessage[]) {
    super({});
  }
  _llmType() {
    return 'scripted';
  }
  async _generate(): Promise<ChatResult> {
    const message = this.replies.shift();
    if (!message) throw new Error('script exhausted');
    return { generations: [{ message, text: message.text }] };
  }
}

const lookupOrder = tool(async ({ orderId }: { orderId: string }) => ({ orderId, status: 'shipped' }), {
  name: 'lookup_order',
  description: 'Look up an order.',
  schema: { type: 'object', properties: { orderId: { type: 'string' } }, required: ['orderId'] },
});

/** agent ⇄ tools, the shape `createReactAgent` builds, with a checkpointer so threads persist. */
function buildGraph(model: BaseChatModel, tools: StructuredToolInterface[], system?: () => Promise<string>) {
  return new StateGraph(MessagesAnnotation)
    .addNode('agent', async (state) => {
      const prompt = system ? [new SystemMessage(await system())] : [];
      return { messages: [await model.invoke([...prompt, ...state.messages])] };
    })
    .addNode('tools', new ToolNode(tools))
    .addEdge(START, 'agent')
    .addConditionalEdges('agent', toolsCondition)
    .addEdge('tools', 'agent')
    .compile({ checkpointer: new MemorySaver() });
}

let stop: (() => Promise<void>) | undefined;
afterEach(() => stop?.());

async function setup(fakeOpts: FakeBeaconOptions | FakeBeaconOptions['script'] = {}, opts: Partial<AdapterOptions> = {}) {
  const fake = await startFakeBeacon(fakeOpts);
  stop = fake.close;
  const sent = deliveryRecorder();
  const callbacks = {
    ...opts.callbacks,
    onSuccess: (records: AceRecord[], status: number) => {
      sent.callbacks.onSuccess(records);
      opts.callbacks?.onSuccess?.(records, status);
    },
  };
  const ace = new LangGraphAdapter({ agentId: 'support-bot', fetch: fake.fetch, logger: quietLogger, contextMode: 'manual', ...opts, callbacks });
  return { fake, ace, sent };
}

it('ingests one LangGraph turn (user, reasoning, tool call, tool result, answer) in a single POST to the thread', async () => {
  const { fake, ace, sent } = await setup();
  const model = new ScriptedChatModel([
    new AIMessage({
      content: [
        { type: 'reasoning', reasoning: 'Need the order status.' },
        { type: 'text', text: 'Let me check.' },
      ],
      tool_calls: [{ id: 'call_1', name: 'lookup_order', args: { orderId: 'A1' }, type: 'tool_call' }],
    }),
    new AIMessage({ content: 'Order A1 ships tomorrow.', id: 'ai-2' }),
  ]);
  const graph = buildGraph(model, [lookupOrder]);

  const out = await graph.invoke(
    { messages: [{ role: 'user', content: 'Where is order A1?' }] },
    { callbacks: [ace.handler({ auth: testAuth('alice') })], configurable: { thread_id: 'th-1' } },
  );
  await ace.close();

  expect(out.messages.at(-1)!.text).toBe('Order A1 ships tomorrow.');
  expect(fake.entryPosts()).toHaveLength(1);
  const post = fake.entryPosts()[0]!;
  expect(post.path).toBe('/api/v1/agentic/conversations/th-1/entries');
  expect(post.headers.owner_id).toBe('alice');

  // Event ids are the ones LangGraph stored (Beacon assigns the wire entry ids).
  const [human, first] = out.messages;
  const entries = fake.entries();
  expect(sent.entries().map((e) => [e.type, e.id, e.participantId])).toEqual([
    ['user_message', human!.id, 'alice'],
    ['agent_reasoning', `${first!.id}-reasoning`, 'support-bot'],
    ['agent_reasoning', first!.id, 'support-bot'],
    ['tool_call', 'call_1', 'support-bot'],
    ['tool_result', 'call_1-result', 'support-bot'],
    ['agent_response', 'ai-2', 'support-bot'],
  ]);
  expect(entries[0].content).toBe('Where is order A1?');
  expect(entries[1].variable).toEqual({ OutputValueText: 'Need the order status.' });
  expect(entries[2].variable).toEqual({ OutputValueText: 'Let me check.' });
  expect(entries[3].variable).toEqual({ Name: 'lookup_order', InputValueText: '{"orderId": "A1"}' });
  expect(entries[4].variable).toEqual({ Name: 'lookup_order', OutputValueText: '{"orderId":"A1","status":"shipped"}' });
  expect(entries[5].content).toBe('Order A1 ships tomorrow.');
  expect(new Set(entries.map((e: any) => e.interactionId)).size).toBe(1);
  const times = entries.map((e: any) => Date.parse(e.timestamp));
  expect(times.slice(1).map((t: number, i: number) => t - times[i]!)).toEqual([1, 1, 1, 1, 1]);
});

it('records only the new turn on a resumed thread, and one POST per turn', async () => {
  const { fake, ace, sent } = await setup();
  const model = new ScriptedChatModel([new AIMessage({ content: 'Hi Alice.', id: 'a1' }), new AIMessage({ content: 'Bye.', id: 'a2' })]);
  const graph = buildGraph(model, [lookupOrder]);
  const handler = ace.handler({ auth: testAuth('alice') });
  const config = { callbacks: [handler], configurable: { thread_id: 'th-2' } };

  await graph.invoke({ messages: [new HumanMessage({ content: 'Hello', id: 'h1' })] }, config);
  await graph.invoke({ messages: [new HumanMessage({ content: 'Goodbye', id: 'h2' })] }, config);
  await ace.close();

  const posts = fake.entryPosts();
  expect(posts).toHaveLength(2);
  expect(sent.posts().map((p) => p.map((e) => e.id))).toEqual([
    ['h1', 'a1'],
    ['h2', 'a2'],
  ]);
  expect(posts[0]!.body.entries[0].interactionId).not.toBe(posts[1]!.body.entries[0].interactionId);
  // The conversation is created once.
  expect(fake.seen.filter((s) => s.method === 'POST' && s.path === '/api/v1/agentic/conversations')).toHaveLength(1);
});

it('does not break the run when Beacon rejects the entries', async () => {
  const errors: unknown[] = [];
  const { fake, ace } = await setup((req) => (req.path.endsWith('/entries') ? 400 : 200), {
    callbacks: { onError: (_records, error) => errors.push(error) },
  });
  const graph = buildGraph(new ScriptedChatModel([new AIMessage('Still here.')]), [lookupOrder]);

  const out = await graph.invoke(
    { messages: [{ role: 'user', content: 'Hi' }] },
    { callbacks: [ace.handler({ auth: testAuth('alice') })], configurable: { thread_id: 'th-3' } },
  );
  await ace.close();

  expect(out.messages.at(-1)!.text).toBe('Still here.');
  expect(fake.entryPosts()).toHaveLength(1);
  expect(errors).toHaveLength(1);
});

it('records a failing tool as an error result and still ingests the turn', async () => {
  const { fake, ace, sent } = await setup();
  const broken = tool(
    async () => {
      throw new Error('warehouse offline');
    },
    { name: 'lookup_order', description: 'Look up an order.', schema: { type: 'object', properties: { orderId: { type: 'string' } } } },
  );
  const model = new ScriptedChatModel([
    new AIMessage({ content: '', tool_calls: [{ id: 'call_9', name: 'lookup_order', args: { orderId: 'B2' }, type: 'tool_call' }] }),
    new AIMessage({ content: 'The warehouse is offline.', id: 'ai-9' }),
  ]);
  const graph = buildGraph(model, [broken]);

  await graph.invoke(
    { messages: [{ role: 'user', content: 'Where is B2?' }] },
    { callbacks: [ace.handler({ auth: testAuth('alice') })], configurable: { thread_id: 'th-4' } },
  );
  await ace.close();

  const entries = fake.entries();
  expect(sent.entries().map((e) => [e.type, e.id])).toEqual([
    ['user_message', expect.any(String)],
    ['tool_call', 'call_9'],
    ['tool_result', 'call_9-result'],
    ['agent_response', 'ai-9'],
  ]);
  expect(entries[2].variable).toEqual({ Name: 'lookup_order', OutputValueText: 'Error: warehouse offline' });
});

it('records a plain LangChain model call, reading the conversation from metadata', async () => {
  const { fake, ace, sent } = await setup();
  const model = new ScriptedChatModel([new AIMessage({ content: 'Paris.', id: 'ai-p' })]);

  await model.invoke([new SystemMessage('Be brief.'), new HumanMessage({ content: 'Capital of France?', id: 'h-p' })], {
    callbacks: [ace.handler({ auth: testAuth('bob') })],
    metadata: { thread_id: 'th-5' },
  });
  await ace.close();

  expect(fake.entryPosts()).toHaveLength(1);
  expect(fake.entryPosts()[0]!.path).toBe('/api/v1/agentic/conversations/th-5/entries');
  expect(sent.entries().map((e) => [e.type, e.id, e.participantId])).toEqual([
    ['user_message', 'h-p', 'bob'],
    ['agent_response', 'ai-p', 'support-bot'],
  ]);
});

it('leaves out internal model calls tagged nostream, as LangGraph streaming does', async () => {
  const { ace, sent } = await setup();
  const router = new ScriptedChatModel([new AIMessage('billing')]);
  const model = new ScriptedChatModel([new AIMessage({ content: 'Your invoice is attached.', id: 'ai-b' })]);
  const graph = new StateGraph(MessagesAnnotation)
    .addNode('route', async (state) => {
      await router.invoke(state.messages, { tags: ['nostream'] });
      return {};
    })
    .addNode('agent', async (state) => ({ messages: [await model.invoke(state.messages)] }))
    .addEdge(START, 'route')
    .addEdge('route', 'agent')
    .compile();

  await graph.invoke(
    { messages: [new HumanMessage({ content: 'Send my invoice', id: 'h-b' })] },
    { callbacks: [ace.handler({ auth: testAuth('alice') })], configurable: { thread_id: 'th-8' } },
  );
  await ace.close();

  expect(sent.entries().map((e) => e.id)).toEqual(['h-b', 'ai-b']);
});

it('skips the turn without a conversation id instead of failing the run', async () => {
  const { fake, ace } = await setup();
  const model = new ScriptedChatModel([new AIMessage('Hi.')]);
  await expect(model.invoke('Hello', { callbacks: [ace.handler({ auth: testAuth('alice') })] })).resolves.toBeInstanceOf(AIMessage);
  await ace.close();
  expect(fake.entryPosts()).toHaveLength(0);
});

it('runs the recall tool for the thread it is called on, with seeded instructions read once', async () => {
  const { fake, ace } = await setup({ context: CONTEXT }, { contextMode: 'auto' });
  const prompts: string[] = [];
  const model = new ScriptedChatModel([
    new AIMessage({ content: '', tool_calls: [{ id: 'c1', name: 'recall_customer_context', args: { topic: 'tier' }, type: 'tool_call' }] }),
    new AIMessage({ content: "You're Gold tier.", id: 'ai-r' }),
  ]);
  const carol = testAuth('carol');
  const graph = buildGraph(model, ace.defaultTools(), async () => {
    const text = await ace.instructions('Be brief.', 'th-6', undefined, { auth: carol });
    prompts.push(text);
    return text;
  });

  const out = await graph.invoke(
    { messages: [{ role: 'user', content: 'What tier am I?' }] },
    { callbacks: [ace.handler({ auth: carol })], configurable: { thread_id: 'th-6' } },
  );
  await ace.close();

  expect(prompts).toHaveLength(2);
  expect(prompts[0]).toContain('Be brief.\n\n[Context from prior conversations]');
  expect(prompts[1]).toBe(prompts[0]);
  const toolMessage = out.messages.find((m: BaseMessage) => m.type === 'tool')!;
  expect(JSON.parse(toolMessage.text)).toEqual(CONTEXT);
  const reads = fake.seen.filter((s) => s.path === '/api/v1/agentic/context');
  expect(reads).toHaveLength(2); // one seed + one recall
  expect(reads.at(-1)!.query).toMatchObject({ conversation_id: 'th-6', owner_id: 'carol' });
  expect(fake.entries().map((e: any) => e.type)).toEqual(['user_message', 'tool_call', 'tool_result', 'agent_response']);
});

it('always offers the context-pack tool, as the official adapters do', async () => {
  const { ace } = await setup();
  expect(ace.defaultTools().map((t) => t.name)).toEqual(['recall_customer_context', 'get_context_pack']);
  const [, pack] = ace.defaultTools(['orders']);
  expect(pack!.name).toBe('get_context_pack');
  // Outside a turn there is no auth: never a throw, a status.
  const result = JSON.parse(await pack!.invoke({ context_pack_id: 'nope', params: '{}', context_pack_version: null }));
  expect(result).toMatchObject({ status: 'not_ready', detail: 'no open connection for this turn' });
});

it('maps a LangChain message history with stable ids, one turn per user message', async () => {
  const { fake, ace, sent } = await setup();
  const messages = [
    new SystemMessage('Be brief.'),
    new HumanMessage({ content: 'Where is A1?', id: 'h1' }),
    new AIMessage({ content: '', tool_calls: [{ id: 'call_1', name: 'lookup_order', args: { orderId: 'A1' }, type: 'tool_call' }] }),
    new ToolMessage({ content: [{ type: 'text', text: 'shipped' }], tool_call_id: 'call_1' }),
    new AIMessage('It shipped.'),
    new HumanMessage('Thanks'),
  ];
  const at = new Date('2026-01-01T12:00:00Z');

  const records = await ace.ingestMessages(messages, { sessionId: 'th-7', auth: testAuth('dana'), timestamp: at });
  expect(ace.recordsFromMessages(messages, { sessionId: 'th-7', ownerId: 'dana', timestamp: at })).toEqual(records);
  await ace.close();

  expect(fake.entryPosts()).toHaveLength(1);
  expect(sent.entries().map((e) => [e.type, e.id, e.interactionId, e.timestamp])).toEqual([
    ['user_message', 'h1', 'h1', '2026-01-01T12:00:00.000Z'],
    ['tool_call', 'call_1', 'h1', '2026-01-01T12:00:00.001Z'],
    ['tool_result', 'call_1-result', 'h1', '2026-01-01T12:00:00.002Z'],
    ['agent_response', 'th-7-4', 'h1', '2026-01-01T12:00:00.003Z'],
    ['user_message', 'th-7-5', 'th-7-5', '2026-01-01T12:00:00.004Z'],
  ]);
  expect(fake.entries()[2].variable).toEqual({ Name: 'lookup_order', OutputValueText: 'shipped' });
});
