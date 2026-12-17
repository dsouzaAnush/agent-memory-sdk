// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

// Mirrors adapters/otel/tests/test_otel_processor.py on a real OTel JS tracer
// provider, plus a real Vercel AI SDK trace (`@ai-sdk/otel`).
import { LegacyOpenTelemetry, OpenTelemetry } from '@ai-sdk/otel';
import { context, trace, type Attributes, type Span } from '@opentelemetry/api';
import { BasicTracerProvider, InMemorySpanExporter, SimpleSpanProcessor, type ReadableSpan, type SpanProcessor } from '@opentelemetry/sdk-trace-base';
import { generateText, jsonSchema, stepCountIs, tool, type ModelMessage } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import { afterEach, expect, it } from 'vitest';
import { OtelAdapter, type OtelAdapterOptions } from '../src/otel/index.ts';
import { recordsFromSpans, type OtelSpan } from '../src/mappers/otel.ts';
import type { PerCallAuth } from '../src/index.ts';
import { deliveryRecorder, quietLogger, startFakeBeacon, testAuth } from './fake-beacon.ts';

const J = JSON.stringify;
const USER = { role: 'user', parts: [{ type: 'text', content: 'Where is order A1?' }] };
const CALL = { role: 'assistant', parts: [{ type: 'tool_call', id: 'call_1', name: 'lookup_order', arguments: { order_id: 'A1' } }] };
const RESULT = { role: 'tool', parts: [{ type: 'tool_call_response', id: 'call_1', response: { status: 'shipped' } }] };
const ANSWER = { role: 'assistant', parts: [{ type: 'text', content: 'Order A1 shipped.' }] };

let cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const fn of cleanup.reverse()) await fn();
  cleanup = [];
});

async function setup(opts: Partial<OtelAdapterOptions> = {}, script?: () => number) {
  const fake = await startFakeBeacon(script ?? {});
  cleanup.push(fake.close);
  const sent = deliveryRecorder();
  // One auth per (user, agent), as an app would keep them; unnamed users are 'fallback'.
  const auths = new Map<string, PerCallAuth>();
  const auth: OtelAdapterOptions['auth'] = ({ ownerId = 'fallback', agentId }) => {
    const key = `${ownerId}/${agentId}`;
    if (!auths.has(key)) auths.set(key, testAuth(ownerId, agentId));
    return auths.get(key);
  };
  const adapter = new OtelAdapter({ agentId: 'support-bot', auth, fetch: fake.fetch, logger: quietLogger, callbacks: sent.callbacks, ...opts });
  return { fake, adapter, sent };
}

function provider(processor: SpanProcessor, resource?: Attributes) {
  const p = new BasicTracerProvider({
    spanProcessors: [processor],
    ...(resource ? { resource: { attributes: resource } as any } : {}),
  });
  return p;
}

/** One agent invocation: a root span, one or two chat spans re-sending history, maybe a tool span. */
let clock = 0;
function agentTurn(p: BasicTracerProvider, history: object[], answer: object, rootAttrs: Attributes = {}, withTool = false) {
  const tracer = p.getTracer('test');
  // Strictly increasing times: spans started in the same millisecond would
  // otherwise be ordered by their random span ids.
  let at = (clock = Math.max(clock, Date.now()));
  const root = tracer.startSpan('invoke_agent shop', {
    attributes: { 'gen_ai.operation.name': 'invoke_agent', ...rootAttrs },
    startTime: at++,
  });
  const ctx = trace.setSpan(context.active(), root);
  const child = (name: string, attributes: Attributes) => {
    const span = tracer.startSpan(name, { attributes, startTime: at++ }, ctx);
    span.end(at++);
  };
  if (withTool) {
    child('chat', {
      'gen_ai.operation.name': 'chat',
      'gen_ai.system_instructions': J([{ type: 'text', content: 'Be brief.' }]),
      'gen_ai.input.messages': J(history),
      'gen_ai.output.messages': J([CALL]),
    });
    child('execute_tool lookup_order', {
      'gen_ai.operation.name': 'execute_tool',
      'gen_ai.tool.name': 'lookup_order',
      'gen_ai.tool.call.id': 'call_1',
      'gen_ai.tool.call.result': '{"status":"shipped"}',
    });
    history = [...history, CALL, RESULT];
  }
  child('chat', { 'gen_ai.operation.name': 'chat', 'gen_ai.input.messages': J(history), 'gen_ai.output.messages': J([answer]) });
  root.end(at++);
  clock = at;
}

const conversationOf = (path: string) => path.split('/')[5];

it('ingests each message of an agent loop once across turns', async () => {
  const { fake, adapter, sent } = await setup();
  const processor = adapter.spanProcessor();
  const p = provider(processor);
  cleanup.push(() => p.shutdown());

  agentTurn(p, [USER], ANSWER, { 'gen_ai.conversation.id': 'conv-1', 'enduser.id': 'alice' }, true);
  await processor.forceFlush();

  expect(fake.entryPosts()).toHaveLength(1);
  const post = fake.entryPosts()[0]!;
  expect(post.path).toBe('/api/v1/agentic/conversations/conv-1/entries');
  expect(post.headers.owner_id).toBe('alice');
  const entries = fake.entries();
  expect(entries.map((e) => [e.type, e.participantId])).toEqual([
    ['user_message', 'alice'],
    ['tool_call', 'support-bot'],
    ['tool_result', 'support-bot'],
    ['agent_response', 'support-bot'],
  ]);
  expect(
    sent
      .entries()
      .slice(1, 3)
      .map((e) => e.id),
  ).toEqual(['call_1', 'call_1-result']);
  expect(entries[1].variable).toEqual({ Name: 'lookup_order', InputValueText: '{"order_id":"A1"}' });
  expect(entries[2].variable).toEqual({ Name: 'lookup_order', OutputValueText: '{"status":"shipped"}' });
  expect(new Set(entries.map((e) => e.interactionId)).size).toBe(1);
  const stamps = entries.map((e) => e.timestamp);
  expect(stamps).toEqual([...new Set(stamps)].sort());

  // Turn 2 re-sends the whole history; only the new messages go out.
  const thanks = { role: 'user', parts: [{ type: 'text', content: 'Thanks' }] };
  const bye = { role: 'assistant', parts: [{ type: 'text', content: 'Bye!' }] };
  agentTurn(p, [USER, CALL, RESULT, ANSWER, thanks], bye, { 'gen_ai.conversation.id': 'conv-1', 'enduser.id': 'alice' });
  await processor.forceFlush();

  expect(fake.entryPosts()).toHaveLength(2);
  const second = fake.entryPosts()[1]!.body.entries;
  expect(second.map((e: any) => [e.type, e.content])).toEqual([
    ['user_message', 'Thanks'],
    ['agent_response', 'Bye!'],
  ]);
  expect(second[0].interactionId).not.toBe(entries[0].interactionId);
});

it('orders spans that start in the same millisecond by when they ended', () => {
  // OTel JS stamps starts at millisecond resolution; durations are precise, so
  // end times of same-millisecond spans say nothing about which ran first.
  const ms = 1_793_285_387_328_000_000n;
  const span = (spanId: string, name: string, endNs: bigint, endOrder: number, attributes: Attributes): OtelSpan => ({
    traceId: 't1',
    spanId,
    parentSpanId: 'root',
    name,
    startNs: ms,
    endNs,
    attributes,
    resource: {},
    events: [],
    isRoot: false,
    endOrder,
  });
  const spans = [
    span('a', 'execute_tool lookup_order', ms + 17_125n, 1, {
      'gen_ai.operation.name': 'execute_tool',
      'gen_ai.tool.name': 'lookup_order',
      'gen_ai.tool.call.id': 'call_1',
      'gen_ai.tool.call.result': '{"status":"shipped"}',
    }),
    span('b', 'chat', ms + 48_042n, 0, { 'gen_ai.operation.name': 'chat', 'gen_ai.input.messages': J([USER]), 'gen_ai.output.messages': J([CALL]) }),
  ];
  const records = recordsFromSpans(spans, { sessionId: 's', agentId: 'a', ownerParticipantId: 'o', agentParticipantId: 'p' });
  expect(records.map((r) => r.event_type)).toEqual(['user_message', 'tool_call', 'tool_result']);
});

it('keeps the reasoning that issued a call before it when the tool span starts before the model span ends', () => {
  const ms = 1_793_285_387_328_000_000n;
  const span = (spanId: string, name: string, startNs: bigint, endNs: bigint, attributes: Attributes): OtelSpan => ({
    traceId: 't1',
    spanId,
    parentSpanId: 'root',
    name,
    startNs,
    endNs,
    attributes,
    resource: {},
    events: [],
    isRoot: false,
  });
  const thinking = { role: 'assistant', parts: [{ type: 'reasoning', content: 'Need the order.' }, ...CALL.parts] };
  const spans = [
    span('b', 'chat', ms, ms + 3_000_000n, { 'gen_ai.operation.name': 'chat', 'gen_ai.input.messages': J([USER]), 'gen_ai.output.messages': J([thinking]) }),
    // The tool starts 1 ms before the chat span ends (its output is stamped then).
    span('a', 'execute_tool lookup_order', ms + 2_000_000n, ms + 4_000_000n, {
      'gen_ai.operation.name': 'execute_tool',
      'gen_ai.tool.name': 'lookup_order',
      'gen_ai.tool.call.id': 'call_1',
      'gen_ai.tool.call.result': '{"status":"shipped"}',
    }),
  ];
  const records = recordsFromSpans(spans, { sessionId: 's', agentId: 'a', ownerParticipantId: 'o', agentParticipantId: 'p' });
  expect(records.map((r) => r.event_type)).toEqual(['user_message', 'agent_reasoning', 'tool_call', 'tool_result']);
  const stamps = records.map((r) => (r.timestamp as Date).getTime());
  expect(stamps).toEqual([...stamps].sort((x, y) => x - y));
});

it('resolves conversation and owner: attribute, resolver, resource, trace id', async () => {
  const { fake, adapter } = await setup({ conversationResolver: (s) => s.attributes['app.thread'] });
  const p = provider(adapter.spanProcessor(), { 'user.id': 'from-resource' });
  const hello = { role: 'user', parts: [{ type: 'text', content: 'hi' }] };

  // OpenInference session.id; enduser.id beats the resource's user.id.
  agentTurn(p, [hello], ANSWER, { 'session.id': 'sess-oi', 'enduser.id': 'erin' });
  // No conversation attribute: the resolver names it; ace.owner_id beats everything.
  agentTurn(p, [hello], ANSWER, { 'app.thread': 'thread-9', 'ace.owner_id': 'frank' });
  // Nothing at all: trace id and the resource owner.
  agentTurn(p, [hello], ANSWER);
  await p.shutdown();

  // Conversations deliver concurrently, so compare as a set.
  const posts = fake.entryPosts().map((post) => [conversationOf(post.path), post.headers.owner_id]);
  expect(posts).toHaveLength(3);
  expect(posts).toEqual(
    expect.arrayContaining([
      ['sess-oi', 'erin'],
      ['thread-9', 'frank'],
      [expect.stringMatching(/^[0-9a-f]{32}$/), 'from-resource'],
    ]),
  );
});

it("routes ace.agent_id to another agent, with that agent's auth", async () => {
  const { fake, adapter } = await setup();
  const p = provider(adapter.spanProcessor());
  agentTurn(p, [USER], ANSWER, { 'gen_ai.conversation.id': 'c-2', 'ace.agent_id': 'billing-bot' });
  await p.shutdown();

  const [post, ...rest] = fake.entryPosts();
  expect(rest).toEqual([]);
  expect(post!.headers.agent_id).toBe('billing-bot');
  expect(post!.body.entries.at(-1).participantId).toBe('billing-bot');
});

it('bounds the buffer: drops the oldest trace and a trace past its span cap, with warnings', async () => {
  const warnings: string[] = [];
  const { fake, adapter } = await setup({ logger: { info: () => {}, warn: (m: string) => warnings.push(m) } });
  const p = provider(adapter.spanProcessor({ maxTraces: 1, maxSpansPerTrace: 1 }));
  const tracer = p.getTracer('test');
  const chat = (text: string, parent: Span) =>
    tracer
      .startSpan(
        'chat',
        { attributes: { 'gen_ai.input.messages': J([{ role: 'user', parts: [{ type: 'text', content: text }] }]) } },
        trace.setSpan(context.active(), parent),
      )
      .end();

  const first = tracer.startSpan('root-1');
  const second = tracer.startSpan('root-2');
  chat('lost', first);
  chat('kept', second);
  chat('over the per-trace cap', second);
  second.end();
  first.end();
  await p.shutdown();

  expect(fake.entries().map((e) => e.content)).toEqual(['kept']);
  expect(warnings.some((m) => m.includes('dropping trace'))).toBe(true);
  expect(warnings.some((m) => m.includes('exceeds 1 spans'))).toBe(true);
});

it('maps an idle trace before its root ends, under the identity seen at span start', async () => {
  const { fake, adapter } = await setup();
  const p = provider(adapter.spanProcessor({ idleTimeoutMs: 100 }));
  const tracer = p.getTracer('test');
  // The root names the conversation and owner but is still open when the trace is mapped.
  const root = tracer.startSpan('long-lived root', { attributes: { 'session.id': 's-idle', 'enduser.id': 'ida' } });
  tracer
    .startSpan('chat', { attributes: { 'gen_ai.input.messages': J([USER]), 'gen_ai.output.messages': J([ANSWER]) } }, trace.setSpan(context.active(), root))
    .end();
  const deadline = Date.now() + 5_000;
  while (!fake.entryPosts().length && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
  root.end();
  await p.shutdown();

  expect(fake.entries().map((e) => e.type)).toEqual(['user_message', 'agent_response']);
  expect(conversationOf(fake.entryPosts()[0]!.path)).toBe('s-idle');
  expect(fake.entryPosts()[0]!.headers.owner_id).toBe('ida');
});

it('never lets a delivery failure or a bad span reach the app', async () => {
  const errors: unknown[] = [];
  const { fake, adapter } = await setup({ callbacks: { onError: (_r, error) => errors.push(error) } }, () => 400);
  const processor = adapter.spanProcessor();
  const p = provider(processor);

  agentTurn(p, [USER], ANSWER, { 'session.id': 's-err' });
  processor.onEnd({} as any); // not a span: ignored
  processor.onStart(null as any);
  await processor.forceFlush();
  await p.shutdown();

  expect(errors.length).toBeGreaterThan(0);
  expect(fake.seen.length).toBeGreaterThan(0);
});

it('recordsFromSpans is pure; OTLP JSON and live spans map alike', async () => {
  const { fake, adapter } = await setup();
  const exporter = new InMemorySpanExporter();
  const p = provider(new SimpleSpanProcessor(exporter));
  agentTurn(p, [USER], ANSWER, { 'session.id': 's-pure' }, true);
  await p.forceFlush(); // shutdown would reset the exporter
  const spans = exporter.getFinishedSpans();

  const records = adapter.recordsFromSpans(spans);
  expect(records.map((r) => r.event_type)).toEqual(['user_message', 'tool_call', 'tool_result', 'agent_response']);
  expect(adapter.recordsFromSpans(spans)).toEqual(records);
  expect(adapter.recordsFromSpans(toOtlp(spans))).toEqual(records);
  expect(adapter.recordsFromSpans(J(toOtlp(spans)))).toEqual(records);
  expect(fake.seen).toEqual([]);
});

it('reads OTel JS 1.x spans (parentSpanId) and keeps Python JSON text for numbers', async () => {
  const { adapter } = await setup();
  const at = (ms: number): [number, number] => [1767268800 + Math.floor(ms / 1000), (ms % 1000) * 1e6];
  const span = (spanId: string, parentSpanId: string | undefined, attributes: Record<string, unknown>, start: number, end: number) => ({
    name: 'chat',
    spanContext: () => ({ traceId: '0af7651916cd43dd8448eb211c80319c', spanId }),
    parentSpanId,
    startTime: at(start),
    endTime: at(end),
    attributes,
    resource: { attributes: { 'session.id': 's-v1' } },
    events: [],
  });
  // Python json.dumps writes 2.0, 1e-05 and 20-digit integers back as Python reads them; plain JSON.stringify would not.
  const records = adapter.recordsFromSpans([
    span('a000000000000001', undefined, { 'gen_ai.operation.name': 'invoke_agent' }, 0, 100),
    span(
      'a000000000000002',
      'a000000000000001',
      {
        'gen_ai.input.messages': `[{"role":"user","parts":[{"type":"text","content":"pay"}]}]`,
        'gen_ai.output.messages': `[{"role":"assistant","parts":[{"type":"tool_call","id":"call_9","name":"pay","arguments":{"qty": 2.0, "rate": 0.00001, "ref": 12345678901234567890}}]}]`,
      },
      10,
      20,
    ),
  ]);
  expect(records.map((r) => [r.session_id, r.event_type])).toEqual([
    ['s-v1', 'user_message'],
    ['s-v1', 'tool_call'],
  ]);
  expect(records[1]!.variable).toEqual({ Name: 'pay', InputValueText: '{"qty":2.0,"rate":1e-05,"ref":12345678901234567890}' });
});

// ── A real Vercel AI SDK trace ──

const usage = {
  inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 5, text: 5, reasoning: 0 },
};
const step = (content: any[], unified: 'tool-calls' | 'stop') => ({
  content,
  finishReason: { unified, raw: undefined },
  usage,
  warnings: [],
  response: { id: 'r', timestamp: new Date(), modelId: 'mock' },
});
const lookupOrder = tool({
  inputSchema: jsonSchema<{ orderId: string }>({ type: 'object', properties: { orderId: { type: 'string' } }, required: ['orderId'] }),
  execute: async ({ orderId }) => ({ orderId, status: 'shipped' }),
});

it('maps a real Vercel AI SDK trace (@ai-sdk/otel, GenAI semconv) across two turns', async () => {
  const { fake, adapter, sent } = await setup();
  const processor = adapter.spanProcessor();
  const p = provider(processor);
  // Conversation and owner ride on the root span via enrichSpan + runtimeContext.
  const otel = new OpenTelemetry({
    tracer: p.getTracer('ai'),
    enrichSpan: ({ spanType, runtimeContext }) =>
      spanType === 'operation'
        ? { 'gen_ai.conversation.id': runtimeContext?.conversationId as string, 'enduser.id': runtimeContext?.userId as string }
        : undefined,
  });
  const turn = (messages: ModelMessage[], model: MockLanguageModelV4) =>
    generateText({
      model,
      system: 'Be brief.',
      messages,
      stopWhen: stepCountIs(3),
      tools: { lookupOrder },
      runtimeContext: { conversationId: 'conv-v', userId: 'vera' },
      telemetry: { functionId: 'shop', integrations: [otel], includeRuntimeContext: { conversationId: true, userId: true } },
    });

  const first: ModelMessage[] = [{ role: 'user', content: 'Where is order A1?' }];
  const result = await turn(
    first,
    new MockLanguageModelV4({
      doGenerate: [
        step(
          [
            { type: 'reasoning', text: 'Need the order.' },
            { type: 'tool-call', toolCallId: 'call_1', toolName: 'lookupOrder', input: '{"orderId":"A1"}' },
          ],
          'tool-calls',
        ),
        step([{ type: 'text', text: 'Order A1 shipped.' }], 'stop'),
      ],
    }),
  );
  await processor.forceFlush();

  expect(fake.entryPosts().map((post) => [conversationOf(post.path), post.headers.owner_id])).toEqual([['conv-v', 'vera']]);
  const entries = fake.entries();
  // The invoke_agent span repeats the chat spans' content; innermost content wins.
  expect(entries.map((e) => [e.type, e.content ?? e.variable])).toEqual([
    ['user_message', 'Where is order A1?'],
    ['agent_reasoning', { OutputValueText: 'Need the order.' }],
    ['tool_call', { Name: 'lookupOrder', InputValueText: '{"orderId":"A1"}' }],
    ['tool_result', { Name: 'lookupOrder', OutputValueText: '{"orderId":"A1","status":"shipped"}' }],
    ['agent_response', 'Order A1 shipped.'],
  ]);
  expect(
    sent
      .entries()
      .slice(2, 4)
      .map((e) => e.id),
  ).toEqual(['call_1', 'call_1-result']);
  expect(entries[0].participantId).toBe('vera');

  // Turn 2 re-sends the history; only the new user message and answer go out.
  await turn(
    [...first, ...result.response.messages, { role: 'user', content: 'Thanks' }],
    new MockLanguageModelV4({ doGenerate: [step([{ type: 'text', text: 'Bye!' }], 'stop')] }),
  );
  await p.shutdown();

  expect(fake.entryPosts()).toHaveLength(2);
  expect(fake.entryPosts()[1]!.body.entries.map((e: any) => [e.type, e.content])).toEqual([
    ['user_message', 'Thanks'],
    ['agent_response', 'Bye!'],
  ]);
});

it('maps nothing from the legacy Vercel AI SDK attributes (ai.prompt.messages, ai.toolCall.*)', async () => {
  const { adapter } = await setup();
  const exporter = new InMemorySpanExporter();
  const p = provider(new SimpleSpanProcessor(exporter));
  await generateText({
    model: new MockLanguageModelV4({ doGenerate: [step([{ type: 'text', text: 'Hello.' }], 'stop')] }),
    prompt: 'Hi',
    telemetry: { functionId: 'shop', integrations: [new LegacyOpenTelemetry({ tracer: p.getTracer('ai') })] },
  });
  await p.forceFlush();

  const spans = exporter.getFinishedSpans();
  expect(spans.map((s) => s.name).sort()).toEqual(['ai.generateText', 'ai.generateText.doGenerate']);
  expect(spans.some((s) => 'ai.prompt.messages' in s.attributes)).toBe(true);
  expect(adapter.recordsFromSpans(spans)).toEqual([]);
});

/** Finished spans as an OTLP/JSON export request (what an OTLP/HTTP exporter would send). */
function toOtlp(spans: ReadableSpan[]) {
  const value = (v: unknown): object =>
    typeof v === 'string'
      ? { stringValue: v }
      : typeof v === 'boolean'
        ? { boolValue: v }
        : typeof v === 'number'
          ? Number.isInteger(v)
            ? { intValue: String(v) }
            : { doubleValue: v }
          : { arrayValue: { values: (v as unknown[]).map(value) } };
  const attributes = (attrs: Attributes = {}) => Object.entries(attrs).map(([key, v]) => ({ key, value: value(v) }));
  const nanos = ([s, n]: readonly [number, number]) => (BigInt(s) * 1_000_000_000n + BigInt(n)).toString();
  return {
    resourceSpans: [
      {
        resource: { attributes: attributes(spans[0]?.resource.attributes) },
        scopeSpans: [
          {
            scope: { name: 'test' },
            spans: spans.map((s) => ({
              traceId: s.spanContext().traceId,
              spanId: s.spanContext().spanId,
              parentSpanId: s.parentSpanContext?.spanId ?? '',
              name: s.name,
              startTimeUnixNano: nanos(s.startTime),
              endTimeUnixNano: nanos(s.endTime),
              attributes: attributes(s.attributes),
              events: s.events.map((e) => ({ name: e.name, timeUnixNano: nanos(e.time), attributes: attributes(e.attributes) })),
            })),
          },
        ],
      },
    ],
  };
}
