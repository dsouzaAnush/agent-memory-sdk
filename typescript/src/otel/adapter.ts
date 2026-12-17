// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

/**
 * OpenTelemetry adapter: GenAI spans → Agent Memory. TypeScript only: the
 * Python SDK has no counterpart.
 *
 * Any framework that emits OpenTelemetry GenAI spans (the Vercel AI SDK via
 * `@ai-sdk/otel`, OpenLLMetry and OpenInference instrumentations, ...) is
 * ingested by adding one span processor next to your exporter:
 *
 *   const ace = new OtelAdapter({
 *     agentId,
 *     // The end user's auth for a conversation the spans name (enduser.id, ...).
 *     auth: ({ ownerId }) => (ownerId ? authFor(ownerId) : undefined),
 *   });
 *   const provider = new BasicTracerProvider({ spanProcessors: [ace.spanProcessor(), exporter] });
 *   ...
 *   await provider.shutdown(); // drains ACE deliveries and closes the adapter
 *
 * Spans are buffered per trace and mapped when the trace's local root span
 * ends (or after `idleTimeoutMs` without new spans), off the span's call stack,
 * so the app is never blocked and an ACE failure never reaches it. Mapping and
 * identity rules are in ../otel.ts. To map spans you already hold (an OTLP/JSON
 * file, a test), call `adapter.ingestSpans(payload)`.
 *
 * Spans run outside any request, so the adapter asks `auth` for each
 * conversation's credentials: it gets the session, the owner the spans name
 * and the agent. A conversation it returns nothing for is skipped.
 *
 * The processor is structural: it satisfies the `SpanProcessor` interface of
 * `@opentelemetry/sdk-trace-base` 1.x / 2.x and `@opentelemetry/sdk-trace` 3.x
 * without importing either.
 */
import type { PerCallAuth } from '../connections.ts';
import { groupSpans, recordsFromSpans as mapSpans, fromReadableSpan, isRelevant, IDENTITY_KEYS } from '../mappers/otel.ts';
import type { ConversationResolver, OtelSpan, ReadableSpanLike, SpanGroup, SpanSource } from '../mappers/otel.ts';
import type { AceRecord } from '../models.ts';
import { ContextRuntime, RuntimeAdapter, describe, type AdapterOptions, type CallOptions } from '../runtime.ts';

export { conversationsFromSpans, derivedId, normalizeSpans } from '../mappers/otel.ts';
export type { ConversationResolver, OtelConversation, OtelEvent, OtelSpan, ReadableSpanLike, SpanSource } from '../mappers/otel.ts';

const ADAPTER_NAME = 'OtelAdapter';
const AGENT_TYPE = 'OpenTelemetry';
// Per-conversation memory of emitted ids; past this it is cleared (the cost is
// one re-sent history).
const MAX_SEEN_PER_CONVERSATION = 20_000;

/** One conversation the spans name, as `OtelAdapterOptions.auth` sees it. */
export interface OtelConversationRef {
  sessionId: string;
  /** The end user the spans name (`enduser.id`, `user.id`, ...); undefined when none does. */
  ownerId?: string;
  /** The agent the spans name (`ace.agent_id`), else the adapter's. */
  agentId: string;
}

/** Accepts every `AdapterOptions` field (agentId, callbacks, logger, ...). */
export interface OtelAdapterOptions extends AdapterOptions {
  /**
   * The end user's auth for a conversation (its `aid` must be `agentId`).
   * `undefined` skips the conversation. Called once per conversation; the
   * answer is reused until the conversation is evicted.
   */
  auth: (conversation: OtelConversationRef) => PerCallAuth | undefined | Promise<PerCallAuth | undefined>;
  /**
   * Called per span when no span of a trace carries `gen_ai.conversation.id`
   * or `session.id`; returns the conversation id, or nothing (the trace id is
   * then used).
   */
  conversationResolver?: ConversationResolver;
  /** Conversations kept open (manager + emitted ids); the least recently used one is drained and forgotten beyond this. Default 1024. */
  maxConversations?: number;
}

export interface SpanProcessorOptions {
  /** Pending traces kept; past this the oldest is dropped with a warning. Default 1024. */
  maxTraces?: number;
  /** Spans kept per pending trace; past this the rest are dropped with a warning. Default 2048. */
  maxSpansPerTrace?: number;
  /** A trace whose root never ends is mapped after this long without new spans. Default 30 000. */
  idleTimeoutMs?: number;
}

interface Conversation {
  runtime: ContextRuntime;
  sessionId: string;
  seen: Set<string>;
  call?: CallOptions;
}

/**
 * Maps OpenTelemetry GenAI spans to ACE conversations. Spans naming another
 * agent (`ace.agent_id`) are written under that agent, with the auth
 * `auth` returns for it.
 */
export class OtelAdapter extends RuntimeAdapter {
  private readonly opts: OtelAdapterOptions;
  private readonly resolver?: ConversationResolver;
  private readonly maxConversations: number;
  private runtimes = new Map<string, ContextRuntime>();
  private readonly conversations = new Map<string, Conversation>();
  private readonly traces = new Map<string, SpanGroup>();
  private readonly evictions = new Set<Promise<void>>();

  constructor(opts: OtelAdapterOptions) {
    super(ADAPTER_NAME, AGENT_TYPE, opts);
    this.opts = opts;
    this.resolver = opts.conversationResolver;
    this.maxConversations = Math.max(1, opts.maxConversations ?? 1024);
    this.runtimes.set(opts.agentId, this.runtime);
  }

  /** An `AceSpanProcessor` for this adapter (it owns the adapter's shutdown). */
  spanProcessor(opts: SpanProcessorOptions = {}): AceSpanProcessor {
    return new AceSpanProcessor(this, opts);
  }

  // ── Mapping ──

  /** Pure mapping of spans (OTLP/JSON or `ReadableSpan`s) to records, every conversation in order. Ingests nothing; remembers nothing. */
  recordsFromSpans(spans: SpanSource): AceRecord[] {
    return groupSpans(spans, { conversationResolver: this.resolver }).flatMap((group) => this.records(this.runtimeFor(group.agentId), group));
  }

  private records(runtime: ContextRuntime, group: SpanGroup, owner = group.ownerId ?? 'default', seen?: Set<string>): AceRecord[] {
    return mapSpans(group.spans, {
      sessionId: group.sessionId,
      agentId: runtime.agentId,
      ownerParticipantId: owner,
      agentParticipantId: runtime.agentId,
      seen,
    });
  }

  // ── Ingestion ──

  /**
   * Map and ingest spans (OTLP/JSON payload, `ReadableSpan`s or `OtelSpan`s).
   * Never throws: failures are logged and reported to `callbacks.onError`.
   * Messages this adapter already sent for a conversation are skipped. Delivery
   * is non-blocking; resolves to the records scheduled.
   */
  async ingestSpans(spans: SpanSource): Promise<AceRecord[]> {
    let groups: SpanGroup[];
    try {
      groups = groupSpans(spans, { conversationResolver: this.resolver, traces: this.traces });
    } catch (error) {
      this.runtime.log.warn(`[${ADAPTER_NAME}] could not read spans; skipped: ${describe(error)}`);
      return [];
    }
    for (const traceId of this.traces.keys()) {
      if (this.traces.size <= 8 * this.maxConversations) break;
      this.traces.delete(traceId);
    }
    const sent: AceRecord[] = [];
    for (const group of groups) {
      let runtime: ContextRuntime;
      let conversation: Conversation;
      try {
        runtime = this.runtimeFor(group.agentId);
        conversation = this.conversation(runtime, group.sessionId);
        if (!conversation.call) {
          const auth = await this.opts.auth({ sessionId: group.sessionId, ownerId: group.ownerId, agentId: runtime.agentId });
          if (!auth) {
            this.runtime.log.info(`[${ADAPTER_NAME}] conversation ${group.sessionId.slice(0, 12)} skipped: no auth for it`);
            continue;
          }
          conversation.call = { auth };
        }
      } catch (error) {
        this.runtime.log.warn(`[${ADAPTER_NAME}] conversation ${group.sessionId.slice(0, 12)} skipped: ${describe(error)}`);
        continue;
      }
      const { seen, call } = conversation;
      sent.push(...(await runtime.track(runtime.ingestTurn(group.sessionId, (owner) => this.records(runtime, group, owner, seen), call))));
    }
    return sent;
  }

  private runtimeFor(agentId?: string): ContextRuntime {
    const id = agentId || this.agentId;
    let runtime = this.runtimes.get(id);
    if (!runtime) {
      runtime = new ContextRuntime(ADAPTER_NAME, AGENT_TYPE, { ...this.opts, agentId: id });
      this.runtimes.set(id, runtime);
    }
    return runtime;
  }

  private conversation(runtime: ContextRuntime, sessionId: string): Conversation {
    const key = JSON.stringify([runtime.agentId, sessionId]);
    let conversation = this.conversations.get(key);
    if (!conversation) {
      conversation = { runtime, sessionId, seen: new Set() };
      this.conversations.set(key, conversation);
      for (const [oldKey, old] of this.conversations) {
        if (this.conversations.size <= this.maxConversations) break;
        this.conversations.delete(oldKey);
        const eviction = old.runtime.endSession(old.sessionId).catch(() => {});
        this.evictions.add(eviction);
        void eviction.then(() => this.evictions.delete(eviction));
      }
    } else {
      this.conversations.delete(key); // move to the most recently used end
      this.conversations.set(key, conversation);
      if (conversation.seen.size > MAX_SEEN_PER_CONVERSATION) conversation.seen.clear();
    }
    return conversation;
  }

  /** Await every conversation's in-flight deliveries (managers stay open). */
  async flush(): Promise<void> {
    await Promise.all([...this.evictions]);
    await Promise.all([...this.runtimes.values()].map((runtime) => runtime.settle()));
    await Promise.all(
      [...this.conversations.values()].map(async ({ runtime, sessionId, call }) => {
        if (!call) return;
        try {
          const { owner, conn } = await runtime.resolve(sessionId, call);
          if (!conn.closed) await runtime.manager(sessionId, owner, conn).flush();
        } catch {
          // Best-effort: a conversation that can't resolve has nothing in flight.
        }
      }),
    );
  }

  override async endSession(sessionId: string): Promise<void> {
    await Promise.all(
      [...this.runtimes.values()].map((runtime) => {
        this.conversations.delete(JSON.stringify([runtime.agentId, sessionId]));
        return runtime.endSession(sessionId);
      }),
    );
  }

  /** Drain pending deliveries and close every agent's conversations. */
  override async close(): Promise<void> {
    this.conversations.clear();
    await Promise.all([...this.evictions]);
    const extra = [...this.runtimes.entries()].filter(([id]) => id !== this.agentId).map(([, runtime]) => runtime);
    await Promise.allSettled(extra.map((runtime) => runtime.close()));
    this.runtimes = new Map([[this.agentId, this.runtime]]);
    await super.close();
  }
}

interface PendingTrace {
  touched: number;
  spans: OtelSpan[];
  truncated: boolean;
}

/**
 * Per-trace span buffer feeding an `OtelAdapter`. A trace is mapped when its
 * root completes or after `idleTimeoutMs` without new spans. Memory is
 * bounded: past `maxTraces` pending traces the oldest is dropped, past
 * `maxSpansPerTrace` a trace's further spans are, each with a warning.
 * Mapping runs on a timer task, never inside `span.end()`.
 */
class SpanPipeline {
  private readonly maxTraces: number;
  private readonly maxSpans: number;
  private readonly idleTimeoutMs: number;
  private readonly traces = new Map<string, PendingTrace>();
  private readonly tasks = new Set<Promise<void>>();
  private readonly sweep: ReturnType<typeof setInterval>;
  private closed = false;

  constructor(
    private readonly adapter: OtelAdapter,
    opts: SpanProcessorOptions,
  ) {
    this.maxTraces = Math.max(1, opts.maxTraces ?? 1024);
    this.maxSpans = Math.max(1, opts.maxSpansPerTrace ?? 2048);
    this.idleTimeoutMs = opts.idleTimeoutMs ?? 30_000;
    this.sweep = setInterval(() => this.drain(true), Math.min(Math.max(this.idleTimeoutMs / 2, 50), 5_000));
    this.sweep.unref?.();
  }

  private get log() {
    return this.adapter.runtime.log;
  }

  /** Buffer spans; map every trace in `completed` (root span ended) now. */
  add(spans: Iterable<OtelSpan>, completed: Iterable<string> = []): void {
    if (this.closed) return;
    const now = Date.now();
    for (const span of spans) {
      let pending = this.traces.get(span.traceId);
      if (!pending) {
        pending = { touched: now, spans: [], truncated: false };
        this.traces.set(span.traceId, pending);
        for (const [traceId, dropped] of this.traces) {
          if (this.traces.size <= this.maxTraces) break;
          this.traces.delete(traceId);
          this.log.warn(`[${ADAPTER_NAME}] ${this.maxTraces} traces pending; dropping trace ${traceId} (${dropped.spans.length} spans)`);
        }
      } else {
        this.traces.delete(span.traceId); // move to the most recently used end
        this.traces.set(span.traceId, pending);
      }
      pending.touched = now;
      if (pending.spans.length < this.maxSpans) pending.spans.push(span);
      else if (!pending.truncated) {
        pending.truncated = true;
        this.log.warn(`[${ADAPTER_NAME}] trace ${span.traceId} exceeds ${this.maxSpans} spans; dropping the rest`);
      }
    }
    const ready: OtelSpan[][] = [];
    for (const traceId of completed) {
      const done = this.traces.get(traceId);
      if (done) {
        this.traces.delete(traceId);
        ready.push(done.spans);
      }
    }
    this.submit(ready);
  }

  private drain(idleOnly: boolean): void {
    const cutoff = Date.now() - this.idleTimeoutMs;
    const ready: OtelSpan[][] = [];
    for (const [traceId, pending] of [...this.traces]) {
      if (idleOnly && pending.touched > cutoff) continue;
      this.traces.delete(traceId);
      ready.push(pending.spans);
    }
    this.submit(ready);
  }

  /**
   * Map traces that became ready together as one batch: the mapper orders them
   * by time, so a later turn that re-sends history never goes first.
   */
  private submit(traces: OtelSpan[][]): void {
    const spans = traces.flat();
    if (!spans.length) return;
    const task = new Promise<void>((resolve) => {
      setTimeout(() => {
        this.adapter
          .ingestSpans(spans)
          .catch((error: unknown) => {
            // ingestSpans is best-effort already; belt and braces.
            this.log.warn(`[${ADAPTER_NAME}] ingesting spans failed: ${describe(error)}`);
          })
          .finally(resolve);
      }, 0);
    });
    this.tasks.add(task);
    void task.then(() => this.tasks.delete(task));
  }

  /** Map every buffered trace now and wait (up to `timeoutMs`) for delivery. `false` when something was still in flight at the deadline. */
  async flush(timeoutMs = 30_000): Promise<boolean> {
    this.drain(false);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<false>((resolve) => {
      timer = setTimeout(() => resolve(false), timeoutMs);
    });
    try {
      const done = (async () => {
        await Promise.all([...this.tasks]);
        await this.adapter.flush();
        return true as const;
      })();
      return await Promise.race([done, deadline]);
    } catch (error) {
      this.log.warn(`[${ADAPTER_NAME}] flush did not complete: ${describe(error)}`);
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  /** Flush, then close the adapter. Idempotent. */
  async shutdown(timeoutMs = 30_000): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.sweep);
    await this.flush(timeoutMs);
    try {
      await this.adapter.close();
    } catch (error) {
      this.log.warn(`[${ADAPTER_NAME}] closing the adapter failed: ${describe(error)}`);
    }
  }
}

/**
 * An OpenTelemetry JS `SpanProcessor` that ingests GenAI spans into Agent Memory. Add it
 * to your tracer provider beside any exporter. Only spans carrying GenAI /
 * OpenInference / ADK / identity attributes are buffered; a trace is mapped
 * when its local root span ends. Identity attributes present when a span
 * starts are kept from the start, so a trace mapped before its root ends
 * (`idleTimeoutMs`) still lands in the right conversation. `forceFlush` and
 * `shutdown` drain deliveries; `shutdown` also closes the adapter. Never
 * throws into the app.
 */
export class AceSpanProcessor {
  readonly adapter: OtelAdapter;
  private readonly pipeline: SpanPipeline;

  constructor(adapter: OtelAdapter, opts: SpanProcessorOptions = {}) {
    this.adapter = adapter;
    this.pipeline = new SpanPipeline(adapter, opts);
  }

  private ended = 0;

  onStart(span: ReadableSpanLike, _parentContext?: unknown): void {
    try {
      const attributes = span.attributes ?? {};
      const identity = Object.fromEntries(IDENTITY_KEYS.filter((k) => Object.hasOwn(attributes, k)).map((k) => [k, attributes[k]]));
      if (Object.keys(identity).length) {
        this.pipeline.add([{ ...fromReadableSpan(span), attributes: identity, events: [], isRoot: false }]);
      }
    } catch {
      // Never into the app.
    }
  }

  onEnd(span: ReadableSpanLike): void {
    try {
      const parent = span.parentSpanContext;
      const root = !(parent?.spanId ?? span.parentSpanId) || Boolean(parent?.isRemote);
      const completed = root ? [span.spanContext().traceId.toLowerCase()] : [];
      if (
        isRelevant(
          span.attributes ?? {},
          (span.events ?? []).map((e) => e.name),
        )
      ) {
        this.pipeline.add([{ ...fromReadableSpan(span), endOrder: this.ended++ }], completed);
      } else if (root) {
        this.pipeline.add([], completed);
      }
    } catch {
      // Not a span, or a malformed one: skipped.
    }
  }

  async forceFlush(): Promise<void> {
    try {
      await this.pipeline.flush();
    } catch {
      // Never into the app.
    }
  }

  async shutdown(): Promise<void> {
    try {
      await this.pipeline.shutdown();
    } catch {
      // Never into the app.
    }
  }
}
