// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

package io.github.dsouzaanush.agentmemory.otel;

import io.github.dsouzaanush.agentmemory.IngestionError;
import io.github.dsouzaanush.agentmemory.Json;
import io.github.dsouzaanush.agentmemory.Transport;
import io.opentelemetry.api.common.AttributeKey;
import io.opentelemetry.api.common.Attributes;
import io.opentelemetry.api.common.AttributesBuilder;
import io.opentelemetry.api.trace.Span;
import io.opentelemetry.api.trace.SpanKind;
import io.opentelemetry.api.trace.StatusCode;
import io.opentelemetry.context.Scope;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.net.URI;
import java.net.URLDecoder;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.Flow;
import java.util.function.Function;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/** A {@link Transport} that wraps each Agent Memory request in a GenAI span. */
final class TracingTransport implements Transport {
  private static final String CONTEXT_PATH = "/api/v1/agentic/context";
  private static final String MEMORY_PATH = "/api/v1/agentic/memory";
  private static final Pattern ENTRIES_PATH = Pattern.compile("/api/v1/agentic/conversations/([^/]+)/entries$");
  private static final String RECORDS = "gen_ai.memory.records";
  private static final String RECORD_COUNT = "gen_ai.memory.record.count";

  private final Transport delegate;

  TracingTransport(Transport delegate) {
    this.delegate = delegate;
  }

  /** What one request records before it runs, and how its response is read. */
  private record Plan(
      String operation,
      SpanKind kind,
      Map<String, Object> attributes,
      String ownerId,
      String query,
      List<Map<String, Object>> records,
      Function<Object, List<Map<String, Object>>> result) {}

  @Override
  public HttpResponse<String> send(HttpRequest request) throws IOException, InterruptedException {
    AgentMemoryInstrumentor.Settings settings = AgentMemoryInstrumentor.active();
    if (settings == null) return delegate.send(request);
    Plan plan;
    Span span;
    try {
      plan = plan(request);
      span = plan == null ? null : settings.tracer().spanBuilder(plan.operation()).setSpanKind(plan.kind()).setAllAttributes(attributes(request, plan, settings)).startSpan();
    } catch (RuntimeException e) {
      span = null; // an unreadable request or a broken tracer runs the call untraced
      plan = null;
    }
    // Sent once, outside the catch above: a transport failure must not replay a write.
    return span == null ? delegate.send(request) : traced(span, plan, settings, request);
  }

  private HttpResponse<String> traced(Span span, Plan plan, AgentMemoryInstrumentor.Settings settings, HttpRequest request)
      throws IOException, InterruptedException {
    HttpResponse<String> response;
    Scope scope = makeCurrent(span);
    try {
      response = delegate.send(request);
    } catch (IOException | InterruptedException | RuntimeException | Error e) {
      safely(() -> fail(span, e.getClass().getSimpleName(), e));
      safely(span::end);
      throw e;
    } finally {
      safely(scope::close);
    }
    int status = response.statusCode();
    if (status < 200 || status >= 300) {
      safely(() -> fail(span, String.valueOf(status), new IngestionError(status, response.body())));
    } else if (plan.result() != null) {
      safely(() -> finish(span, plan, settings, response.body()));
    }
    safely(span::end);
    return response;
  }

  private static Scope makeCurrent(Span span) {
    try {
      return span.makeCurrent();
    } catch (RuntimeException e) {
      return Scope.noop();
    }
  }

  private static void finish(Span span, Plan plan, AgentMemoryInstrumentor.Settings settings, String body) {
    List<Map<String, Object>> records = plan.result().apply(parse(body));
    span.setAttribute(RECORD_COUNT, records.size());
    if (settings.captureContent() && !records.isEmpty()) span.setAttribute(RECORDS, Json.write(records));
  }

  private static void fail(Span span, String errorType, Throwable error) {
    span.setAttribute("error.type", errorType);
    span.recordException(error);
    span.setStatus(StatusCode.ERROR, String.valueOf(error.getMessage()));
  }

  private static void safely(Runnable call) {
    try {
      call.run();
    } catch (RuntimeException e) {
      // Telemetry is best-effort.
    }
  }

  private static Attributes attributes(HttpRequest request, Plan plan, AgentMemoryInstrumentor.Settings settings) {
    AttributesBuilder out = Attributes.builder();
    out.put("gen_ai.operation.name", plan.operation());
    out.put("gen_ai.provider.name", AgentMemoryInstrumentor.AGENT_MEMORY_PROVIDER);
    plan.attributes().forEach((k, v) -> {
      if (v instanceof Number n) out.put(AttributeKey.longKey(k), n.longValue());
      else out.put(k, String.valueOf(v));
    });
    if (plan.kind() == SpanKind.CLIENT) {
      URI uri = request.uri();
      if (uri.getHost() != null) {
        out.put("server.address", uri.getHost());
        out.put(AttributeKey.longKey("server.port"), uri.getPort() > 0 ? uri.getPort() : "http".equals(uri.getScheme()) ? 80 : 443);
      }
    }
    if (settings.recordOwnerId() && nonEmpty(plan.ownerId())) out.put("user.id", plan.ownerId());
    if (settings.captureContent() && nonEmpty(plan.query())) out.put("gen_ai.retrieval.query.text", plan.query());
    if (settings.captureContent() && !plan.records().isEmpty()) out.put(RECORDS, Json.write(plan.records()));
    return out.build();
  }

  // ── Plans: the request tells which call it is (the Python planners read the call's arguments) ──

  /** The span for {@code request}, or null for a request Python doesn't trace. */
  private static Plan plan(HttpRequest request) {
    String path = request.uri().getRawPath();
    String method = request.method();
    if (method.equals("POST") && path.endsWith(CONTEXT_PATH)) {
      Map<String, Object> body = map(parse(body(request)));
      return body.get("context_pack") != null ? contextPack(body) : context(request, body);
    }
    if (path.endsWith(MEMORY_PATH) && method.equals("GET")) {
      Map<String, Object> attrs = memory(header(request, "x-sfdc-dataspace"));
      ids(attrs, header(request, "agent_id"), null);
      return new Plan("search_memory", SpanKind.CLIENT, attrs, query(request, "profile_id"), null, List.of(), TracingTransport::memoryRecords);
    }
    if (path.endsWith(MEMORY_PATH) && method.equals("DELETE")) {
      List<Object> ids = list(map(parse(body(request))).get("memories"));
      Map<String, Object> attrs = memory(null);
      ids(attrs, header(request, "agent_id"), null);
      attrs.put(RECORD_COUNT, ids.size());
      if (ids.size() == 1 && map(ids.get(0)).get("memoryId") instanceof String id) attrs.put("gen_ai.memory.record.id", id);
      return new Plan("delete_memory", SpanKind.CLIENT, attrs, query(request, "profile_id"), null, List.of(), null);
    }
    Matcher entries = ENTRIES_PATH.matcher(path);
    if (method.equals("POST") && entries.find()) {
      List<Object> sent = list(map(parse(body(request))).get("entries"));
      Map<String, Object> attrs = memory(header(request, "dataspace"));
      ids(attrs, header(request, "agent_id"), URLDecoder.decode(entries.group(1), StandardCharsets.UTF_8));
      attrs.put(RECORD_COUNT, sent.size());
      List<Map<String, Object>> records = new ArrayList<>();
      for (Object item : sent) {
        if (!(item instanceof Map<?, ?>)) continue;
        Map<String, Object> e = map(item);
        Map<String, Object> record = new LinkedHashMap<>();
        if (nonEmpty(e.get("id"))) record.put("id", e.get("id"));
        record.put("content", e.get("content"));
        Map<String, Object> metadata = new LinkedHashMap<>();
        for (String key : List.of("type", "role", "category")) {
          if (e.get(key) != null) metadata.put(key, e.get(key));
        }
        record.put("metadata", metadata);
        records.add(record);
      }
      return new Plan("upsert_memory", SpanKind.CLIENT, attrs, header(request, "owner_id"), null, records, null);
    }
    return null;
  }

  private static Plan context(HttpRequest request, Map<String, Object> body) {
    Map<String, Object> attrs = memory(header(request, "ctx-dataspace-ds_name"));
    ids(attrs, body.get("agent_id"), body.get("conversation_id"));
    return new Plan("search_memory", SpanKind.CLIENT, attrs, string(body.get("owner_id")), null, List.of(), TracingTransport::contextRecords);
  }

  private static Plan contextPack(Map<String, Object> body) {
    Map<String, Object> attrs = new LinkedHashMap<>();
    ids(attrs, body.get("agent_id"), body.get("conversation_id"));
    if (body.get("context_pack") instanceof String pack) attrs.put("gen_ai.data_source.id", pack);
    String query = map(body.get("params")).get("query") instanceof String q ? q : null;
    return new Plan("retrieval", SpanKind.INTERNAL, attrs, string(body.get("owner_id")), query, List.of(), null);
  }

  private static List<Map<String, Object>> contextRecords(Object response) {
    List<Map<String, Object>> records = new ArrayList<>();
    for (Object item : list(map(response).get("userContext"))) {
      if (!(item instanceof Map<?, ?>)) continue;
      Map<String, Object> e = map(item);
      Map<String, Object> metadata = new LinkedHashMap<>();
      metadata.put("source_type", e.get("sourceType"));
      Map<String, Object> record = new LinkedHashMap<>();
      record.put("content", e.get("entry"));
      record.put("metadata", metadata);
      records.add(record);
    }
    return records;
  }

  private static List<Map<String, Object>> memoryRecords(Object response) {
    List<Map<String, Object>> records = new ArrayList<>();
    for (Object item : list(map(response).get("memories"))) {
      if (!(item instanceof Map<?, ?>)) continue;
      Map<String, Object> m = map(item);
      Map<String, Object> record = new LinkedHashMap<>();
      record.put("id", m.get("memoryId"));
      record.put("content", m.get("content"));
      if (m.get("metadata") instanceof Map<?, ?> metadata && !metadata.isEmpty()) record.put("metadata", metadata);
      records.add(record);
    }
    return records;
  }

  private static Map<String, Object> memory(String dataspace) {
    Map<String, Object> attrs = new LinkedHashMap<>();
    if (dataspace != null) attrs.put("gen_ai.memory.store.id", dataspace);
    return attrs;
  }

  private static void ids(Map<String, Object> attrs, Object agentId, Object conversationId) {
    if (nonEmpty(agentId)) attrs.put("gen_ai.agent.id", agentId);
    if (nonEmpty(conversationId)) attrs.put("gen_ai.conversation.id", conversationId);
  }

  private static boolean nonEmpty(Object value) {
    return value instanceof String s && !s.isEmpty();
  }

  private static String string(Object value) {
    return value instanceof String s ? s : null;
  }

  private static String header(HttpRequest request, String name) {
    return request.headers().firstValue(name).orElse(null);
  }

  private static String query(HttpRequest request, String name) {
    String raw = request.uri().getRawQuery();
    if (raw == null) return null;
    for (String pair : raw.split("&")) {
      int eq = pair.indexOf('=');
      if (eq > 0 && URLDecoder.decode(pair.substring(0, eq), StandardCharsets.UTF_8).equals(name)) {
        return URLDecoder.decode(pair.substring(eq + 1), StandardCharsets.UTF_8);
      }
    }
    return null;
  }

  @SuppressWarnings("unchecked")
  private static Map<String, Object> map(Object value) {
    return value instanceof Map<?, ?> m ? (Map<String, Object>) m : Map.of();
  }

  @SuppressWarnings("unchecked")
  private static List<Object> list(Object value) {
    return value instanceof List<?> l ? (List<Object>) l : List.of();
  }

  private static Object parse(String text) {
    if (text == null || text.isBlank()) return null;
    try {
      return Json.MAPPER.readValue(text, Object.class);
    } catch (IOException e) {
      return null;
    }
  }

  /** The request body, if its publisher hands it over synchronously (the SDK's string bodies do). */
  private static String body(HttpRequest request) {
    Optional<HttpRequest.BodyPublisher> publisher = request.bodyPublisher();
    if (publisher.isEmpty() || publisher.get().contentLength() == 0) return null;
    ByteArrayOutputStream out = new ByteArrayOutputStream();
    CompletableFuture<Boolean> done = new CompletableFuture<>();
    publisher.get().subscribe(
        new Flow.Subscriber<ByteBuffer>() {
          @Override
          public void onSubscribe(Flow.Subscription subscription) {
            subscription.request(Long.MAX_VALUE);
          }

          @Override
          public void onNext(ByteBuffer item) {
            byte[] bytes = new byte[item.remaining()];
            item.get(bytes);
            out.write(bytes, 0, bytes.length);
          }

          @Override
          public void onError(Throwable error) {
            done.complete(false);
          }

          @Override
          public void onComplete() {
            done.complete(true);
          }
        });
    return Boolean.TRUE.equals(done.getNow(false)) ? out.toString(StandardCharsets.UTF_8) : null;
  }
}
