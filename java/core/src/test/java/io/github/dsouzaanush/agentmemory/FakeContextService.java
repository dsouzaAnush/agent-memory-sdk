// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

package io.github.dsouzaanush.agentmemory;

import java.io.IOException;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpHeaders;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.security.KeyPairGenerator;
import java.security.NoSuchAlgorithmException;
import java.util.ArrayList;
import java.util.Base64;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.Flow;
import java.util.function.Function;
import java.util.function.Predicate;
import javax.net.ssl.SSLSession;

/**
 * An in-memory Context Service and Salesforce token endpoints behind a
 * {@link Transport}: no network. Records every request; answers the two-leg
 * token exchange, the lifecycle writes, context and pack reads, the pack list
 * and the system prompt, each overridable with {@link #on}. Thread-safe.
 */
public final class FakeContextService implements Transport {
  public static final String LOGIN_HOST = "login.salesforce.com";
  public static final String INSTANCE_URL = "https://acme.my.salesforce.com";
  public static final String BASE_URL = "https://beacon.c360a.salesforce.com";
  public static final String ORG_ID = "00D000000000001AAA";
  public static final String USER_ID = "005000000000001AAA";

  /** One recorded request. {@code body} is the parsed JSON (or form) body, or null. */
  public record Call(String method, URI uri, HttpHeaders headers, String rawBody) {
    public String path() {
      return uri.getRawPath();
    }

    public String query(String name) {
      String raw = uri.getRawQuery();
      if (raw == null) return null;
      for (String pair : raw.split("&")) {
        int eq = pair.indexOf('=');
        String key = java.net.URLDecoder.decode(eq < 0 ? pair : pair.substring(0, eq), StandardCharsets.UTF_8);
        if (key.equals(name)) return eq < 0 ? "" : java.net.URLDecoder.decode(pair.substring(eq + 1), StandardCharsets.UTF_8);
      }
      return null;
    }

    public String header(String name) {
      return headers.firstValue(name).orElse(null);
    }

    public Map<String, Object> json() {
      return rawBody == null || rawBody.isEmpty() ? Map.of() : Json.toMap(Json.read(rawBody, Object.class));
    }
  }

  /** A canned answer. */
  public record Reply(int status, String body, Map<String, String> headers) {
    public static Reply json(int status, Object body) {
      return new Reply(status, Json.write(body), Map.of("content-type", "application/json"));
    }

    public static Reply status(int status) {
      return new Reply(status, "", Map.of());
    }
  }

  private record Route(String method, Predicate<String> path, Function<Call, Reply> handler, int[] uses) {}

  private final List<Call> calls = new CopyOnWriteArrayList<>();
  private final List<Route> routes = new CopyOnWriteArrayList<>();
  private volatile Map<String, Object> context = Map.of("userContext", List.of());
  private volatile List<Map<String, Object>> packs = List.of();
  private volatile Function<Call, Reply> pack = call -> Reply.json(200, Map.of("userContext", List.of(Map.of("entry", "pack data"))));

  /** Answer {@code method path...} (a path prefix) with {@code handler}, {@code times} times (0: always), before the defaults. */
  public FakeContextService on(String method, String pathPrefix, int times, Function<Call, Reply> handler) {
    routes.add(0, new Route(method, p -> p.startsWith(pathPrefix), handler, new int[] {times}));
    return this;
  }

  public FakeContextService on(String method, String pathPrefix, Function<Call, Reply> handler) {
    return on(method, pathPrefix, 0, handler);
  }

  /** What the context read answers. */
  public FakeContextService context(Map<String, Object> payload) {
    this.context = payload;
    return this;
  }

  /** The agent's pack list. */
  public FakeContextService packs(List<Map<String, Object>> list) {
    this.packs = list;
    return this;
  }

  /** What a pack read answers. */
  public FakeContextService pack(Function<Call, Reply> handler) {
    this.pack = handler;
    return this;
  }

  public List<Call> calls() {
    return new ArrayList<>(calls);
  }

  /** Requests to the Context Service (not the token endpoints). */
  public List<Call> beaconCalls() {
    return calls.stream().filter(c -> c.uri().toString().startsWith(BASE_URL)).toList();
  }

  public List<Call> calls(String method, String pathPrefix) {
    return calls.stream().filter(c -> c.method().equals(method) && c.path().startsWith(pathPrefix)).toList();
  }

  /** Every entry posted to {@code addEntries}, in order. */
  @SuppressWarnings("unchecked")
  public List<Map<String, Object>> entries() {
    List<Map<String, Object>> out = new ArrayList<>();
    for (Call c : calls) {
      if (c.method().equals("POST") && c.path().endsWith("/entries")) {
        out.addAll((List<Map<String, Object>>) c.json().get("entries"));
      }
    }
    return out;
  }

  public void reset() {
    calls.clear();
  }

  @Override
  public HttpResponse<String> send(HttpRequest request) throws IOException {
    Call call = new Call(request.method(), request.uri(), request.headers(), body(request));
    calls.add(call);
    Reply reply = route(call);
    return new Response(request, reply);
  }

  private Reply route(Call call) {
    for (Route route : routes) {
      if (!route.method().equals(call.method()) || !route.path().test(call.path())) continue;
      synchronized (route) {
        if (route.uses()[0] < 0) continue;
        if (route.uses()[0] > 0 && --route.uses()[0] == 0) route.uses()[0] = -1;
      }
      return route.handler().apply(call);
    }
    return defaults(call);
  }

  private Reply defaults(Call call) {
    String url = call.uri().toString();
    String path = call.path();
    if (url.startsWith("https://" + LOGIN_HOST + "/services/oauth2/token")) {
      return Reply.json(
          200,
          Map.of(
              "access_token", "core-token",
              "instance_url", INSTANCE_URL,
              "id", "https://" + LOGIN_HOST + "/id/" + ORG_ID + "/" + USER_ID));
    }
    if (url.startsWith(INSTANCE_URL + "/services/a360/token")) {
      return Reply.json(200, Map.of("access_token", "beacon-token", "instance_url", BASE_URL, "expires_in", 3600));
    }
    if (!url.startsWith(BASE_URL)) return Reply.status(404);
    if (call.method().equals("POST") && path.equals("/api/v1/agentic/context")) {
      return call.json().containsKey("context_pack") ? pack.apply(call) : Reply.json(200, context);
    }
    if (call.method().equals("GET") && path.equals("/api/v1/agentic/runtime-context-packs")) {
      return Reply.json(200, Map.of("contextPacks", packs, "hasMore", false));
    }
    if (call.method().equals("GET") && path.startsWith("/api/v1/agentic/prompts/system/")) return Reply.status(404);
    if (call.method().equals("GET") && path.equals("/api/v1/agentic/conversations")) {
      return Reply.json(200, Map.of("conversations", List.of(Map.of("id", "ses-1", "status", "ACTIVE"))));
    }
    if (call.method().equals("GET") && path.startsWith("/api/v1/agentic/conversations/")) {
      return Reply.json(200, Map.of("conversationId", path.substring(path.lastIndexOf('/') + 1), "sessions", List.of()));
    }
    if (call.method().equals("POST") && path.startsWith("/api/v1/agentic/conversations")) {
      Map<String, Object> body = new LinkedHashMap<>();
      body.put("statusCode", 201);
      return Reply.json(201, body);
    }
    if (path.equals("/api/v1/agentic/memory")) return Reply.json(200, Map.of("memories", List.of()));
    return Reply.status(404);
  }

  private static String body(HttpRequest request) {
    Optional<HttpRequest.BodyPublisher> publisher = request.bodyPublisher();
    if (publisher.isEmpty() || publisher.get().contentLength() == 0) return null;
    StringBuilder out = new StringBuilder();
    java.util.concurrent.CountDownLatch done = new java.util.concurrent.CountDownLatch(1);
    publisher.get().subscribe(new Flow.Subscriber<ByteBuffer>() {
      @Override
      public void onSubscribe(Flow.Subscription s) {
        s.request(Long.MAX_VALUE);
      }

      @Override
      public void onNext(ByteBuffer item) {
        byte[] bytes = new byte[item.remaining()];
        item.get(bytes);
        out.append(new String(bytes, StandardCharsets.UTF_8));
      }

      @Override
      public void onError(Throwable t) {
        done.countDown();
      }

      @Override
      public void onComplete() {
        done.countDown();
      }
    });
    try {
      done.await();
    } catch (InterruptedException e) {
      Thread.currentThread().interrupt();
    }
    return out.toString();
  }

  /** A {@link ContextAuth} for end user {@code xid} that exchanges against this fake. */
  public ContextAuth contextAuth(String xid) {
    return ContextAuth.builder()
        .privateKey(PRIVATE_KEY)
        .consumerKey("consumer-key")
        .subject("integration@acme.example")
        .loginUrl(LOGIN_HOST)
        .aid("support-bot")
        .xid(xid)
        .transport(this)
        .build();
  }

  /** A throwaway RSA key (PKCS#8 PEM), generated once per test run. */
  public static final String PRIVATE_KEY = pem();

  private static String pem() {
    try {
      KeyPairGenerator generator = KeyPairGenerator.getInstance("RSA");
      generator.initialize(2048);
      byte[] der = generator.generateKeyPair().getPrivate().getEncoded();
      return "-----BEGIN PRIVATE KEY-----\n" + Base64.getMimeEncoder(64, "\n".getBytes(StandardCharsets.US_ASCII)).encodeToString(der)
          + "\n-----END PRIVATE KEY-----\n";
    } catch (NoSuchAlgorithmException e) {
      throw new IllegalStateException(e);
    }
  }

  private static final class Response implements HttpResponse<String> {
    private final HttpRequest request;
    private final Reply reply;

    Response(HttpRequest request, Reply reply) {
      this.request = request;
      this.reply = reply;
    }

    @Override
    public int statusCode() {
      return reply.status();
    }

    @Override
    public HttpRequest request() {
      return request;
    }

    @Override
    public Optional<HttpResponse<String>> previousResponse() {
      return Optional.empty();
    }

    @Override
    public HttpHeaders headers() {
      Map<String, List<String>> map = new LinkedHashMap<>();
      reply.headers().forEach((k, v) -> map.put(k, List.of(v)));
      return HttpHeaders.of(map, (a, b) -> true);
    }

    @Override
    public String body() {
      return reply.body();
    }

    @Override
    public Optional<SSLSession> sslSession() {
      return Optional.empty();
    }

    @Override
    public URI uri() {
      return request.uri();
    }

    @Override
    public HttpClient.Version version() {
      return HttpClient.Version.HTTP_1_1;
    }
  }
}
