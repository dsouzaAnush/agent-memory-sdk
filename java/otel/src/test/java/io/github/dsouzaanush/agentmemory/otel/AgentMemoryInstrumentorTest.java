// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

package io.github.dsouzaanush.agentmemory.otel;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

import io.github.dsouzaanush.agentmemory.Caller;
import io.github.dsouzaanush.agentmemory.ContextClient;
import io.github.dsouzaanush.agentmemory.FakeContextService;
import io.github.dsouzaanush.agentmemory.FakeContextService.Reply;
import io.github.dsouzaanush.agentmemory.IngestionError;
import io.github.dsouzaanush.agentmemory.Json;
import io.github.dsouzaanush.agentmemory.ParityTest;
import io.github.dsouzaanush.agentmemory.api.AddEntriesRequest;
import io.github.dsouzaanush.agentmemory.api.ContextPackRequest;
import io.github.dsouzaanush.agentmemory.api.ContextResponse;
import io.github.dsouzaanush.agentmemory.api.Entry;
import io.opentelemetry.api.common.AttributeKey;
import io.opentelemetry.api.common.Attributes;
import io.opentelemetry.api.trace.Span;
import io.opentelemetry.api.trace.SpanKind;
import io.opentelemetry.api.trace.StatusCode;
import io.opentelemetry.api.trace.TracerProvider;
import io.opentelemetry.context.Scope;
import io.opentelemetry.sdk.testing.exporter.InMemorySpanExporter;
import io.opentelemetry.sdk.trace.SdkTracerProvider;
import io.opentelemetry.sdk.trace.data.EventData;
import io.opentelemetry.sdk.trace.data.SpanData;
import io.opentelemetry.sdk.trace.export.SimpleSpanProcessor;
import java.util.List;
import java.util.Map;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;

/** Mirrors adapters/otel/tests/test_instrumentor.py on a real OTel SDK tracer provider. */
class AgentMemoryInstrumentorTest {
  private static final String HOST = "beacon.c360a.salesforce.com";

  private final FakeContextService beacon = new FakeContextService();
  private final InMemorySpanExporter exporter = InMemorySpanExporter.create();
  private final SdkTracerProvider provider = SdkTracerProvider.builder().addSpanProcessor(SimpleSpanProcessor.create(exporter)).build();
  private final AgentMemoryInstrumentor instrumentor = new AgentMemoryInstrumentor();
  private final ContextClient client =
      ContextClient.builder()
          .token("t")
          .baseUrl(FakeContextService.BASE_URL)
          .dataspace("ds1")
          .transport(AgentMemoryInstrumentor.transport(beacon))
          .build();
  private final Caller caller = new Caller("alice", "bot");

  @AfterEach
  void tearDown() {
    instrumentor.uninstrument();
    provider.close();
  }

  private void instrument(boolean captureContent, boolean recordOwnerId) {
    instrumentor.instrument(
        AgentMemoryInstrumentor.Options.builder().tracerProvider(provider).captureContent(captureContent).recordOwnerId(recordOwnerId).build());
  }

  private SpanData only() {
    List<SpanData> spans = exporter.getFinishedSpanItems();
    assertEquals(1, spans.size(), spans.toString());
    return spans.get(0);
  }

  private static Object json(SpanData span) {
    return Json.read(span.getAttributes().get(AttributeKey.stringKey("gen_ai.memory.records")), Object.class);
  }

  @Test
  void anUntracedRequestThatFailsIsSentOnce() {
    instrument(false, false);
    java.util.concurrent.atomic.AtomicInteger sends = new java.util.concurrent.atomic.AtomicInteger();
    io.github.dsouzaanush.agentmemory.Transport failing = request -> {
      sends.incrementAndGet();
      throw new IllegalStateException("transport down");
    };
    java.net.http.HttpRequest write = java.net.http.HttpRequest.newBuilder(java.net.URI.create(FakeContextService.BASE_URL + "/not-traced"))
        .POST(java.net.http.HttpRequest.BodyPublishers.ofString("{}")).build();
    assertThrows(IllegalStateException.class, () -> AgentMemoryInstrumentor.transport(failing).send(write));
    assertEquals(1, sends.get(), "a failed write is not replayed");
    assertEquals(List.of(), exporter.getFinishedSpanItems());
  }

  @Test
  void parity() {
    assertEquals(List.of(), ParityTest.check("agentic_context_otel"));
  }

  @Test
  void getContextIsASearchMemoryClientSpanWithoutContentByDefault() {
    instrument(false, false);
    beacon.context(Map.of("userContext", List.of(Map.of("entry", "likes tea", "sourceType", "Profile"), Map.of("entry", "in Paris"))));
    client.getContext("conv-1", "alice", "bot", null);

    SpanData span = only();
    assertEquals("search_memory", span.getName());
    assertEquals(SpanKind.CLIENT, span.getKind());
    assertEquals(
        Attributes.builder()
            .put("gen_ai.operation.name", "search_memory")
            .put("gen_ai.provider.name", AgentMemoryInstrumentor.AGENT_MEMORY_PROVIDER)
            .put("gen_ai.memory.store.id", "ds1")
            .put("gen_ai.agent.id", "bot")
            .put("gen_ai.conversation.id", "conv-1")
            .put(AttributeKey.longKey("gen_ai.memory.record.count"), 2L)
            .put("server.address", HOST)
            .put(AttributeKey.longKey("server.port"), 443L)
            .build()
            .asMap(),
        span.getAttributes().asMap());
    assertEquals(StatusCode.UNSET, span.getStatus().getStatusCode());
    assertEquals("agentic_context_otel", span.getInstrumentationScopeInfo().getName());
  }

  @Test
  void contentAndOwnerOnlyWhenAsked() {
    instrument(true, true);
    beacon.context(Map.of("userContext", List.of(Map.of("entry", "likes tea", "sourceType", "Profile"))));
    client.getContext("conv-1", "alice", "bot", null);

    SpanData span = only();
    assertEquals(List.of(Map.of("content", "likes tea", "metadata", Map.of("source_type", "Profile"))), json(span));
    assertEquals("alice", span.getAttributes().get(AttributeKey.stringKey("user.id")));
  }

  @Test
  void memoryListingAndDeletes() {
    instrument(true, false);
    beacon.on("GET", "/api/v1/agentic/memory", c -> Reply.json(200, Map.of("memories", List.of(Map.of("memoryId", "m1", "content", "a")))));
    beacon.on("DELETE", "/api/v1/agentic/memory", c -> Reply.json(200, Map.of("statusCode", "deleted")));
    client.listMemory(caller, null);
    client.deleteMemory(caller, List.of("m1"), null);

    List<SpanData> spans = exporter.getFinishedSpanItems();
    SpanData listing = spans.get(0);
    SpanData delete = spans.get(1);
    assertEquals("search_memory", listing.getName());
    assertEquals(1L, listing.getAttributes().get(AttributeKey.longKey("gen_ai.memory.record.count")));
    assertEquals("ds1", listing.getAttributes().get(AttributeKey.stringKey("gen_ai.memory.store.id")));
    assertEquals(List.of(Map.of("id", "m1", "content", "a")), json(listing));
    assertEquals("delete_memory", delete.getName());
    assertEquals("m1", delete.getAttributes().get(AttributeKey.stringKey("gen_ai.memory.record.id")));
    assertEquals(1L, delete.getAttributes().get(AttributeKey.longKey("gen_ai.memory.record.count")));
  }

  @Test
  void addEntriesIsUpsertMemory() {
    instrument(true, false);
    client.addEntries(caller, "conv-1", new AddEntriesRequest("s1", null, List.of(entry("alice", "user_message", "hi"), entry("bot", "agent_response", "hello"))));

    SpanData span = only();
    assertEquals("upsert_memory", span.getName());
    assertEquals("conv-1", span.getAttributes().get(AttributeKey.stringKey("gen_ai.conversation.id")));
    assertEquals("bot", span.getAttributes().get(AttributeKey.stringKey("gen_ai.agent.id")));
    assertEquals(2L, span.getAttributes().get(AttributeKey.longKey("gen_ai.memory.record.count")));
    assertEquals(
        List.of(
            Map.of("content", "hi", "metadata", Map.of("type", "user_message")),
            Map.of("content", "hello", "metadata", Map.of("type", "agent_response"))),
        json(span));
  }

  @Test
  void addEntriesRecordsNoContentByDefault() {
    instrument(false, false);
    client.addEntries(caller, "conv-1", new AddEntriesRequest("s1", null, List.of(entry("alice", null, "hi"))));

    SpanData span = only();
    assertEquals("upsert_memory", span.getName());
    assertNull(span.getAttributes().get(AttributeKey.stringKey("gen_ai.memory.records")));
  }

  @Test
  void contextPackIsAnInternalRetrievalSpan() {
    instrument(true, false);
    client.getContextPack(new ContextPackRequest("conv-1", "alice", null, "bot", "OrderHistory", Map.of("query", "last order"), null), null);

    SpanData span = only();
    assertEquals("retrieval", span.getName());
    assertEquals(SpanKind.INTERNAL, span.getKind());
    assertEquals("OrderHistory", span.getAttributes().get(AttributeKey.stringKey("gen_ai.data_source.id")));
    assertEquals("last order", span.getAttributes().get(AttributeKey.stringKey("gen_ai.retrieval.query.text")));
    assertNull(span.getAttributes().get(AttributeKey.stringKey("server.address")));
  }

  @Test
  void failureIsAnErrorSpanWithTheStatusAndTheCallStillThrows() {
    instrument(false, false);
    beacon.on("POST", "/api/v1/agentic/context", c -> Reply.json(404, Map.of("error", "nope")));
    assertThrows(IngestionError.class, () -> client.getContext("conv-1", "alice", "bot", null));

    SpanData span = only();
    assertEquals(StatusCode.ERROR, span.getStatus().getStatusCode());
    assertEquals("404", span.getAttributes().get(AttributeKey.stringKey("error.type")));
    assertEquals(List.of("exception"), span.getEvents().stream().map(EventData::getName).toList());
  }

  @Test
  void nestsUnderTheCurrentSpan() {
    instrument(false, false);
    Span parent = provider.get("app").spanBuilder("invoke_agent bot").startSpan();
    Scope scope = parent.makeCurrent();
    try {
      client.getContext("conv-1", "alice", "bot", null);
    } finally {
      scope.close();
      parent.end();
    }

    List<SpanData> spans = exporter.getFinishedSpanItems();
    assertEquals(parent.getSpanContext().getSpanId(), spans.get(0).getParentSpanId());
  }

  @Test
  void uninstrumentStopsTracing() {
    instrument(false, false);
    assertTrue(instrumentor.isInstrumented());
    new AgentMemoryInstrumentor().uninstrument();
    assertFalse(instrumentor.isInstrumented());
    client.getContext("conv-1", "alice", "bot", null);
    assertEquals(List.of(), exporter.getFinishedSpanItems());
  }

  @Test
  void otherCallsAreNotTraced() {
    instrument(false, false);
    client.getContextPackList("bot");
    assertEquals(List.of(), exporter.getFinishedSpanItems());
  }

  @Test
  void aBrokenTracerNeverFailsTheCall() {
    io.opentelemetry.api.trace.Tracer tracer =
        (io.opentelemetry.api.trace.Tracer)
            java.lang.reflect.Proxy.newProxyInstance(
                TracerProvider.class.getClassLoader(),
                new Class<?>[] {io.opentelemetry.api.trace.Tracer.class},
                (proxy, method, args) -> {
                  throw new IllegalStateException("tracer down");
                });
    instrumentor.instrument(AgentMemoryInstrumentor.Options.builder().tracerProvider(new FixedProvider(tracer)).build());
    beacon.context(Map.of("userContext", List.of(Map.of("entry", "x"))));
    ContextResponse response = client.getContext("conv-1", "alice", "bot", null);
    assertEquals("x", response.userContext().get(0).entry());
  }

  @Test
  void captureContentEnv() {
    String env = AgentMemoryInstrumentor.CAPTURE_CONTENT_ENV;
    assertFalse(AgentMemoryInstrumentor.captureContentFromEnv(Map.of()));
    assertTrue(AgentMemoryInstrumentor.captureContentFromEnv(Map.of(env, "span_only")));
    assertTrue(AgentMemoryInstrumentor.captureContentFromEnv(Map.of(env, " SPAN_AND_EVENT ")));
    assertFalse(AgentMemoryInstrumentor.captureContentFromEnv(Map.of(env, "EVENT_ONLY")));
    assertFalse(AgentMemoryInstrumentor.captureContentFromEnv(Map.of(env, "yes")));
  }

  private record FixedProvider(io.opentelemetry.api.trace.Tracer tracer) implements TracerProvider {
    @Override
    public io.opentelemetry.api.trace.Tracer get(String name) {
      return tracer;
    }

    @Override
    public io.opentelemetry.api.trace.Tracer get(String name, String version) {
      return tracer;
    }
  }

  private static Entry entry(String participant, String type, String content) {
    return new Entry(null, participant, type, null, null, null, null, content, null, null, null);
  }
}
