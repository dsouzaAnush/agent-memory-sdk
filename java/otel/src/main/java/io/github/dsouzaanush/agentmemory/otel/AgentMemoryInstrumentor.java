// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

package io.github.dsouzaanush.agentmemory.otel;

import io.github.dsouzaanush.agentmemory.Transport;
import io.opentelemetry.api.GlobalOpenTelemetry;
import io.opentelemetry.api.trace.Tracer;
import io.opentelemetry.api.trace.TracerProvider;
import java.util.Locale;
import java.util.Map;
import java.util.Objects;

/**
 * Agent Memory to OpenTelemetry: one span per Agent Memory call, in the
 * OpenTelemetry GenAI memory and retrieval conventions, so any OTLP backend shows
 * memory reads and writes inside the agent's own traces.
 *
 * <pre>{@code
 * AdapterOptions opts = AdapterOptions.builder("support-bot")
 *     .transport(AgentMemoryInstrumentor.transport())
 *     .build();
 * new AgentMemoryInstrumentor().instrument(); // global tracer provider, or Options.tracerProvider(...)
 * }</pre>
 *
 * <p>Java can't patch {@code ContextClient}'s methods the way Python does, so the
 * spans come from {@link #transport(Transport)}: wire it into
 * {@code AdapterOptions}, {@code ContextClient.Builder} or
 * {@code AgentContextClient.Builder} once. It traces only while an instrumentor
 * is instrumented, and the lifecycle is global like Python's: any instance's
 * {@link #uninstrument()} stops it, and instrumenting again replaces the previous
 * settings.
 *
 * <table>
 *   <caption>Spans</caption>
 *   <tr><th>Call</th><th>{@code gen_ai.operation.name}</th><th>Kind</th></tr>
 *   <tr><td>{@code getContext}</td><td>{@code search_memory}</td><td>CLIENT</td></tr>
 *   <tr><td>{@code listMemory}</td><td>{@code search_memory}</td><td>CLIENT</td></tr>
 *   <tr><td>{@code deleteMemory}</td><td>{@code delete_memory}</td><td>CLIENT</td></tr>
 *   <tr><td>{@code addEntries}</td><td>{@code upsert_memory}</td><td>CLIENT</td></tr>
 *   <tr><td>{@code getContextPack}</td><td>{@code retrieval}</td><td>INTERNAL</td></tr>
 * </table>
 *
 * <p>One span per HTTP request: a retried call, a 401 re-auth or each page of
 * {@code listMemory} is its own span. Spans are current while the request runs,
 * so HTTP client spans nest under them. Content (queries, memory text, ingested
 * messages) is off by default, as the conventions require: set
 * {@link Options.Builder#captureContent(boolean)}, or
 * {@value #CAPTURE_CONTENT_ENV} to {@code SPAN_ONLY} or {@code SPAN_AND_EVENT}.
 * {@code user.id} is recorded only with {@link Options.Builder#recordOwnerId(boolean)}.
 * A failing tracer never fails the call.
 */
public final class AgentMemoryInstrumentor {
  /** {@code gen_ai.provider.name} on every span. */
  public static final String AGENT_MEMORY_PROVIDER = "salesforce.agent_memory";

  /** The env var the OpenTelemetry GenAI conventions name for content capture. */
  public static final String CAPTURE_CONTENT_ENV = "OTEL_INSTRUMENTATION_GENAI_CAPTURE_CONTENT";

  /** The tracer name (Python and TypeScript use the same). */
  public static final String INSTRUMENTATION_NAME = "agentic_context_otel";

  /** What instrumented transports record with; null when not instrumented. */
  record Settings(Tracer tracer, boolean captureContent, boolean recordOwnerId) {}

  private static volatile Settings active;

  /** Whether {@value #CAPTURE_CONTENT_ENV} puts content on spans. */
  public static boolean captureContentFromEnv() {
    return captureContentFromEnv(System.getenv());
  }

  /** Whether {@value #CAPTURE_CONTENT_ENV} in {@code env} puts content on spans. */
  public static boolean captureContentFromEnv(Map<String, String> env) {
    String value = env.getOrDefault(CAPTURE_CONTENT_ENV, "").strip().toUpperCase(Locale.ROOT);
    return value.equals("SPAN_ONLY") || value.equals("SPAN_AND_EVENT");
  }

  /** {@code delegate}, traced while an instrumentor is instrumented. */
  public static Transport transport(Transport delegate) {
    return new TracingTransport(Objects.requireNonNull(delegate, "delegate"));
  }

  /** The SDK's default transport, traced while an instrumentor is instrumented. */
  public static Transport transport() {
    return transport(Transport.defaultTransport());
  }

  static Settings active() {
    return active;
  }

  /** Whether Agent Memory calls are being traced. */
  public boolean isInstrumented() {
    return active != null;
  }

  /** Start tracing on the global tracer provider, content per {@value #CAPTURE_CONTENT_ENV}. */
  public void instrument() {
    instrument(Options.builder().build());
  }

  /** Start tracing; replaces any previous instrumentation. */
  public void instrument(Options options) {
    TracerProvider provider = options.tracerProvider == null ? GlobalOpenTelemetry.getTracerProvider() : options.tracerProvider;
    boolean capture = options.captureContent == null ? captureContentFromEnv() : options.captureContent;
    active = new Settings(provider.get(INSTRUMENTATION_NAME), capture, options.recordOwnerId);
  }

  /** Stop tracing. */
  public void uninstrument() {
    active = null;
  }

  /** Python's {@code instrument()} keyword arguments. */
  public static final class Options {
    final TracerProvider tracerProvider;
    final Boolean captureContent;
    final boolean recordOwnerId;

    private Options(Builder b) {
      this.tracerProvider = b.tracerProvider;
      this.captureContent = b.captureContent;
      this.recordOwnerId = b.recordOwnerId;
    }

    public static Builder builder() {
      return new Builder();
    }

    /** Builder for {@link Options}. */
    public static final class Builder {
      private TracerProvider tracerProvider;
      private Boolean captureContent;
      private boolean recordOwnerId;

      private Builder() {}

      /** Where spans go. Default: {@code GlobalOpenTelemetry.getTracerProvider()}. */
      public Builder tracerProvider(TracerProvider value) {
        tracerProvider = Objects.requireNonNull(value, "tracerProvider");
        return this;
      }

      /**
       * Record queries, memory text and ingested messages ({@code gen_ai.memory.records},
       * {@code gen_ai.retrieval.query.text}). Default: {@link #captureContentFromEnv()}.
       */
      public Builder captureContent(boolean value) {
        captureContent = value;
        return this;
      }

      /** Record the end user's id as {@code user.id}. Default false. */
      public Builder recordOwnerId(boolean value) {
        recordOwnerId = value;
        return this;
      }

      public Options build() {
        return new Options(this);
      }
    }
  }
}
