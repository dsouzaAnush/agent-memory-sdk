// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

/**
 * Agent Memory → OpenTelemetry: one span per Agent Memory call, in the
 * OpenTelemetry GenAI memory and retrieval conventions, so any OTLP backend
 * (Datadog, Langfuse, Grafana, Honeycomb, New Relic, Arize, LangSmith, ...)
 * shows memory reads and writes inside the agent's own traces. The reverse
 * direction (agent spans → Agent Memory) is `OtelAdapter` in ./adapter.ts.
 *
 *   import { trace } from '@opentelemetry/api';
 *   import { instrumentAgentMemory } from '@anushdsouza/agent-memory-sdk/otel';
 *
 *   const uninstrument = instrumentAgentMemory({ tracer: trace.getTracer('agent-memory') });
 *
 * Every `ContextClient` (and so every adapter and `AgentContextClient`) is
 * covered from then on. Spans are made active while the call runs, so HTTP
 * spans from `@opentelemetry/instrumentation-undici` nest under them.
 *
 * | Method           | `gen_ai.operation.name` | Kind     |
 * | ---------------- | ----------------------- | -------- |
 * | `getContext`     | `search_memory`         | CLIENT   |
 * | `listMemory`     | `search_memory`         | CLIENT   |
 * | `createMemories` | `create_memory`         | CLIENT   |
 * | `updateMemories` | `update_memory`         | CLIENT   |
 * | `deleteMemory`   | `delete_memory`         | CLIENT   |
 * | `addEntries`     | `upsert_memory`         | CLIENT   |
 * | `getContextPack` | `retrieval`             | INTERNAL |
 *
 * `addEntries` is `upsert_memory`: ingested turns are extracted into memories
 * server-side, which creates, updates or consolidates them without the caller
 * choosing. `gen_ai.memory.store.id` is the Data 360 dataspace, and
 * `gen_ai.data_source.id` the context pack. The spans cover retries.
 *
 * Content (queries, memory text, ingested messages) is off by default, as the
 * conventions require: pass `captureContent: true`, or set
 * `OTEL_INSTRUMENTATION_GENAI_CAPTURE_CONTENT` to `SPAN_ONLY` or
 * `SPAN_AND_EVENT`. The end user's id (`user.id`) is recorded only with
 * `recordOwnerId: true`.
 *
 * OpenTelemetry is never imported: `tracer` is any object with OTel's
 * `startActiveSpan` (`@opentelemetry/api` 1.x), so the SDK keeps no hard
 * dependency on it. A failing tracer never fails the call.
 */
import { ContextClient } from '../client.ts';
import { IngestionError } from '../retry.ts';

/** `gen_ai.provider.name` on every span. */
export const AGENT_MEMORY_PROVIDER = 'salesforce.agent_memory';

/** The env var the OpenTelemetry GenAI conventions name for content capture. */
export const CAPTURE_CONTENT_ENV = 'OTEL_INSTRUMENTATION_GENAI_CAPTURE_CONTENT';

type AttributeValue = string | number | boolean | string[];
type Attributes = Record<string, AttributeValue>;

/** The part of an OTel `Span` this module calls. */
export interface SpanLike {
  setAttribute(key: string, value: AttributeValue): unknown;
  setStatus(status: { code: number; message?: string }): unknown;
  recordException(exception: Error | string): unknown;
  end(): void;
}

/** The part of an OTel `Tracer` this module calls (`trace.getTracer(...)` satisfies it). */
export interface TracerLike {
  startActiveSpan<F>(name: string, options: { kind?: number; attributes?: Attributes }, fn: (span: SpanLike) => F): F;
}

/** The part of an OTel `TracerProvider` this module calls. */
export interface TracerProviderLike {
  getTracer(name: string, version?: string): TracerLike;
}

/** The tracer name used with `tracerProvider` (Python uses the same). */
export const INSTRUMENTATION_NAME = 'agentic_context_otel';

export interface AgentMemoryInstrumentationOptions {
  /** Where spans go, e.g. `trace.getTracer('agent-memory')`. Or pass `tracerProvider`. */
  tracer?: TracerLike;
  /** A tracer provider (e.g. `trace.getTracerProvider()` or your `NodeTracerProvider`); used when `tracer` is not given. */
  tracerProvider?: TracerProviderLike;
  /**
   * Record queries, memory text and ingested messages (`gen_ai.memory.query.text`,
   * `gen_ai.memory.records`, `gen_ai.retrieval.query.text`). Default: on only
   * when `OTEL_INSTRUMENTATION_GENAI_CAPTURE_CONTENT` is `SPAN_ONLY` or `SPAN_AND_EVENT`.
   */
  captureContent?: boolean;
  /** Record the end user's id as `user.id`. Default false. */
  recordOwnerId?: boolean;
}

// @opentelemetry/api enum values, so nothing is imported.
const SPAN_KIND_INTERNAL = 0;
const SPAN_KIND_CLIENT = 2;
const STATUS_ERROR = 2;

/** What one call records before it runs, and how its result is read. */
interface Plan {
  operation: string;
  kind: number;
  attributes: Attributes;
  ownerId?: string;
  query?: string;
  queryKey?: string;
  /** Memory records sent (writes), recorded with captureContent. */
  records?: unknown[];
  /** Read the result: the record count, and the records returned (reads). */
  result?: (value: any) => { count?: number; records?: unknown[] };
}

type Planner = (client: ContextClient, args: any[]) => Plan;

const memory = (operation: string, client: ContextClient, attributes: Attributes = {}): Plan => ({
  operation,
  kind: SPAN_KIND_CLIENT,
  attributes: { 'gen_ai.memory.store.id': client.dataspace, ...attributes },
});

const entries = (value: any): any[] => (Array.isArray(value) ? value : []);
const memoryRecords = (list: any[]) => list.map((m) => ({ id: m?.memoryId, content: m?.content, ...(m?.metadata ? { metadata: m.metadata } : {}) }));

const PLANS: Partial<Record<keyof ContextClient, Planner>> = {
  getContext: (client, [query]) => ({
    ...memory('search_memory', client, ids(query?.agent_id, query?.conversation_id)),
    ownerId: query?.owner_id,
    query: query?.query,
    queryKey: 'gen_ai.memory.query.text',
    result: (res) => {
      const list = entries(res?.userContext);
      return { count: list.length, records: list.map((e) => ({ content: e?.entry, metadata: { source_type: e?.sourceType } })) };
    },
  }),
  listMemory: (client, [caller]) => ({
    ...memory('search_memory', client, ids(caller?.agentId)),
    ownerId: caller?.ownerId,
    result: (res) => ({ count: entries(res).length, records: memoryRecords(entries(res)) }),
  }),
  createMemories: (client, [caller, contents]) => ({
    ...memory('create_memory', client, { ...ids(caller?.agentId), 'gen_ai.memory.record.count': entries(contents).length }),
    ownerId: caller?.ownerId,
    records: entries(contents).map((content) => ({ content })),
  }),
  updateMemories: (client, [caller, updates]) => ({
    ...memory('update_memory', client, { ...ids(caller?.agentId), ...recordIds(entries(updates).map((u) => u?.memoryId)) }),
    ownerId: caller?.ownerId,
    records: entries(updates).map((u) => ({ id: u?.memoryId, content: u?.content })),
  }),
  deleteMemory: (client, [caller, memoryIds]) => ({
    ...memory('delete_memory', client, { ...ids(caller?.agentId), ...recordIds(entries(memoryIds)) }),
    ownerId: caller?.ownerId,
  }),
  addEntries: (client, [caller, conversationId, body]) => ({
    ...memory('upsert_memory', client, {
      ...ids(caller?.agentId, conversationId),
      'gen_ai.memory.record.count': entries(body?.entries).length,
    }),
    ownerId: caller?.ownerId,
    records: entries(body?.entries).map((e) => ({
      ...(e?.id ? { id: e.id } : {}),
      content: e?.content,
      metadata: Object.fromEntries(Object.entries({ type: e?.type, role: e?.role, category: e?.category }).filter(([, v]) => v !== undefined)),
    })),
  }),
  getContextPack: (_client, [body]) => ({
    operation: 'retrieval',
    kind: SPAN_KIND_INTERNAL,
    attributes: {
      ...ids(body?.agent_id, body?.conversation_id),
      ...(typeof body?.context_pack === 'string' ? { 'gen_ai.data_source.id': body.context_pack } : {}),
    },
    ownerId: body?.owner_id,
    query: typeof body?.params?.query === 'string' ? body.params.query : undefined,
    queryKey: 'gen_ai.retrieval.query.text',
  }),
};

function ids(agentId?: unknown, conversationId?: unknown): Attributes {
  const out: Attributes = {};
  if (typeof agentId === 'string' && agentId) out['gen_ai.agent.id'] = agentId;
  if (typeof conversationId === 'string' && conversationId) out['gen_ai.conversation.id'] = conversationId;
  return out;
}

function recordIds(list: unknown[]): Attributes {
  return {
    'gen_ai.memory.record.count': list.length,
    ...(list.length === 1 && typeof list[0] === 'string' ? { 'gen_ai.memory.record.id': list[0] } : {}),
  };
}

/** Whether `OTEL_INSTRUMENTATION_GENAI_CAPTURE_CONTENT` puts content on spans. */
export function captureContentFromEnv(env: Record<string, string | undefined> | undefined = globalThis.process?.env): boolean {
  const value = (env?.[CAPTURE_CONTENT_ENV] ?? '').trim().toUpperCase();
  return value === 'SPAN_ONLY' || value === 'SPAN_AND_EVENT';
}

/** `error.type`: the HTTP status for a Context Service error, else the error's class. */
function errorType(error: unknown): string {
  if (error instanceof IngestionError) return String(error.statusCode);
  if (error instanceof Error && error.name) return error.name;
  return '_OTHER';
}

function serverAttributes(baseUrl: string): Attributes {
  try {
    const url = new URL(baseUrl);
    const port = url.port ? Number(url.port) : url.protocol === 'http:' ? 80 : 443;
    return { 'server.address': url.hostname, 'server.port': port };
  } catch {
    return {};
  }
}

/** Run `fn` with a tracer call that must never fail the Agent Memory call. */
function safely(fn: () => void): void {
  try {
    fn();
  } catch {
    // Telemetry is best-effort.
  }
}

let active: { restore: () => void } | undefined;

/**
 * Wrap every Agent Memory call of every `ContextClient` in a GenAI span.
 * Returns a function that removes the wrapping. Calling it again replaces
 * the previous instrumentation.
 */
export function instrumentAgentMemory(opts: AgentMemoryInstrumentationOptions): () => void {
  const tracer = opts.tracer ?? opts.tracerProvider?.getTracer(INSTRUMENTATION_NAME);
  if (!tracer) throw new Error('instrumentAgentMemory: pass tracer or tracerProvider');
  active?.restore();
  const capture = opts.captureContent ?? captureContentFromEnv();
  const proto = ContextClient.prototype as unknown as Record<string, (...args: any[]) => Promise<unknown>>;
  const originals = new Map<string, (...args: any[]) => Promise<unknown>>();

  for (const [method, planner] of Object.entries<Planner>(PLANS as Record<string, Planner>)) {
    const original = proto[method]!;
    originals.set(method, original);
    proto[method] = function instrumented(this: ContextClient, ...args: any[]) {
      let plan: Plan;
      try {
        plan = planner(this, args);
      } catch {
        return original.apply(this, args);
      }
      const attributes: Attributes = { 'gen_ai.operation.name': plan.operation, 'gen_ai.provider.name': AGENT_MEMORY_PROVIDER, ...plan.attributes };
      if (opts.recordOwnerId && plan.ownerId) attributes['user.id'] = plan.ownerId;
      if (capture && plan.queryKey && plan.query) attributes[plan.queryKey] = plan.query;
      if (capture && plan.records?.length) attributes['gen_ai.memory.records'] = JSON.stringify(plan.records);
      let run: Promise<unknown> | undefined;
      try {
        return tracer.startActiveSpan(plan.operation, { kind: plan.kind, attributes }, (span) => {
          run = (async () => {
            try {
              const value = await original.apply(this, args);
              safely(() => {
                const read = plan.result?.(value);
                if (read?.count !== undefined) span.setAttribute('gen_ai.memory.record.count', read.count);
                if (capture && read?.records?.length) span.setAttribute('gen_ai.memory.records', JSON.stringify(read.records));
              });
              return value;
            } catch (error) {
              safely(() => {
                span.setAttribute('error.type', errorType(error));
                span.recordException(error instanceof Error ? error : String(error));
                span.setStatus({ code: STATUS_ERROR, message: error instanceof Error ? error.message : String(error) });
              });
              throw error;
            } finally {
              // On success and failure alike; only a URL already known: a no-op (empty write) must not start discovery.
              const baseUrl = plan.kind === SPAN_KIND_CLIENT ? this.knownBaseUrl() : undefined;
              if (baseUrl) safely(() => Object.entries(serverAttributes(baseUrl)).forEach(([k, v]) => span.setAttribute(k, v)));
              safely(() => span.end());
            }
          })();
          return run;
        });
      } catch {
        // The tracer threw: run the call untraced, unless it already started.
        return run ?? original.apply(this, args);
      }
    };
  }

  const restore = () => {
    for (const [method, original] of originals) proto[method] = original;
    originals.clear();
    if (active === state) active = undefined;
  };
  const state = { restore };
  active = state;
  return restore;
}

/**
 * The `instrument` / `uninstrument` lifecycle of OpenTelemetry instrumentations
 * (Python's `AgentMemoryInstrumentor`), around `instrumentAgentMemory`.
 */
export class AgentMemoryInstrumentor {
  /** Whether Agent Memory calls are being traced. */
  get isInstrumented(): boolean {
    return active !== undefined;
  }

  /** Start tracing; replaces any previous instrumentation. */
  instrument(opts: AgentMemoryInstrumentationOptions): void {
    instrumentAgentMemory(opts);
  }

  /** Restore the original methods. */
  uninstrument(): void {
    active?.restore();
  }
}
