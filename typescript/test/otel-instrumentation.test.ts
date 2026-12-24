// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

// Agent Memory calls → OpenTelemetry GenAI spans, on a real OTel JS tracer
// provider, and once through a real OTLP/HTTP exporter to a local collector.
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { context, SpanKind, SpanStatusCode } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { BasicTracerProvider, InMemorySpanExporter, SimpleSpanProcessor, type ReadableSpan } from '@opentelemetry/sdk-trace-base';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { ContextClient, IngestionError } from '../src/index.ts';
import {
  AGENT_MEMORY_PROVIDER,
  AgentMemoryInstrumentor,
  OtelAdapter,
  captureContentFromEnv,
  instrumentAgentMemory,
  type TracerLike,
} from '../src/otel/index.ts';
import { quietLogger, startFakeBeacon, testAuth } from './fake-beacon.ts';
import { stubFetch, type Reply, type Sent } from './stub-fetch.ts';

const BASE = 'https://beacon.example.com';
const caller = { ownerId: 'alice', agentId: 'bot' };

beforeAll(() => {
  context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
});

let undo: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const fn of undo.reverse()) await fn();
  undo = [];
});

function setup(route?: (req: Sent, n: number) => Reply, opts: { captureContent?: boolean; recordOwnerId?: boolean } = {}) {
  const exporter = new InMemorySpanExporter();
  const provider = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] });
  const tracer = provider.getTracer('agent-memory-test');
  undo.push(instrumentAgentMemory({ tracer, ...opts }));
  const stub = stubFetch(route);
  const client = new ContextClient({ auth: 'tok', baseUrl: BASE, dataspace: 'ds1', fetch: stub.fetchImpl });
  return { client, tracer, spans: () => exporter.getFinishedSpans(), sent: stub.sent };
}

const only = (spans: ReadableSpan[]) => {
  expect(spans).toHaveLength(1);
  return spans[0]!;
};

describe('instrumentAgentMemory', () => {
  it('getContext is a search_memory client span with ids, server and record count, and no content by default', async () => {
    const { client, spans } = setup(() => ({ body: { userContext: [{ entry: 'likes tea', sourceType: 'Profile' }, { entry: 'in Paris' }] } }));
    await client.getContext({ conversation_id: 'conv-1', agent_id: 'bot', owner_id: 'alice', query: 'drinks?' });

    const span = only(spans());
    expect(span.name).toBe('search_memory');
    expect(span.kind).toBe(SpanKind.CLIENT);
    expect(span.attributes).toEqual({
      'gen_ai.operation.name': 'search_memory',
      'gen_ai.provider.name': AGENT_MEMORY_PROVIDER,
      'gen_ai.memory.store.id': 'ds1',
      'gen_ai.agent.id': 'bot',
      'gen_ai.conversation.id': 'conv-1',
      'gen_ai.memory.record.count': 2,
      'server.address': 'beacon.example.com',
      'server.port': 443,
    });
    expect(span.status.code).toBe(SpanStatusCode.UNSET);
  });

  it('records queries and memory records only with captureContent, and user.id only with recordOwnerId', async () => {
    const { client, spans } = setup(() => ({ body: { userContext: [{ entry: 'likes tea', sourceType: 'Profile' }] } }), {
      captureContent: true,
      recordOwnerId: true,
    });
    await client.getContext({ conversation_id: 'conv-1', agent_id: 'bot', owner_id: 'alice', query: 'drinks?' });

    const span = only(spans());
    expect(span.attributes['gen_ai.memory.query.text']).toBe('drinks?');
    expect(JSON.parse(span.attributes['gen_ai.memory.records'] as string)).toEqual([{ content: 'likes tea', metadata: { source_type: 'Profile' } }]);
    expect(span.attributes['user.id']).toBe('alice');
  });

  it('maps memory writes, deletes and listing to the memory operations', async () => {
    const { client, spans } = setup((req) => (req.method === 'GET' ? { body: { memories: [{ memoryId: 'm1', content: 'a' }] } } : { body: { memories: [] } }), {
      captureContent: true,
    });
    await client.createMemories(caller, ['likes tea', 'in Paris']);
    await client.updateMemories(caller, [{ memoryId: 'm1', content: 'likes coffee' }]);
    await client.deleteMemory(caller, ['m2', 'm3']);
    await client.listMemory(caller);

    const [create, update, del, list] = spans();
    expect(create!.name).toBe('create_memory');
    expect(create!.attributes['gen_ai.memory.record.count']).toBe(2);
    expect(JSON.parse(create!.attributes['gen_ai.memory.records'] as string)).toEqual([{ content: 'likes tea' }, { content: 'in Paris' }]);
    expect(update!.name).toBe('update_memory');
    expect(update!.attributes['gen_ai.memory.record.id']).toBe('m1');
    expect(del!.name).toBe('delete_memory');
    expect(del!.attributes['gen_ai.memory.record.count']).toBe(2);
    expect(del!.attributes).not.toHaveProperty('gen_ai.memory.record.id');
    expect(del!.attributes).not.toHaveProperty('gen_ai.memory.records');
    expect(list!.name).toBe('search_memory');
    expect(list!.attributes['gen_ai.memory.record.count']).toBe(1);
    expect(JSON.parse(list!.attributes['gen_ai.memory.records'] as string)).toEqual([{ id: 'm1', content: 'a' }]);
    for (const span of spans()) expect(span.attributes['gen_ai.agent.id']).toBe('bot');
  });

  it('addEntries (ingestion) is upsert_memory on the conversation', async () => {
    const { client, spans } = setup(undefined, { captureContent: true });
    await client.addEntries(caller, 'conv-1', {
      sessionId: 's1',
      entries: [
        { participantId: 'alice', type: 'user_message', content: 'hi' },
        { participantId: 'bot', type: 'agent_response', content: 'hello' },
      ],
    });

    const span = only(spans());
    expect(span.name).toBe('upsert_memory');
    expect(span.attributes['gen_ai.conversation.id']).toBe('conv-1');
    expect(span.attributes['gen_ai.memory.record.count']).toBe(2);
    expect(JSON.parse(span.attributes['gen_ai.memory.records'] as string)).toEqual([
      { content: 'hi', metadata: { type: 'user_message' } },
      { content: 'hello', metadata: { type: 'agent_response' } },
    ]);
  });

  it('getContextPack is an internal retrieval span naming the pack as its data source', async () => {
    const { client, spans } = setup(() => ({ body: { userContext: [] } }), { captureContent: true });
    await client.getContextPack({
      agent_id: 'bot',
      conversation_id: 'conv-1',
      owner_id: 'alice',
      context_pack: 'OrderHistory',
      params: { query: 'last order' },
    });

    const span = only(spans());
    expect(span.name).toBe('retrieval');
    expect(span.kind).toBe(SpanKind.INTERNAL);
    expect(span.attributes['gen_ai.data_source.id']).toBe('OrderHistory');
    expect(span.attributes['gen_ai.retrieval.query.text']).toBe('last order');
    expect(span.attributes).not.toHaveProperty('server.address');
  });

  it('marks a failed call as an error with the HTTP status as error.type, and rethrows it unchanged', async () => {
    const { client, spans } = setup(() => ({ status: 404, body: { error: 'nope' } }));
    const error = await client.getContext({ conversation_id: 'c', agent_id: 'bot' }).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(IngestionError);
    const span = only(spans());
    expect(span.status.code).toBe(SpanStatusCode.ERROR);
    expect(span.attributes['error.type']).toBe('404');
    expect(span.attributes['server.address']).toBe('beacon.example.com');
    expect(span.events.map((e) => e.name)).toEqual(['exception']);
  });

  it('nests under the caller span and leaves untraced methods alone', async () => {
    const { client, tracer, spans } = setup(() => ({ body: { contextPacks: [] } }));
    await tracer.startActiveSpan('invoke_agent bot', async (parent) => {
      await client.getContext({ conversation_id: 'c', agent_id: 'bot' });
      await client.getContextPackList('bot');
      parent.end();
    });

    const [memorySpan, parent] = spans();
    expect(spans()).toHaveLength(2);
    expect(memorySpan!.parentSpanContext?.spanId).toBe(parent!.spanContext().spanId);
  });

  it('uninstrument restores the original methods; instrumenting again replaces the old tracer', async () => {
    const first = setup();
    const second = setup();
    await second.client.getContext({ conversation_id: 'c', agent_id: 'bot' });
    expect(first.spans()).toHaveLength(0);
    expect(second.spans()).toHaveLength(1);

    for (const fn of undo.splice(0)) await fn();
    await second.client.getContext({ conversation_id: 'c', agent_id: 'bot' });
    expect(second.spans()).toHaveLength(1);
  });

  it('AgentMemoryInstrumentor takes a tracer provider and has the Python lifecycle', async () => {
    const exporter = new InMemorySpanExporter();
    const provider = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] });
    const instrumentor = new AgentMemoryInstrumentor();
    undo.push(() => instrumentor.uninstrument());
    expect(instrumentor.isInstrumented).toBe(false);
    instrumentor.instrument({ tracerProvider: provider });
    expect(instrumentor.isInstrumented).toBe(true);
    const stub = stubFetch(() => ({ body: {} }));
    await new ContextClient({ auth: 'tok', baseUrl: BASE, fetch: stub.fetchImpl }).getContext({ conversation_id: 'c', agent_id: 'bot' });
    expect(only(exporter.getFinishedSpans()).instrumentationScope.name).toBe('agentic_context_otel');
    instrumentor.uninstrument();
    expect(instrumentor.isInstrumented).toBe(false);
    expect(() => instrumentor.instrument({})).toThrow(/tracer or tracerProvider/);
  });

  it('a no-op write never starts base-URL discovery to fill server.address', async () => {
    const exporter = new InMemorySpanExporter();
    const provider = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] });
    undo.push(instrumentAgentMemory({ tracerProvider: provider }));
    let discoveries = 0;
    const auth = { getToken: async () => 'tok', getBaseUrl: async () => (discoveries++, BASE) };
    const client = new ContextClient({ auth, fetch: stubFetch().fetchImpl });

    await client.createMemories(caller, []);
    expect(discoveries).toBe(0);
    expect(exporter.getFinishedSpans()[0]!.attributes).not.toHaveProperty('server.address');

    await client.createMemories(caller, ['likes tea']);
    expect(discoveries).toBe(1);
    expect(exporter.getFinishedSpans()[1]!.attributes['server.address']).toBe('beacon.example.com');
  });

  it('a tracer that throws never fails the call', async () => {
    const broken: TracerLike = {
      startActiveSpan() {
        throw new Error('tracer down');
      },
    };
    undo.push(instrumentAgentMemory({ tracer: broken }));
    const stub = stubFetch(() => ({ body: { userContext: [{ entry: 'x' }] } }));
    const client = new ContextClient({ auth: 'tok', baseUrl: BASE, fetch: stub.fetchImpl });
    await expect(client.getContext({ conversation_id: 'c', agent_id: 'bot' })).resolves.toEqual({ userContext: [{ entry: 'x' }] });
    expect(stub.sent).toHaveLength(1);
  });

  it('reads OTEL_INSTRUMENTATION_GENAI_CAPTURE_CONTENT as the conventions define it', () => {
    expect(captureContentFromEnv({})).toBe(false);
    expect(captureContentFromEnv({ OTEL_INSTRUMENTATION_GENAI_CAPTURE_CONTENT: 'span_only' })).toBe(true);
    expect(captureContentFromEnv({ OTEL_INSTRUMENTATION_GENAI_CAPTURE_CONTENT: 'SPAN_AND_EVENT' })).toBe(true);
    expect(captureContentFromEnv({ OTEL_INSTRUMENTATION_GENAI_CAPTURE_CONTENT: 'EVENT_ONLY' })).toBe(false);
    expect(captureContentFromEnv({ OTEL_INSTRUMENTATION_GENAI_CAPTURE_CONTENT: 'yes' })).toBe(false);
  });

  it('reaches an OTLP/HTTP endpoint with the backend headers, as any provider receives it', async () => {
    const received: Array<{ headers: Record<string, unknown>; body: any }> = [];
    const collector = createServer((req, res) => {
      let raw = '';
      req.on('data', (c) => (raw += c));
      req.on('end', () => {
        received.push({ headers: req.headers, body: JSON.parse(raw) });
        res.writeHead(200, { 'content-type': 'application/json' }).end('{}');
      });
    });
    await new Promise<void>((r) => collector.listen(0, '127.0.0.1', r));
    undo.push(() => new Promise<void>((r) => collector.close(() => r())));
    const { port } = collector.address() as AddressInfo;

    const exporter = new OTLPTraceExporter({ url: `http://127.0.0.1:${port}/v1/traces`, headers: { 'dd-api-key': 'test-key' } });
    const provider = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] });
    undo.push(instrumentAgentMemory({ tracer: provider.getTracer('agent-memory') }));
    const stub = stubFetch(() => ({ body: { userContext: [] } }));
    await new ContextClient({ auth: 'tok', baseUrl: BASE, fetch: stub.fetchImpl }).getContext({ conversation_id: 'conv-1', agent_id: 'bot' });
    await provider.forceFlush();
    await provider.shutdown();

    expect(received).toHaveLength(1);
    expect(received[0]!.headers['dd-api-key']).toBe('test-key');
    const [span] = received[0]!.body.resourceSpans[0].scopeSpans[0].spans;
    expect(span.name).toBe('search_memory');
    const attrs = Object.fromEntries(span.attributes.map((a: any) => [a.key, Object.values(a.value)[0]]));
    expect(attrs).toMatchObject({ 'gen_ai.operation.name': 'search_memory', 'gen_ai.conversation.id': 'conv-1' });
  });

  it('shares a tracer provider with OtelAdapter without feeding its own spans back in', async () => {
    const fake = await startFakeBeacon({});
    undo.push(fake.close);
    const adapter = new OtelAdapter({ agentId: 'bot', auth: () => testAuth('alice', 'bot'), fetch: fake.fetch, logger: quietLogger });
    const exporter = new InMemorySpanExporter();
    const provider = new BasicTracerProvider({ spanProcessors: [adapter.spanProcessor({ idleTimeoutMs: 50 }), new SimpleSpanProcessor(exporter)] });
    undo.push(instrumentAgentMemory({ tracerProvider: provider }));
    const tracer = provider.getTracer('app');

    const user = { role: 'user', parts: [{ type: 'text', content: 'Where is order A1?' }] };
    const answer = { role: 'assistant', parts: [{ type: 'text', content: 'It shipped.' }] };
    tracer.startActiveSpan('chat model', { attributes: { 'gen_ai.operation.name': 'chat', 'gen_ai.conversation.id': 'conv-1' } }, (span) => {
      span.setAttribute('gen_ai.input.messages', JSON.stringify([user]));
      span.setAttribute('gen_ai.output.messages', JSON.stringify([answer]));
      span.end();
    });
    await provider.forceFlush();
    await new Promise((r) => setTimeout(r, 300));
    await provider.forceFlush();
    const names = exporter.getFinishedSpans().map((s) => s.name); // shutdown clears the exporter
    await provider.shutdown();

    expect(fake.entries().map((e: any) => e.content)).toEqual(['Where is order A1?', 'It shipped.']);
    expect(fake.entryPosts()).toHaveLength(1);
    // The adapter's own ingestion was traced, and that span did not cause another write.
    expect(names).toEqual(['chat model', 'upsert_memory']);
  });
});
