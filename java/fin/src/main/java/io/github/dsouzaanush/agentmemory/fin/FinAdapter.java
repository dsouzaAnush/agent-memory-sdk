// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

package io.github.dsouzaanush.agentmemory.fin;

import io.github.dsouzaanush.agentmemory.AceRecord;
import io.github.dsouzaanush.agentmemory.AdapterOptions;
import io.github.dsouzaanush.agentmemory.CallOptions;
import io.github.dsouzaanush.agentmemory.ContextFormatter;
import io.github.dsouzaanush.agentmemory.ContextRuntime.Resolved;
import io.github.dsouzaanush.agentmemory.Json;
import io.github.dsouzaanush.agentmemory.PyJson;
import io.github.dsouzaanush.agentmemory.ResponsesItems;
import io.github.dsouzaanush.agentmemory.RuntimeAdapter;
import io.github.dsouzaanush.agentmemory.ToolSpecs;
import io.github.dsouzaanush.agentmemory.Transport;
import io.github.dsouzaanush.agentmemory.api.ContextPackRequest;
import io.github.dsouzaanush.agentmemory.api.ContextResponse;
import java.io.IOException;
import java.io.UncheckedIOException;
import java.net.URI;
import java.net.URLEncoder;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.security.InvalidKeyException;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.time.Duration;
import java.time.Instant;
import java.time.temporal.ChronoUnit;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.HexFormat;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.Set;
import java.util.UUID;
import java.util.regex.Pattern;
import javax.crypto.Mac;
import javax.crypto.spec.SecretKeySpec;

/**
 * Intercom Fin adapter; port of Python's {@code agentic_context_fin}. One
 * instance per Fin agent, serving many customers.
 *
 * <p>Fin runs in Intercom, so this adapter serves the two calls Intercom
 * makes to your backend:
 *
 * <ul>
 *   <li><b>Data connector</b>: Fin asks for the verified customer's context:
 *       {@code adapter.context(conversationId, call, null, null)} (or with a
 *       pack id for a named pack).
 *   <li><b>Webhook</b>: Intercom reports a conversation change: check it with
 *       {@link #verifySignature}, {@link #fetchConversation} and post its new
 *       customer and Fin messages with {@link #pushConversation}.
 * </ul>
 *
 * <pre>{@code
 * FinAdapter fin = new FinAdapter(AdapterOptions.builder("support-bot").build());
 * // data connector
 * Map<String, Object> answer = fin.context(body.conversationId(), CallOptions.of(authFor(verifiedCustomer)), null, null);
 * // webhook
 * if (!FinAdapter.verifySignature(raw, request.getHeader("X-Hub-Signature"), CLIENT_SECRET)) return 401;
 * Map<String, Object> conversation = fin.fetchConversation(itemId, INTERCOM_TOKEN);
 * fin.pushConversation(conversation, CallOptions.of(authFor(FinAdapter.customerId(conversation))));
 * }</pre>
 *
 * <p>The Intercom conversation maps to the Agent Memory conversation
 * {@code intercom-<id>}. Intercom resends whole conversations, so the adapter
 * posts only parts its {@link SavedParts} store has not recorded (see there
 * for what that does and doesn't guarantee). Internal notes are never posted.
 *
 * <p>The adapter holds no credentials: Agent Memory calls take the end user's
 * auth; Intercom calls take an access token.
 */
public final class FinAdapter extends RuntimeAdapter {
  /** The data connector is Fin's tool call; each lookup is saved under this name. */
  public static final String LOOKUP_TOOL = "fin_data_connector";

  static final String INTERCOM_API = "https://api.intercom.io";
  static final String INTERCOM_VERSION = "2.14";
  private static final Set<String> CUSTOMER_AUTHORS = Set.of("user", "lead", "contact");
  private static final Set<String> FIN_AUTHORS = Set.of("bot");
  private static final Set<String> TEAMMATE_AUTHORS = Set.of("admin");
  /** Part types that carry a message to or from the customer (notes are internal). */
  private static final Set<String> MESSAGE_PARTS = Set.of("comment", "open");

  private static final Pattern TAGS = Pattern.compile("<[^>]+>");
  private static final Pattern BREAKS = Pattern.compile("<\\s*(br|/p|/li|/div)\\s*/?>", Pattern.CASE_INSENSITIVE);
  private static final Duration TIMEOUT = Duration.ofSeconds(30);
  private static final System.Logger LOG = System.getLogger("io.github.dsouzaanush.agentmemory.FinAdapter");

  private final SavedParts store;
  private final boolean includeTeammates;
  private final String sessionPrefix;
  private final Transport client;
  private final String intercomApi;
  private final boolean recordLookups;
  private final ContextFormatter formatter;

  /** An adapter with every Fin setting at its default. */
  public FinAdapter(AdapterOptions opts) {
    this(builder(opts));
  }

  private FinAdapter(Builder b) {
    super("FinAdapter", "Fin", b.opts);
    this.store = b.store == null ? new MemorySavedParts() : b.store;
    this.includeTeammates = b.includeTeammates;
    this.sessionPrefix = b.sessionPrefix;
    this.client = b.client == null ? Transport.defaultTransport() : b.client;
    this.intercomApi = b.intercomApi.replaceAll("/+$", "");
    this.recordLookups = b.recordLookups;
    this.formatter = b.formatter == null ? ContextFormatter.standard() : b.formatter;
  }

  public static Builder builder(AdapterOptions opts) {
    return new Builder(opts);
  }

  public SavedParts store() {
    return store;
  }

  /** The transport for Intercom calls. */
  public Transport client() {
    return client;
  }

  public String sessionIdFor(Object conversationId) {
    if (conversationId == null || "".equals(conversationId)) {
      throw new IllegalArgumentException("FinAdapter needs the Intercom conversation id");
    }
    return sessionPrefix + pyStr(conversationId);
  }

  // ── Pure mapping ──

  /** Intercom part body as text (it is HTML unless fetched as plaintext). */
  public static String plainText(String body) {
    if (body == null || body.isEmpty()) return "";
    String text = TAGS.matcher(BREAKS.matcher(body).replaceAll("\n")).replaceAll("");
    return Html.strip(Html.unescape(text));
  }

  /** The opening message, then every conversation part, in order. */
  public static List<Map<String, Object>> conversationParts(Map<String, Object> conversation) {
    Map<String, Object> source = map(conversation.get("source"));
    Map<String, Object> first = new LinkedHashMap<>();
    first.put("id", "source-" + pyStr(conversation.get("id")));
    first.put("part_type", "comment");
    first.put("author", map(source.get("author")));
    first.put("body", source.get("body"));
    first.put("created_at", conversation.get("created_at"));
    List<Map<String, Object>> parts = new ArrayList<>();
    parts.add(first);
    if (map(conversation.get("conversation_parts")).get("conversation_parts") instanceof List<?> list) {
      for (Object part : list) parts.add(map(part));
    }
    return parts;
  }

  /**
   * Responses items for a conversation's customer and Fin messages (and
   * teammates' replies when {@code includeTeammates}). Item ids are Intercom
   * part ids; internal notes, events and empty parts are skipped.
   */
  public static List<Map<String, Object>> itemsFromConversation(Map<String, Object> conversation, boolean includeTeammates) {
    List<Map<String, Object>> parts = conversationParts(conversation);
    // A part without created_at takes the time of the part before it; the
    // first such part starts at the conversation's earliest known time (or now).
    Long earliest = null;
    for (Map<String, Object> part : parts) {
      Long when = when(part.get("created_at"));
      if (when != null && (earliest == null || when < earliest)) earliest = when;
    }
    long last = (earliest != null ? earliest : ChronoUnit.MICROS.between(Instant.EPOCH, Instant.now())) - 1;
    List<Map<String, Object>> items = new ArrayList<>();
    for (Map<String, Object> part : parts) {
      // Set.of(...).contains(null) throws; a part without a type or author is skipped, as in Python.
      if (!(part.get("part_type") instanceof String type) || !MESSAGE_PARTS.contains(type)) continue;
      String text = plainText(part.get("body") instanceof String s ? s : null);
      if (!(map(part.get("author")).get("type") instanceof String author)) continue;
      boolean customer = CUSTOMER_AUTHORS.contains(author);
      boolean agent = FIN_AUTHORS.contains(author) || (includeTeammates && TEAMMATE_AUTHORS.contains(author));
      if (text.isEmpty() || !(customer || agent)) continue;
      Long at = when(part.get("created_at"));
      long stamp = Math.max(at == null ? last : at, last + 1); // keep posted order
      last = stamp;
      items.add(ResponsesItems.message(customer ? "user" : "assistant", text, pyStr(part.get("id")), PyJson.isoformat(stamp)));
    }
    return items;
  }

  /** {@link #itemsFromConversation(Map, boolean)} with teammates' replies. */
  public static List<Map<String, Object>> itemsFromConversation(Map<String, Object> conversation) {
    return itemsFromConversation(conversation, true);
  }

  // ── Data connector ──

  /**
   * The data connector's response for this customer's conversation:
   * {@code {"status": "ok", "context": ...}} (formatted memory text, or the
   * named pack's payload), or {@code {"status": "no_context"}}. Bind the auth
   * and pack {@code params} from the verified Intercom user, never from Fin's
   * input. {@code contextPack}, {@code params} and {@code formatter} may be null.
   */
  public Map<String, Object> context(
      Object conversationId, CallOptions call, String contextPack, Map<String, Object> params, ContextFormatter formatter) {
    runtime.bindAuth(call == null ? null : call.auth(), null, null);
    String sessionId = sessionIdFor(conversationId);
    runtime.startSession(sessionId, call);
    Map<String, Object> answer = new LinkedHashMap<>();
    if (contextPack != null && !contextPack.isEmpty()) {
      Resolved r = runtime.resolve(sessionId, call, false);
      Map<String, Object> pack =
          r.conn().client().getContextPack(
              new ContextPackRequest(sessionId, r.owner(), r.conn().ownerType(), agentId(), contextPack, params == null ? Map.of() : params, null),
              ToolSpecs.CONTEXT_PACK_TIMEOUT);
      answer.put("status", "ok");
      answer.put("context", pack);
    } else {
      ContextResponse payload = runtime.getContext(sessionId, call);
      String text = payload == null ? "" : (formatter == null ? this.formatter : formatter).format(payload);
      answer.put("status", text.isEmpty() ? "no_context" : "ok");
      if (!text.isEmpty()) answer.put("context", text);
    }
    if (recordLookups) {
      Map<String, Object> lookup = new LinkedHashMap<>();
      if (contextPack != null && !contextPack.isEmpty()) {
        lookup.put("context_pack", contextPack);
        lookup.put("params", params == null ? Map.of() : params);
      }
      pushLookup(sessionId, lookup, answer, call);
    }
    return answer;
  }

  /** {@link #context(Object, CallOptions, String, Map, ContextFormatter)} with the adapter's formatter. */
  public Map<String, Object> context(Object conversationId, CallOptions call, String contextPack, Map<String, Object> params) {
    return context(conversationId, call, contextPack, params, null);
  }

  /**
   * Save one data connector lookup as Fin's tool call and its result.
   * Best-effort: a failed save is logged and the lookup still answers.
   */
  public void pushLookup(String sessionId, Map<String, Object> lookup, Map<String, Object> answer, CallOptions call) {
    String callId = "lookup-" + UUID.randomUUID().toString().replace("-", "").substring(0, 12);
    long now = ChronoUnit.MICROS.between(Instant.EPOCH, Instant.now());
    Map<String, Object> request = ResponsesItems.functionCall(callId, LOOKUP_TOOL, lookupText(lookup));
    request.put("id", callId);
    request.put("timestamp", PyJson.isoformat(now));
    Map<String, Object> result = ResponsesItems.functionCallOutput(callId, lookupText(answer));
    result.put("id", callId + "-out");
    result.put("timestamp", PyJson.isoformat(now + 1));
    try {
      pushItems(sessionId, List.of(request, result), callId, call);
    } catch (RuntimeException e) {
      // Recording must not break Fin's answer.
      LOG.log(System.Logger.Level.WARNING, "[Fin] could not save the data connector lookup for " + sessionId, e);
    }
  }

  // ── Webhook ──

  /** Check Intercom's {@code X-Hub-Signature} ({@code sha1=<hex>}, HMAC-SHA1 of the raw body keyed with the client secret). */
  public static boolean verifySignature(byte[] rawBody, String signature, String clientSecret) {
    if (signature == null || signature.isEmpty() || clientSecret == null || clientSecret.isEmpty()) return false;
    try {
      Mac mac = Mac.getInstance("HmacSHA1");
      mac.init(new SecretKeySpec(clientSecret.getBytes(StandardCharsets.UTF_8), "HmacSHA1"));
      String expected = "sha1=" + HexFormat.of().formatHex(mac.doFinal(rawBody));
      return MessageDigest.isEqual(signature.getBytes(StandardCharsets.UTF_8), expected.getBytes(StandardCharsets.UTF_8));
    } catch (NoSuchAlgorithmException | InvalidKeyException e) {
      throw new IllegalStateException("HmacSHA1 is unavailable", e);
    }
  }

  /** The conversation's one contact's {@code external_id} (your verified user id), or null when there isn't exactly one. */
  public static String customerId(Map<String, Object> conversation) {
    if (!(map(conversation.get("contacts")).get("contacts") instanceof List<?> contacts) || contacts.size() != 1) return null;
    return map(contacts.get(0)).get("external_id") instanceof String id && !id.isEmpty() ? id : null;
  }

  /** {@code GET /conversations/{id}} as plain text. Throws on a non-2xx answer. */
  public Map<String, Object> fetchConversation(Object conversationId, String accessToken) {
    if (accessToken == null || accessToken.isEmpty()) throw new IllegalArgumentException("FinAdapter.fetchConversation needs accessToken");
    String id = URLEncoder.encode(pyStr(conversationId), StandardCharsets.UTF_8).replace("+", "%20");
    HttpRequest request =
        HttpRequest.newBuilder(URI.create(intercomApi + "/conversations/" + id + "?display_as=plaintext"))
            .timeout(TIMEOUT)
            .header("Authorization", "Bearer " + accessToken)
            .header("Accept", "application/json")
            .header("Intercom-Version", INTERCOM_VERSION)
            .GET()
            .build();
    HttpResponse<String> response;
    try {
      response = client.send(request);
    } catch (InterruptedException e) {
      Thread.currentThread().interrupt();
      throw new IllegalStateException("Intercom conversation fetch interrupted", e);
    } catch (IOException e) {
      throw new UncheckedIOException(e);
    }
    if (response.statusCode() >= 300) throw new IllegalStateException("Intercom conversation fetch failed with HTTP " + response.statusCode());
    Map<String, Object> conversation = Json.objectOrNull(response.body());
    if (conversation == null) throw new IllegalStateException("Intercom conversation fetch answered a body that is not a JSON object");
    return conversation;
  }

  // ── Ingestion ──

  /** Records for a whole conversation. Pure (ignores the store). */
  public List<AceRecord> snapshot(Map<String, Object> conversation, String ownerId) {
    String sessionId = sessionIdFor(conversation.get("id"));
    return ResponsesItems.toRecords(itemsFromConversation(conversation, includeTeammates), sessionId, agentId(), ownerId, sessionId, new HashMap<>());
  }

  /**
   * Post the conversation's messages the store has not recorded; returns how
   * many. Safe to call on every webhook for the conversation.
   */
  public int pushConversation(Map<String, Object> conversation, CallOptions call) {
    runtime.bindAuth(call == null ? null : call.auth(), null, null);
    String sessionId = sessionIdFor(conversation.get("id"));
    List<Map<String, Object>> items = itemsFromConversation(conversation, includeTeammates);
    Set<String> fresh = new HashSet<>(store.unsent(sessionId, items.stream().map(i -> (String) i.get("id")).toList()));
    items = items.stream().filter(i -> fresh.contains(i.get("id"))).toList();
    if (items.isEmpty()) return 0;
    pushItems(sessionId, items, (String) items.get(items.size() - 1).get("id"), call);
    store.add(sessionId, items.stream().map(i -> (String) i.get("id")).toList());
    return items.size();
  }

  @Override
  public void endSession(String sessionId) {
    store.forget(sessionId);
    super.endSession(sessionId);
  }

  // ── Internals ──

  private void pushItems(String sessionId, List<Map<String, Object>> items, String interactionId, CallOptions call) {
    if (items.isEmpty()) return;
    Resolved resolved = runtime.resolve(sessionId, call);
    runtime.deliver(sessionId, ResponsesItems.toRecords(items, sessionId, agentId(), resolved.owner(), interactionId, new HashMap<>()), resolved);
  }

  /** Epoch seconds as microseconds, or null (Python's {@code _when}). */
  private static Long when(Object value) {
    if (value instanceof Integer || value instanceof Long) {
      long seconds = ((Number) value).longValue();
      return seconds > 0 ? seconds * 1_000_000L : null;
    }
    if (value instanceof Number n && n.doubleValue() > 0) return Math.round(n.doubleValue() * 1_000_000);
    return null;
  }

  /** Python's {@code json.dumps} of a lookup or its answer (beans and records as their JSON). */
  static String lookupText(Object value) {
    return PyJson.dumps(Json.MAPPER.convertValue(value, Object.class));
  }

  /** Python's {@code str()} for the ids Intercom sends (a string or a number). */
  private static String pyStr(Object value) {
    return value == null ? "None" : String.valueOf(value);
  }

  @SuppressWarnings("unchecked")
  private static Map<String, Object> map(Object value) {
    return value instanceof Map<?, ?> m ? (Map<String, Object>) m : Map.of();
  }

  /** Builder for {@link FinAdapter}. */
  public static final class Builder {
    private final AdapterOptions opts;
    private SavedParts store;
    private boolean includeTeammates = true;
    private String sessionPrefix = "intercom-";
    private Transport client;
    private String intercomApi = INTERCOM_API;
    private boolean recordLookups = true;
    private ContextFormatter formatter;

    private Builder(AdapterOptions opts) {
      this.opts = Objects.requireNonNull(opts, "opts");
    }

    /** Which parts are already posted. Default: {@link MemorySavedParts} (in process). */
    public Builder store(SavedParts value) {
      store = value;
      return this;
    }

    /** Also post human teammates' replies (default true). */
    public Builder includeTeammates(boolean value) {
      includeTeammates = value;
      return this;
    }

    /** Agent Memory conversation id prefix (default {@code intercom-}). */
    public Builder sessionPrefix(String value) {
      sessionPrefix = Objects.requireNonNull(value, "sessionPrefix");
      return this;
    }

    /** Transport for Intercom calls (Python's {@code client}). Default: one that never follows redirects. */
    public Builder client(Transport value) {
      client = value;
      return this;
    }

    /** Intercom's API base URL. */
    public Builder intercomApi(String value) {
      intercomApi = Objects.requireNonNull(value, "intercomApi");
      return this;
    }

    /** Save each data connector lookup to the conversation as Fin's tool call and its result (default true). */
    public Builder recordLookups(boolean value) {
      recordLookups = value;
      return this;
    }

    /** Formats {@code context()}'s memory text. Default: {@link ContextFormatter#standard()}. */
    public Builder contextFormatter(ContextFormatter value) {
      formatter = value;
      return this;
    }

    public FinAdapter build() {
      return new FinAdapter(this);
    }
  }
}
