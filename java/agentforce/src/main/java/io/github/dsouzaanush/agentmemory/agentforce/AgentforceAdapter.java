// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

package io.github.dsouzaanush.agentmemory.agentforce;

import io.github.dsouzaanush.agentmemory.AceRecord;
import io.github.dsouzaanush.agentmemory.AdapterOptions;
import io.github.dsouzaanush.agentmemory.CallOptions;
import io.github.dsouzaanush.agentmemory.ContextFormatter;
import io.github.dsouzaanush.agentmemory.ContextRuntime.Resolved;
import io.github.dsouzaanush.agentmemory.Json;
import io.github.dsouzaanush.agentmemory.PerCallAuth;
import io.github.dsouzaanush.agentmemory.PyJson;
import io.github.dsouzaanush.agentmemory.ResponsesItems;
import io.github.dsouzaanush.agentmemory.RuntimeAdapter;
import io.github.dsouzaanush.agentmemory.Transport;
import java.io.IOException;
import java.io.UncheckedIOException;
import java.net.URI;
import java.net.URLEncoder;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.time.Instant;
import java.time.temporal.ChronoUnit;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;

/**
 * Agentforce adapter (the Salesforce Agent API, {@code einstein/ai-agent/v1});
 * port of Python's {@code agentic_context_agentforce}. One instance per
 * Agentforce agent, serving many users.
 *
 * <p>Agentforce runs the agent in Salesforce; your backend reaches it through
 * the Agent API. The adapter opens the Agent API session with the
 * conversation's Agent Memory context in a {@code customer_context} variable,
 * sends each turn and posts it:
 *
 * <pre>{@code
 * AgentforceAdapter adapter = AgentforceAdapter.builder(AdapterOptions.builder("support-bot").build())
 *     .agentforceAgentId("0Xx...").instanceUrl("https://acme.my.salesforce.com").build();
 * AgentforceTurn turn = adapter.send("Where is my order?", "conv-123", TurnOptions.of(auth, agentApiToken));
 * adapter.end("conv-123", auth, agentApiToken);
 * adapter.release(auth); // when this user is done
 * adapter.close();       // at app shutdown
 * }</pre>
 *
 * <p>Add a Text context variable named {@code customer_context} to the agent
 * and reference it in its instructions. The Agent API session id is
 * Agentforce's; the Agent Memory conversation is {@code sessionId}. Agentforce
 * runs its own actions, so there is no client-side recall tool.
 *
 * <p>The adapter holds no credentials: every Agent Memory call takes the end
 * user's auth, every Agent API call that turn's Agent API token.
 */
public final class AgentforceAdapter extends RuntimeAdapter {
  /** The Agent API base URL. */
  public static final String AGENT_API = "https://api.salesforce.com/einstein/ai-agent/v1";

  /** The agent's Text context variable for Agent Memory context. */
  public static final String CONTEXT_VARIABLE = "customer_context";

  /**
   * Response message types that carry text for the user: every type whose
   * schema has a {@code message} string in the Agent API spec. Escalate has none.
   */
  static final Set<String> SAYS = Set.of("Inform", "Inquire", "Confirm", "Failure");

  private static final Duration TIMEOUT = Duration.ofSeconds(120);
  private static final System.Logger LOG = System.getLogger("io.github.dsouzaanush.agentmemory.AgentforceAdapter");

  /** Per-call settings for {@link #start}, {@link #send}: who the turn is for and its Agent API token. */
  public record TurnOptions(
      PerCallAuth auth,
      String ownerId,
      String agentforceToken,
      List<Map<String, Object>> variables,
      String agentforceAgentId,
      ContextFormatter formatter) {
    public static TurnOptions of(PerCallAuth auth, String agentforceToken) {
      return new TurnOptions(auth, null, agentforceToken, null, null, null);
    }

    public TurnOptions ownerId(String value) {
      return new TurnOptions(auth, value, agentforceToken, variables, agentforceAgentId, formatter);
    }

    /** Agent API variables: on {@link #start}, the session's; on {@link #send}, that message's. */
    public TurnOptions variables(List<Map<String, Object>> value) {
      return new TurnOptions(auth, ownerId, agentforceToken, value, agentforceAgentId, formatter);
    }

    public TurnOptions agentforceAgentId(String value) {
      return new TurnOptions(auth, ownerId, agentforceToken, variables, value, formatter);
    }

    public TurnOptions formatter(ContextFormatter value) {
      return new TurnOptions(auth, ownerId, agentforceToken, variables, agentforceAgentId, value);
    }

    CallOptions call() {
      return new CallOptions(auth, ownerId);
    }
  }

  private record Key(String sessionId, PerCallAuth auth) {}

  /** An open Agent API session. Mutable fields are guarded by the instance. */
  private static final class Open {
    final String agentforceSessionId;
    int sequence;
    List<Map<String, Object>> greeting;

    Open(String agentforceSessionId, List<Map<String, Object>> greeting) {
      this.agentforceSessionId = agentforceSessionId;
      this.greeting = greeting;
    }
  }

  private final String agentforceAgentId;
  private final String instanceUrl;
  private final Transport client;
  private final boolean bypassUser;
  private final String contextVariable;
  private final String apiBase;
  private final ContextFormatter formatter;
  /** (session id, auth object) to its open Agent API session. Auth keys compare by identity. */
  private final Map<Key, Open> open = new ConcurrentHashMap<>();

  /** An adapter with every Agentforce setting at its default (pass the agent id per call). */
  public AgentforceAdapter(AdapterOptions opts) {
    this(builder(opts));
  }

  private AgentforceAdapter(Builder b) {
    super("AgentforceAdapter", "Agentforce", b.opts);
    this.agentforceAgentId = b.agentforceAgentId;
    this.instanceUrl = b.instanceUrl;
    this.client = b.client == null ? Transport.defaultTransport() : b.client;
    this.bypassUser = b.bypassUser;
    this.contextVariable = b.contextVariable;
    this.apiBase = b.apiBase.replaceAll("/+$", "");
    this.formatter = b.formatter == null ? ContextFormatter.standard() : b.formatter;
  }

  public static Builder builder(AdapterOptions opts) {
    return new Builder(opts);
  }

  /** The transport for Agent API calls. */
  public Transport client() {
    return client;
  }

  // ── Pure mapping ──

  /**
   * Responses items for one Agent API exchange: the user's text (if any), then
   * each reply message with text. Ids come from Agentforce's message ids,
   * falling back to {@code {turnId}-{n}}. {@code at} defaults to now.
   */
  public static List<Map<String, Object>> itemsFromMessages(
      List<Map<String, Object>> messages, String turnId, String userText, Instant at) {
    long base = micros(at == null ? Instant.now() : at);
    List<Map<String, Object>> items = new ArrayList<>();
    if (userText != null && !userText.isEmpty()) items.add(item("user", userText, turnId + "-user", base));
    int n = 0;
    for (Map<String, Object> message : messages == null ? List.<Map<String, Object>>of() : messages) {
      n++;
      if (!SAYS.contains(message.get("type")) || !(message.get("message") instanceof String text) || text.isBlank()) continue;
      if (Boolean.FALSE.equals(message.get("isContentSafe"))) continue;
      String id = message.get("id") instanceof String s && !s.isEmpty() ? s : turnId + "-" + n;
      items.add(item("assistant", text, id, base + n));
    }
    return items;
  }

  /** {@link #itemsFromMessages(List, String, String, Instant)} stamped now. */
  public static List<Map<String, Object>> itemsFromMessages(List<Map<String, Object>> messages, String turnId, String userText) {
    return itemsFromMessages(messages, turnId, userText, null);
  }

  /** The agent's reply: its text messages joined by newlines ({@code isContentSafe: false} ones left out). */
  public static String replyText(List<Map<String, Object>> messages) {
    List<String> out = new ArrayList<>();
    for (Map<String, Object> m : messages) {
      if (SAYS.contains(m.get("type")) && m.get("message") instanceof String s && !s.isEmpty() && !Boolean.FALSE.equals(m.get("isContentSafe"))) {
        out.add(s);
      }
    }
    return String.join("\n", out);
  }

  // ── Turns ──

  /**
   * Open the Agent API session for this conversation and user, with the
   * context in the agent's variable. {@link #send} calls this for you. Returns
   * the Agent API session id; an open one is reused.
   */
  public String start(String sessionId, TurnOptions opts) {
    return openSession(sessionId, checkAuth(opts), opts).agentforceSessionId;
  }

  /** This user's open session for the conversation, opening it (one Agent API POST per key, even under concurrent first sends). */
  private Open openSession(String sessionId, PerCallAuth user, TurnOptions opts) {
    return open.computeIfAbsent(new Key(sessionId, user), key -> startSession(sessionId, opts));
  }

  private Open startSession(String sessionId, TurnOptions opts) {
    String agent = opts.agentforceAgentId() != null && !opts.agentforceAgentId().isEmpty() ? opts.agentforceAgentId() : agentforceAgentId;
    if (agent == null || agent.isEmpty()) throw new IllegalArgumentException("AgentforceAdapter needs agentforceAgentId");
    String context = seededContext(sessionId, opts);
    List<Map<String, Object>> variables = new ArrayList<>(opts.variables() == null ? List.of() : opts.variables());
    if (!context.isEmpty() && variables.stream().noneMatch(v -> contextVariable.equals(v.get("name")))) {
      Map<String, Object> variable = new LinkedHashMap<>();
      variable.put("name", contextVariable);
      variable.put("type", "Text");
      variable.put("value", context);
      variables.add(variable);
    }
    Map<String, Object> body = new LinkedHashMap<>();
    body.put("externalSessionKey", UUID.randomUUID().toString());
    body.put("instanceConfig", Map.of("endpoint", instanceUrl));
    body.put("streamingCapabilities", Map.of("chunkTypes", List.of("Text")));
    body.put("bypassUser", bypassUser);
    if (!variables.isEmpty()) body.put("variables", variables);
    Map<String, Object> started = call("POST", "/agents/" + quote(agent) + "/sessions", opts.agentforceToken(), body, Map.of());
    if (!(started.get("sessionId") instanceof String afId) || afId.isEmpty()) {
      throw new IllegalStateException("Agent API start-session response has no sessionId");
    }
    return new Open(afId, messages(started));
  }

  /**
   * Send one user message and post the turn (best-effort: a failed post is
   * logged, never thrown). Opens the Agent API session on the first turn;
   * {@code opts.variables()} pass through on this message. Agent API errors throw.
   */
  public AgentforceTurn send(String text, String sessionId, TurnOptions opts) {
    if (text == null || text.isBlank()) throw new IllegalArgumentException("AgentforceAdapter.send needs text");
    PerCallAuth user = checkAuth(opts);
    Open opened = openSession(sessionId, user, opts.variables(null));
    int sequence;
    List<Map<String, Object>> greeting;
    synchronized (opened) {
      sequence = ++opened.sequence;
      greeting = opened.greeting;
      opened.greeting = List.of();
    }
    Map<String, Object> message = new LinkedHashMap<>();
    message.put("sequenceId", sequence);
    message.put("type", "Text");
    message.put("text", text);
    Map<String, Object> body = new LinkedHashMap<>();
    body.put("message", message);
    if (opts.variables() != null && !opts.variables().isEmpty()) body.put("variables", opts.variables());
    String afId = opened.agentforceSessionId;
    Map<String, Object> reply = call("POST", "/sessions/" + quote(afId) + "/messages", opts.agentforceToken(), body, Map.of());
    List<Map<String, Object>> messages = messages(reply);
    String turnId = afId + "-" + sequence;
    List<Map<String, Object>> items = new ArrayList<>(itemsFromMessages(greeting, afId + "-0", null));
    items.addAll(itemsFromMessages(messages, turnId, text));
    runtime.ingestTurn(sessionId, owner -> ResponsesItems.toRecords(items, sessionId, agentId(), owner, turnId, new HashMap<>()), opts.call());
    boolean ended = messages.stream().anyMatch(m -> "SessionEnded".equals(m.get("type")));
    if (ended) open.remove(new Key(sessionId, user), opened);
    return new AgentforceTurn(replyText(messages), sessionId, afId, messages, ended);
  }

  /** End this user's Agent API session for the conversation, reason {@code UserRequest}. */
  public void end(String sessionId, PerCallAuth auth, String agentforceToken) {
    end(sessionId, auth, agentforceToken, "UserRequest");
  }

  /**
   * End this user's Agent API session for the conversation (the Agent Memory
   * conversation stays open for later sessions). A no-op when none is open.
   */
  public void end(String sessionId, PerCallAuth auth, String agentforceToken, String reason) {
    PerCallAuth user = runtime.bindAuth(auth, null, null);
    Open opened = open.remove(new Key(sessionId, user));
    if (opened != null) {
      call("DELETE", "/sessions/" + quote(opened.agentforceSessionId), agentforceToken, null, Map.of("x-session-end-reason", reason));
    }
  }

  /** The Agent API session open for this conversation and auth, or null. */
  public String agentforceSessionId(String sessionId, PerCallAuth auth) {
    Open opened = open.get(new Key(sessionId, auth));
    return opened == null ? null : opened.agentforceSessionId;
  }

  // ── Ingestion ──

  /** Records for one Agent API exchange you ran yourself. Pure; {@code turnId} defaults to a random id. */
  public List<AceRecord> snapshot(String sessionId, List<Map<String, Object>> messages, String userText, String turnId, String ownerId) {
    String turn = turnId == null ? hexId() : turnId;
    return ResponsesItems.toRecords(itemsFromMessages(messages, turn, userText), sessionId, agentId(), ownerId, turn, new HashMap<>());
  }

  /** Post one Agent API exchange you ran yourself: the user's text and the response's {@code messages}. */
  public void pushMessages(String sessionId, List<Map<String, Object>> messages, String userText, String turnId, CallOptions call) {
    String turn = turnId == null ? hexId() : turnId;
    List<Map<String, Object>> items = itemsFromMessages(messages, turn, userText);
    if (items.isEmpty()) return;
    Resolved resolved = runtime.resolve(sessionId, call);
    runtime.deliver(runtime.requireSession(resolved), ResponsesItems.toRecords(items, sessionId, agentId(), resolved.owner(), turn, new HashMap<>()), resolved);
  }

  // ── Lifecycle ──

  @Override
  public void release(PerCallAuth auth) {
    open.keySet().removeIf(k -> k.auth() == auth);
    super.release(auth);
  }

  @Override
  public void endSession(String sessionId) {
    open.keySet().removeIf(k -> k.sessionId().equals(sessionId));
    super.endSession(sessionId);
  }

  @Override
  public void close() {
    open.clear();
    super.close();
  }

  // ── Internals ──

  private PerCallAuth checkAuth(TurnOptions opts) {
    Objects.requireNonNull(opts, "opts");
    return runtime.bindAuth(opts.auth(), null, null);
  }

  /** The conversation's context block, read once per (session, connection); "" in manual mode or on any failure. */
  private String seededContext(String sessionId, TurnOptions opts) {
    try {
      Resolved resolved = runtime.resolve(sessionId, opts.call(), false);
      return runtime.seededContext(resolved, opts.formatter() == null ? formatter : opts.formatter());
    } catch (RuntimeException e) {
      LOG.log(System.Logger.Level.WARNING, "[Agentforce] context seeding failed; continuing without it", e);
      return "";
    }
  }

  /** One request, sent once; a non-2xx answer throws. */
  private Map<String, Object> call(String method, String path, String token, Map<String, Object> body, Map<String, String> headers) {
    if (token == null || token.isEmpty()) {
      throw new IllegalArgumentException("AgentforceAdapter needs agentforceToken (an Agent API access token)");
    }
    HttpRequest.Builder request =
        HttpRequest.newBuilder(URI.create(apiBase + path))
            .timeout(TIMEOUT)
            .header("Authorization", "Bearer " + token)
            .header("Accept", "application/json");
    headers.forEach(request::header);
    if (body != null) {
      request.header("Content-Type", "application/json").method(method, HttpRequest.BodyPublishers.ofString(Json.write(body)));
    } else {
      request.method(method, HttpRequest.BodyPublishers.noBody());
    }
    HttpResponse<String> response;
    try {
      response = client.send(request.build());
    } catch (InterruptedException e) {
      Thread.currentThread().interrupt();
      throw new IllegalStateException("Agent API " + method + " interrupted", e);
    } catch (IOException e) {
      throw new UncheckedIOException(e);
    }
    if (response.statusCode() < 200 || response.statusCode() >= 300) {
      throw new IllegalStateException("Agent API " + method + " " + path.split("/")[1] + " failed with HTTP " + response.statusCode());
    }
    String raw = response.body();
    if (raw == null || raw.isEmpty()) return Map.of();
    Map<String, Object> parsed = Json.objectOrNull(raw);
    return parsed == null ? Map.of() : parsed;
  }

  @SuppressWarnings("unchecked")
  private static List<Map<String, Object>> messages(Map<String, Object> response) {
    List<Map<String, Object>> out = new ArrayList<>();
    if (response.get("messages") instanceof List<?> list) {
      for (Object m : list) if (m instanceof Map<?, ?> map) out.add((Map<String, Object>) map);
    }
    return out;
  }

  private static Map<String, Object> item(String role, String content, String id, long micros) {
    return ResponsesItems.message(role, content, id, PyJson.isoformat(micros));
  }

  private static long micros(Instant at) {
    return ChronoUnit.MICROS.between(Instant.EPOCH, at);
  }

  /** Python's {@code quote(value, safe='')}. */
  private static String quote(String value) {
    return URLEncoder.encode(value, StandardCharsets.UTF_8).replace("+", "%20").replace("*", "%2A").replace("%7E", "~");
  }

  private static String hexId() {
    return UUID.randomUUID().toString().replace("-", "");
  }

  /** Builder for {@link AgentforceAdapter}. */
  public static final class Builder {
    private final AdapterOptions opts;
    private String agentforceAgentId = "";
    private String instanceUrl = "";
    private Transport client;
    private boolean bypassUser = true;
    private String contextVariable = CONTEXT_VARIABLE;
    private String apiBase = AGENT_API;
    private ContextFormatter formatter;

    private Builder(AdapterOptions opts) {
      this.opts = Objects.requireNonNull(opts, "opts");
    }

    /** The Agentforce agent's id ({@code 0Xx...}); can also be passed per call. */
    public Builder agentforceAgentId(String value) {
      agentforceAgentId = value;
      return this;
    }

    /** Your org's My Domain URL (the session's {@code instanceConfig.endpoint}). */
    public Builder instanceUrl(String value) {
      instanceUrl = value;
      return this;
    }

    /** Transport for Agent API calls (Python's {@code client}). Default: one that never follows redirects. */
    public Builder client(Transport value) {
      client = value;
      return this;
    }

    /** True (default) runs as the agent's assigned user (required with a client-credentials token); false as the token's user. */
    public Builder bypassUser(boolean value) {
      bypassUser = value;
      return this;
    }

    /** The agent's Text variable for Agent Memory context. */
    public Builder contextVariable(String value) {
      contextVariable = Objects.requireNonNull(value, "contextVariable");
      return this;
    }

    /** The Agent API base URL. */
    public Builder apiBase(String value) {
      apiBase = Objects.requireNonNull(value, "apiBase");
      return this;
    }

    /** Renders the seeded context. Default: {@link ContextFormatter#standard()}. */
    public Builder contextFormatter(ContextFormatter value) {
      formatter = value;
      return this;
    }

    public AgentforceAdapter build() {
      return new AgentforceAdapter(this);
    }
  }
}
