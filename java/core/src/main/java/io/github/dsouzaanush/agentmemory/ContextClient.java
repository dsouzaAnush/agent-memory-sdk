// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

package io.github.dsouzaanush.agentmemory;

import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.JavaType;
import io.github.dsouzaanush.agentmemory.api.AddEntriesRequest;
import io.github.dsouzaanush.agentmemory.api.AddParticipantsRequest;
import io.github.dsouzaanush.agentmemory.api.ContextPackPage;
import io.github.dsouzaanush.agentmemory.api.ContextPackRequest;
import io.github.dsouzaanush.agentmemory.api.ContextResponse;
import io.github.dsouzaanush.agentmemory.api.CreateConversationRequest;
import io.github.dsouzaanush.agentmemory.api.CreateSessionRequest;
import io.github.dsouzaanush.agentmemory.api.LifecycleResult;
import io.github.dsouzaanush.agentmemory.api.MemoryDeleteRequest;
import io.github.dsouzaanush.agentmemory.api.MemoryEntry;
import io.github.dsouzaanush.agentmemory.api.MemoryPage;
import io.github.dsouzaanush.agentmemory.api.MemoryWrite;
import io.github.dsouzaanush.agentmemory.api.MemoryWriteRequest;
import io.github.dsouzaanush.agentmemory.api.MemoryWriteResponse;
import io.github.dsouzaanush.agentmemory.api.OwnerType;
import io.github.dsouzaanush.agentmemory.api.SessionList;
import io.github.dsouzaanush.agentmemory.api.SessionParticipant;
import io.github.dsouzaanush.agentmemory.api.SessionSummary;
import java.net.URI;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.net.http.HttpTimeoutException;
import java.time.Duration;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Objects;
import java.util.Optional;
import java.util.Set;
import java.util.StringJoiner;
import java.util.function.Function;

/**
 * Blocking client for the Context Service (Beacon) REST API: auth, base-URL
 * discovery, one re-auth on 401, timeouts, the shared retry policy for reads,
 * and non-2xx to {@link IngestionError}. The Python {@code IngestionClient} and
 * {@code RetrievalClient} in one class. Thread-safe; share one per auth.
 *
 * <p>Lifecycle writes are sent once (the {@link SessionManager} owns their retry
 * policy). Memory creates and updates are never retried: a replay after an
 * ambiguous failure can duplicate a memory, and an update returns a new id.
 */
public final class ContextClient {
  /** Statuses that mean the server has no such prompt (until a redeploy). */
  private static final Set<Integer> PROMPT_MISS_STATUSES = Set.of(404, 410);
  /** A system-prompt read retries these too: misrouted traffic, deploy skew, policy propagation. */
  private static final Set<Integer> PROMPT_TRANSIENT_STATUSES = Set.of(400, 403, 405, 415);
  private static final int MAX_PAGES = 100;

  private final TokenProvider auth;
  private final String baseUrl;
  private final String dataspace;
  private final Duration timeout;
  private final Transport transport;
  private volatile String discoveredBaseUrl;

  private ContextClient(Builder b) {
    this.auth = Objects.requireNonNull(b.auth, "auth");
    if (b.baseUrl != null && !(b.baseUrl.startsWith("https://") || b.baseUrl.startsWith("http://"))) {
      throw new IllegalArgumentException("baseUrl must start with 'https://' or 'http://'; got " + b.baseUrl);
    }
    if (b.baseUrl == null && !(b.auth instanceof PerCallAuth)) {
      throw new IllegalArgumentException("baseUrl is required unless auth is a ContextAuth, UserContextAuth or ApiKeyAuth (which discover it)");
    }
    this.baseUrl = b.baseUrl == null ? null : b.baseUrl.replaceAll("/+$", "");
    this.dataspace = b.dataspace == null || b.dataspace.isEmpty() ? "default" : b.dataspace;
    this.timeout = b.timeout == null ? Duration.ofSeconds(10) : b.timeout;
    this.transport = b.transport == null ? Transport.defaultTransport() : b.transport;
  }

  public static Builder builder() {
    return new Builder();
  }

  public String dataspace() {
    return dataspace;
  }

  /** The result of a lifecycle write: the decoded body and the HTTP status. */
  public record WriteResult(LifecycleResult data, int status) {}

  // ── Ingestion ──

  public WriteResult createConversation(Caller caller, CreateConversationRequest body) {
    return write(caller, "/api/v1/agentic/conversations", body);
  }

  public WriteResult createSession(Caller caller, String conversationId, CreateSessionRequest body) {
    return write(caller, "/api/v1/agentic/conversations/" + seg(conversationId) + "/sessions", body);
  }

  public WriteResult addParticipants(
      Caller caller, String conversationId, String sessionId, List<SessionParticipant> participants) {
    return write(
        caller,
        "/api/v1/agentic/conversations/" + seg(conversationId) + "/sessions/" + seg(sessionId) + "/participants",
        new AddParticipantsRequest(participants));
  }

  public WriteResult addEntries(Caller caller, String conversationId, AddEntriesRequest body) {
    return write(caller, "/api/v1/agentic/conversations/" + seg(conversationId) + "/entries", body);
  }

  /** Close one session. Extraction may follow (202); the call does not wait for it. */
  public WriteResult closeSession(Caller caller, String conversationId, String sessionId) {
    return write(caller, "/api/v1/agentic/conversations/" + seg(conversationId) + "/sessions/" + seg(sessionId) + "/close", null);
  }

  /** Close a conversation and its remaining sessions. */
  public WriteResult closeConversation(Caller caller, String conversationId) {
    return write(caller, "/api/v1/agentic/conversations/" + seg(conversationId) + "/close", null);
  }

  // ── Memory ──

  /** Add memories to the owner's profile. An empty list is a no-op. */
  public MemoryWriteResponse createMemories(Caller caller, List<String> contents, MemoryOptions scope) {
    if (contents.isEmpty()) return new MemoryWriteResponse(null, List.of());
    List<MemoryWrite> memories = new ArrayList<>();
    for (String content : contents) memories.add(new MemoryWrite(null, content));
    return writeMemories(caller, memories, scope);
  }

  /**
   * Replace memories by id. Each returned {@code memoryId} is NEW and supersedes
   * the one sent; store it for later calls. An empty list is a no-op.
   */
  public MemoryWriteResponse updateMemories(Caller caller, List<MemoryWrite> updates, MemoryOptions scope) {
    if (updates.isEmpty()) return new MemoryWriteResponse(null, List.of());
    // Without an id the same body is a create, which would duplicate the memory.
    for (MemoryWrite update : updates) {
      if (update.memoryId() == null || update.memoryId().isEmpty()) {
        throw new IllegalArgumentException("updateMemories: every update needs a memoryId");
      }
    }
    return writeMemories(caller, updates, scope);
  }

  /**
   * Delete memories by id (enumerate with {@link #listMemory}; there is no
   * wildcard). Retried like the reads: deleting the same ids twice leaves the
   * same tombstones. An empty list is a no-op.
   */
  public MemoryWriteResponse deleteMemory(Caller caller, List<String> memoryIds, MemoryOptions scope) {
    if (memoryIds.isEmpty()) return new MemoryWriteResponse("deleted", List.of());
    List<MemoryDeleteRequest.MemoryId> ids = new ArrayList<>();
    for (String id : memoryIds) ids.add(new MemoryDeleteRequest.MemoryId(id));
    MemoryWriteResponse data =
        read(
            () ->
                send("DELETE", "/api/v1/agentic/memory", profile(caller, scope), Map.of("agent_id", caller.agentId()),
                    new MemoryDeleteRequest(ids), timeout, type(MemoryWriteResponse.class)),
            true);
    return data == null ? new MemoryWriteResponse(null, null) : data;
  }

  /** Every stored memory for the owner's profile and category, following {@code nextPageToken}. */
  public List<MemoryEntry> listMemory(Caller caller, MemoryOptions options) {
    MemoryOptions o = options == null ? MemoryOptions.defaults() : options;
    return pages(
        o.maxPages(),
        pageToken -> {
          Map<String, Object> query = profile(caller, o);
          query.put("page_size", o.pageSize() == null ? 200 : o.pageSize());
          query.put("is_unified", Boolean.TRUE.equals(o.isUnified()));
          query.put("include_metadata", Boolean.TRUE.equals(o.includeMetadata()));
          query.put("page_token", pageToken);
          MemoryPage page =
              read(() -> send("GET", "/api/v1/agentic/memory", query, readHeaders(caller), null, timeout, type(MemoryPage.class)), true);
          return new Page<>(page == null || page.memories() == null ? List.of() : page.memories(), page == null ? null : page.nextPageToken());
        });
  }

  // ── Reads ──

  /**
   * The conversation's context: in-session summary and cross-conversation facts.
   * {@code POST /api/v1/agentic/context} with the four identifier fields, as the
   * Python SDK sends it. Empty on a brand-new conversation.
   */
  public ContextResponse getContext(String conversationId, String ownerId, String agentId, OwnerType ownerType) {
    Map<String, Object> body = new LinkedHashMap<>();
    body.put("conversation_id", conversationId);
    body.put("owner_id", ownerId);
    body.put("agent_id", agentId);
    body.put("owner_type", (ownerType == null ? OwnerType.INDIVIDUAL : ownerType).wire());
    ContextResponse data =
        read(() -> send("POST", "/api/v1/agentic/context", Map.of(), contextHeaders(agentId), body, timeout, type(ContextResponse.class)), true);
    return data == null ? ContextResponse.empty() : data;
  }

  /**
   * PREVIEW: one named context pack. {@code owner_id} is a trust boundary: it is
   * always bound from the request's owner, never from {@code params} (which may
   * come from the model). A deep fan-out, so it takes its own {@code timeout}; a
   * read timeout is not retried (it would wait the whole budget again).
   */
  public Map<String, Object> getContextPack(ContextPackRequest request, Duration packTimeout) {
    Map<String, Object> params = new LinkedHashMap<>(request.params() == null ? Map.of() : request.params());
    params.put("owner_id", request.ownerId());
    ContextPackRequest body =
        new ContextPackRequest(
            request.conversationId(),
            request.ownerId(),
            request.ownerType() == null ? OwnerType.INDIVIDUAL : request.ownerType(),
            request.agentId(),
            request.contextPack(),
            params,
            request.contextPackVersion());
    Map<String, Object> data =
        read(
            () ->
                send("POST", "/api/v1/agentic/context", Map.of(), contextHeaders(request.agentId()), body,
                    packTimeout == null ? timeout : packTimeout, MAP),
            false);
    return data == null ? new LinkedHashMap<>() : data;
  }

  /**
   * PREVIEW. Every context pack the agent may use, following {@code hasMore}.
   * Each has {@code contextPackId} and {@code description} (to choose one), plus
   * version, status and {@code dataNeeds}. An unknown agent gets an empty list.
   */
  public List<Map<String, Object>> getContextPackList(String agentId) {
    return getContextPackList(agentId, 10, 1, MAX_PAGES);
  }

  public List<Map<String, Object>> getContextPackList(String agentId, int pageSize, int page, int maxPages) {
    List<Map<String, Object>> packs = new ArrayList<>();
    int index = page;
    for (int n = 0; n < maxPages; n++, index++) {
      Map<String, Object> query = new LinkedHashMap<>();
      query.put("agentApiName", agentId);
      query.put("pageSize", pageSize);
      query.put("page", index);
      ContextPackPage data =
          read(() -> send("GET", "/api/v1/agentic/runtime-context-packs", query, contextHeaders(agentId), null, timeout, type(ContextPackPage.class)), true);
      if (data != null && data.contextPacks() != null) packs.addAll(data.contextPacks());
      if (data == null || !Boolean.TRUE.equals(data.hasMore())) break;
    }
    return packs;
  }

  /**
   * {@code GET /api/v1/agentic/prompts/system/{promptType}}: the plain-text prompt
   * the server publishes for {@code promptType}. Empty when the server
   * definitively has none (404, 410); throws for anything else after the shared
   * retry budget, including a 200 that is an HTML page (a gateway's login page).
   * Tenant-neutral: the call carries only {@code Authorization}.
   */
  public Optional<String> getSystemPrompt(String promptType) {
    String url = baseUrl() + "/api/v1/agentic/prompts/system/" + seg(promptType);
    boolean refreshed = false;
    for (int attempt = 0; ; ) {
      try {
        HttpRequest request =
            HttpRequest.newBuilder(URI.create(url)).timeout(timeout).header("Authorization", "Bearer " + auth.getToken()).GET().build();
        HttpResponse<String> response = Http.send(transport, request);
        if (PROMPT_MISS_STATUSES.contains(response.statusCode())) return Optional.empty();
        // A 401 gets one token refresh that does not use up a retry.
        if (response.statusCode() == 401 && !refreshed && auth instanceof PerCallAuth) {
          refreshed = true;
          auth.invalidate();
          continue;
        }
        if (!Http.ok(response)) throw Http.statusError(response);
        String contentType = response.headers().firstValue("content-type").orElse("").toLowerCase(Locale.ROOT);
        if (contentType.contains("text/html")) throw new IngestionError(502, "system prompt endpoint returned an HTML page");
        String text = response.body();
        return text == null || text.isEmpty() ? Optional.empty() : Optional.of(text);
      } catch (RuntimeException e) {
        boolean transient_ = e instanceof IngestionError ie && PROMPT_TRANSIENT_STATUSES.contains(ie.statusCode());
        if ((!transient_ && !Retry.isRetryable(e)) || attempt >= Retry.MAX_RETRIES) throw e;
        Retry.sleep(Retry.delay(attempt, e));
        attempt++;
      }
    }
  }

  /**
   * One page of the conversation graph. {@code scope} is {@code all} (default),
   * {@code conversation}, {@code session} or {@code entries}; {@code ownerType},
   * {@code sessionId}, {@code participantId} and {@code pageToken} are sent only
   * when given. Follow {@code nextPageToken} with {@code pageToken}.
   */
  public Map<String, Object> getConversation(
      String conversationId,
      Caller caller,
      String scope,
      OwnerType ownerType,
      String sessionId,
      String participantId,
      String pageToken) {
    Map<String, Object> query = new LinkedHashMap<>();
    query.put("owner_id", caller.ownerId());
    query.put("owner_type", ownerType == null ? null : ownerType.wire());
    query.put("scope", scope == null ? "all" : scope);
    query.put("session_id", sessionId);
    query.put("participant_id", participantId);
    query.put("page_token", pageToken);
    Map<String, Object> data =
        read(() -> send("GET", "/api/v1/agentic/conversations/" + seg(conversationId), query, readHeaders(caller), null, timeout, MAP), true);
    return data == null ? new LinkedHashMap<>() : data;
  }

  /**
   * Every conversation for the owner, following {@code nextPageToken}. The
   * service has answered a bare list, {@code {conversations}} and {@code {data}};
   * all are flattened, as in the Python SDK.
   */
  public List<Map<String, Object>> listConversations(Caller caller, ListFilters filters) {
    ListFilters f = filters == null ? ListFilters.none() : filters;
    return pages(
        f.maxPages(),
        pageToken -> {
          Object data =
              read(() -> send("GET", "/api/v1/agentic/conversations", listQuery(caller, f, pageToken), readHeaders(caller), null, timeout, ANY), true);
          return new Page<>(normalizeList(data), nextToken(data));
        });
  }

  /**
   * Every session summary of a conversation, following {@code nextPageToken}.
   * Some orgs leave CLOSED sessions out of this index; {@link #getConversation} has them.
   */
  public List<SessionSummary> listSessions(String conversationId, Caller caller, ListFilters filters) {
    ListFilters f = filters == null ? ListFilters.none() : filters;
    return pages(
        f.maxPages(),
        pageToken -> {
          SessionList data =
              read(
                  () ->
                      send("GET", "/api/v1/agentic/conversations/" + seg(conversationId) + "/sessions", listQuery(caller, f, pageToken),
                          readHeaders(caller), null, timeout, type(SessionList.class)),
                  true);
          return new Page<>(data == null || data.sessions() == null ? List.of() : data.sessions(), data == null ? null : data.nextPageToken());
        });
  }

  /** The Context Service URL: the one given, else the one the auth's token exchange discovered. */
  public String baseUrl() {
    if (baseUrl != null) return baseUrl;
    String discovered = discoveredBaseUrl;
    if (discovered != null) return discovered;
    // A failed discovery throws and is tried again on the next call, never cached.
    discovered = ((PerCallAuth) auth).getBaseUrl().replaceAll("/+$", "");
    discoveredBaseUrl = discovered;
    return discovered;
  }

  /** The Context Service URL if it is already known; never starts discovery. */
  public Optional<String> knownBaseUrl() {
    return Optional.ofNullable(baseUrl != null ? baseUrl : discoveredBaseUrl);
  }

  // ── internals ──

  private static final JavaType MAP = Json.MAPPER.getTypeFactory().constructType(new TypeReference<LinkedHashMap<String, Object>>() {});
  private static final JavaType ANY = Json.MAPPER.getTypeFactory().constructType(Object.class);

  private static JavaType type(Class<?> cls) {
    return Json.MAPPER.getTypeFactory().constructType(cls);
  }

  private record Page<T>(List<T> items, String next) {}

  private WriteResult write(Caller caller, String path, Object body) {
    int[] status = {0};
    LifecycleResult data =
        send("POST", path, Map.of(), writeHeaders(caller), body, timeout, type(LifecycleResult.class), r -> status[0] = r);
    return new WriteResult(data, status[0]);
  }

  private MemoryWriteResponse writeMemories(Caller caller, List<MemoryWrite> memories, MemoryOptions scope) {
    MemoryWriteResponse data =
        send("POST", "/api/v1/agentic/memory", profile(caller, scope), Map.of("agent_id", caller.agentId()),
            new MemoryWriteRequest(memories), timeout, type(MemoryWriteResponse.class));
    return data == null ? new MemoryWriteResponse(null, null) : data;
  }

  private Map<String, String> writeHeaders(Caller caller) {
    Map<String, String> h = new LinkedHashMap<>();
    h.put("dataspace", dataspace);
    h.put("owner_id", caller.ownerId());
    h.put("agent_id", caller.agentId());
    return h;
  }

  /** Context reads carry {@code agent_id} as a header too, for parity with ingestion (Beacon authz and telemetry). */
  private Map<String, String> contextHeaders(String agentId) {
    Map<String, String> h = new LinkedHashMap<>();
    h.put("ctx-dataspace-ds_name", dataspace);
    h.put("agent_id", agentId);
    return h;
  }

  private Map<String, String> readHeaders(Caller caller) {
    Map<String, String> h = new LinkedHashMap<>();
    h.put("x-sfdc-dataspace", dataspace);
    h.put("agent_id", caller.agentId());
    return h;
  }

  private static Map<String, Object> listQuery(Caller caller, ListFilters f, String pageToken) {
    Map<String, Object> q = new LinkedHashMap<>();
    q.put("owner_id", caller.ownerId());
    q.put("owner_type", (f.ownerType() == null ? OwnerType.INDIVIDUAL : f.ownerType()).wire());
    q.put("status", f.status());
    q.put("time_range", f.timeRange());
    q.put("fields", f.fields() == null || f.fields().isEmpty() ? null : f.fields());
    q.put("participant_id", f.participantId());
    q.put("page_token", pageToken);
    return q;
  }

  private static Map<String, Object> profile(Caller caller, MemoryOptions scope) {
    MemoryOptions s = scope == null ? MemoryOptions.defaults() : scope;
    Map<String, Object> q = new LinkedHashMap<>();
    q.put("profile_id", caller.ownerId());
    q.put("profile_type", (s.ownerType() == null ? OwnerType.INDIVIDUAL : s.ownerType()).wire());
    q.put("category", s.category() == null ? "PROFILE_FACT" : s.category());
    return q;
  }

  /** Follow {@code nextPageToken} until it runs out or {@code maxPages} is reached (a guard against a mis-paginating server). */
  private static <T> List<T> pages(Integer maxPages, Function<String, Page<T>> fetchPage) {
    List<T> items = new ArrayList<>();
    String pageToken = null;
    for (int page = 0; page < (maxPages == null ? MAX_PAGES : maxPages); page++) {
      Page<T> result = fetchPage.apply(pageToken);
      items.addAll(result.items());
      pageToken = result.next();
      if (pageToken == null) break;
    }
    return items;
  }

  /** A read with the shared retry policy. {@code retryReadTimeout=false}: a request that timed out waiting is not retried. */
  private static <T> T read(java.util.function.Supplier<T> call, boolean retryReadTimeout) {
    for (int attempt = 0; ; attempt++) {
      try {
        return call.get();
      } catch (RuntimeException e) {
        boolean readTimeout = e.getCause() instanceof HttpTimeoutException;
        if (!Retry.isRetryable(e) || (readTimeout && !retryReadTimeout) || attempt >= Retry.MAX_RETRIES) throw e;
        Retry.sleep(Retry.delay(attempt, e));
      }
    }
  }

  private <T> T send(
      String method, String path, Map<String, Object> query, Map<String, String> headers, Object body, Duration callTimeout, JavaType type) {
    return send(method, path, query, headers, body, callTimeout, type, status -> {});
  }

  /** One call: non-2xx to {@link IngestionError}, one re-auth on 401, I/O failure to {@code UncheckedIOException}. */
  private <T> T send(
      String method,
      String path,
      Map<String, Object> query,
      Map<String, String> headers,
      Object body,
      Duration callTimeout,
      JavaType type,
      java.util.function.IntConsumer onStatus) {
    URI uri = URI.create(baseUrl() + path + queryString(query));
    String json = body == null ? null : Json.write(body);
    for (int attempt = 0; ; attempt++) {
      HttpRequest.Builder request = HttpRequest.newBuilder(uri).timeout(callTimeout).header("Authorization", "Bearer " + sanitize(auth.getToken()));
      headers.forEach((k, v) -> request.header(k, sanitize(v)));
      if (json != null) request.header("content-type", "application/json");
      request.method(method, json == null ? HttpRequest.BodyPublishers.noBody() : HttpRequest.BodyPublishers.ofString(json));
      HttpResponse<String> response = Http.send(transport, request.build());
      if (response.statusCode() == 401 && attempt == 0 && auth instanceof PerCallAuth) {
        auth.invalidate();
        continue;
      }
      if (!Http.ok(response)) throw Http.statusError(response);
      onStatus.accept(response.statusCode());
      return decode(response, type);
    }
  }

  /** A 2xx body: empty is null; a body that is not JSON (a proxy's HTML page) is an error, not "no context". */
  private static <T> T decode(HttpResponse<String> response, JavaType type) {
    String text = response.body();
    if (text == null || text.isBlank()) return null;
    try {
      return Json.MAPPER.readValue(text, type);
    } catch (com.fasterxml.jackson.core.JsonProcessingException e) {
      String contentType = response.headers().firstValue("content-type").orElse("");
      throw new IngestionError(
          response.statusCode(),
          "non-JSON response body (content-type '" + contentType + "'): " + text.substring(0, Math.min(200, text.length())));
    }
  }

  private static String queryString(Map<String, Object> query) {
    StringJoiner out = new StringJoiner("&", "?", "");
    out.setEmptyValue("");
    query.forEach(
        (k, v) -> {
          if (v instanceof List<?> list) {
            for (Object item : list) out.add(Http.encode(k) + "=" + Http.encode(String.valueOf(item)));
          } else if (v != null) {
            out.add(Http.encode(k) + "=" + Http.encode(String.valueOf(v)));
          }
        });
    return out.toString();
  }

  /** Strip CR/LF/NUL from header values to neutralize injection. */
  private static String sanitize(String value) {
    return value == null ? "" : value.replace("\r", "").replace("\n", "").replace("\0", "");
  }

  private static String seg(String value) {
    return Http.encode(value);
  }

  private static String nextToken(Object data) {
    if (data instanceof Map<?, ?> map && map.get("nextPageToken") instanceof String token && !token.isEmpty()) return token;
    return null;
  }

  /** Bare list, {@code {conversations}}, {@code {data}}, {@code {items}} or {@code {results}} to a flat list. */
  @SuppressWarnings("unchecked")
  static List<Map<String, Object>> normalizeList(Object data) {
    if (data instanceof List<?> list) return (List<Map<String, Object>>) list;
    if (data instanceof Map<?, ?> map) {
      for (String key : List.of("conversations", "data", "items", "results")) {
        if (map.get(key) instanceof List<?> list) return (List<Map<String, Object>>) list;
      }
    }
    return List.of();
  }

  /** Builder for {@link ContextClient}. */
  public static final class Builder {
    private TokenProvider auth;
    private String baseUrl;
    private String dataspace;
    private Duration timeout;
    private Transport transport;

    private Builder() {}

    /** A token provider; a {@link PerCallAuth} also discovers the base URL and is invalidated once on a 401. */
    public Builder auth(TokenProvider value) {
      auth = value;
      return this;
    }

    /** A fixed bearer token. */
    public Builder token(String value) {
      Objects.requireNonNull(value, "token");
      auth = () -> value;
      return this;
    }

    /** Context Service base URL. Optional with a {@link PerCallAuth}. */
    public Builder baseUrl(String value) {
      baseUrl = value;
      return this;
    }

    /** Beacon dataspace. Default {@code default}. */
    public Builder dataspace(String value) {
      dataspace = value;
      return this;
    }

    /** Per-request timeout. Default 10 s. */
    public Builder timeout(Duration value) {
      timeout = value;
      return this;
    }

    public Builder transport(Transport value) {
      transport = value;
      return this;
    }

    public ContextClient build() {
      return new ContextClient(this);
    }
  }
}
