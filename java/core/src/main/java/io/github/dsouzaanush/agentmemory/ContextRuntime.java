// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

package io.github.dsouzaanush.agentmemory;

import io.github.dsouzaanush.agentmemory.api.ContextPackRequest;
import io.github.dsouzaanush.agentmemory.api.ContextResponse;
import io.github.dsouzaanush.agentmemory.api.Entry;
import java.lang.System.Logger.Level;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.time.Duration;
import java.util.ArrayList;
import java.util.Base64;
import java.util.Collection;
import java.util.HashMap;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.Set;
import java.util.TreeSet;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ConcurrentHashMap;
import java.util.function.Function;

/**
 * Framework-neutral plumbing shared by every adapter (the TypeScript
 * {@code ContextRuntime}): per-call connections, one {@link SessionManager} per
 * (session, connection), one owner per session, the owner's last-written
 * session as the fallback for calls without a session, the context and pack
 * reads, the per-org pack catalog, and shutdown. Thread-safe.
 *
 * <p>The tool bodies ({@link #recall}, {@link #getContextPack}, {@link #callTool})
 * never throw: every outcome is a result or a {@code status}, so a model can
 * read it.
 */
public final class ContextRuntime {
  /**
   * Records sent per conversation. Entries carry no id on the wire, so Beacon
   * can't dedupe a re-send: the runtime skips records it already sent. Past this
   * many it keeps only the latest call's records.
   */
  static final int MAX_SENT_PER_CONVERSATION = 20_000;

  /** At most this many orgs' catalogs are kept; the least recently used is dropped and fetched again. */
  static final int MAX_CATALOGS = 1_000;

  /** While no catalog has loaded, how often a turn tries the fetch again. */
  static final Duration CATALOG_RETRY = Duration.ofSeconds(30);

  /** The catalog block before any pack is known. */
  static final String EMPTY_PACK_LIST = ToolSpecs.CONTEXT_PACK_LIST_MARKER + "\n{}";

  private static final char SEP = '\u0000';

  /** Where a call goes: its session (may be null), owner and connection. */
  public record Resolved(String sessionId, String owner, Connection conn) {}

  /** Pack-tool settings: the ids it advertises, fixed params, and its timeout. */
  public record PackToolOptions(List<String> validPackIds, Map<String, Object> paramDefaults, Duration timeout) {
    public PackToolOptions {
      validPackIds = validPackIds == null ? List.of() : List.copyOf(validPackIds);
      paramDefaults = paramDefaults == null ? Map.of() : Map.copyOf(paramDefaults);
    }

    public static PackToolOptions none() {
      return new PackToolOptions(List.of(), Map.of(), null);
    }
  }

  /** What the recall tool answers when there is no owner, connection or conversation. */
  public enum OnMiss {
    /** {@code {"status": "not_ready", "message": ...}}. */
    NOT_READY,
    /** An empty context, {@code {"userContext": []}}. */
    EMPTY
  }

  private final String name;
  private final String agentId;
  private final System.Logger log;
  private final IngestionCallbacks callbacks;
  private final Map<String, Object> agentParticipantVariable;
  private final Long catalogTtlNanos;
  private final AdapterConnections connections;
  private volatile ContextMode mode;

  private final Object lock = new Object();
  private final Map<String, SessionManager> managers = new HashMap<>();
  /** One session serves one owner: the owner each session was first written for. */
  private final Map<String, String> sessionOwners = new HashMap<>();
  /** Each owner's most recently written session: where a call without a session goes. */
  private final Map<String, String> lastSessions = new HashMap<>();
  private final Set<String> opened = new HashSet<>();
  private final Set<String> catalogFetched = new HashSet<>();
  /** Context-pack catalogs, one per org (Context Service URL), least recently used first. */
  private final LinkedHashMap<String, PackCatalog> catalogs =
      new LinkedHashMap<>(16, 0.75f, true) {
        @Override
        protected boolean removeEldestEntry(Map.Entry<String, PackCatalog> eldest) {
          return size() > MAX_CATALOGS;
        }
      };
  private List<String> pinnedPackIds = List.of();
  private final Map<String, CompletableFuture<String>> seeds = new HashMap<>();
  /** The payload a session's auto-seed read, served once to the first recall (keyed by session and connection). */
  private final Map<String, ContextResponse> seededPayloads = new HashMap<>();
  private final Map<String, Set<String>> sent = new HashMap<>();
  /** Turns being ingested in the background. */
  private final Set<CompletableFuture<?>> pendingTurns = ConcurrentHashMap.newKeySet();

  /**
   * @param name the adapter's name, used in errors and logs
   * @param agentType labels the agent in Beacon analytics ({@code AiAgentType}), e.g. "Spring AI"
   */
  public ContextRuntime(String name, String agentType, AdapterOptions opts) {
    this.name = Objects.requireNonNull(name, "name");
    this.agentId = opts.agentId;
    this.mode = opts.contextMode;
    this.callbacks = opts.callbacks;
    this.log = System.getLogger("io.github.dsouzaanush.agentmemory." + name);
    Map<String, Object> label = new LinkedHashMap<>();
    if (opts.agentParticipantVariable != null) {
      label.putAll(opts.agentParticipantVariable);
    } else {
      label.put("AiAgentType", agentType);
      label.put("AiAgentApiName", opts.agentId);
      label.put("AiAgentVersionApiName", "v1");
      label.put("AiAgentTemplateApiName", "default");
    }
    this.agentParticipantVariable = java.util.Collections.unmodifiableMap(label);
    this.catalogTtlNanos = opts.contextPackCatalogTtl == null ? null : opts.contextPackCatalogTtl.toNanos();
    this.connections =
        new AdapterConnections(name, opts.dataspace, opts.ownerType, opts.timeout, opts.transport, this::closeConnection);
  }

  public String name() {
    return name;
  }

  public String agentId() {
    return agentId;
  }

  public AdapterConnections connections() {
    return connections;
  }

  System.Logger log() {
    return log;
  }

  // ── Owners ──

  private PerCallAuth requireAuth(PerCallAuth auth) {
    if (auth == null) {
      throw new IllegalArgumentException(
          name + ": auth is required: pass the signed-in user's UserContextAuth, "
              + "or a ContextAuth / ApiKeyAuth with the end user's xid, on this call.");
    }
    return auth;
  }

  /** The auth's owner without any network call: {@code xid}, or the user's id (null until its first exchange). */
  private static String knownOwner(PerCallAuth auth) {
    if (auth instanceof UserContextAuth user) {
      String id = user.userId();
      return id == null || id.isEmpty() ? null : id;
    }
    if (auth instanceof ContextAuth c) return c.xid();
    return ((ApiKeyAuth) auth).xid();
  }

  /**
   * The owner of a call made with {@code auth}. A ContextAuth / ApiKeyAuth: its
   * {@code xid} ({@code ownerId} is ignored). A UserContextAuth: the signed-in
   * user (runs the token exchange if needed), and {@code ownerId} must equal it.
   */
  private String userOwner(PerCallAuth auth, String ownerId) {
    if (!(auth instanceof UserContextAuth user)) return knownOwner(auth);
    user.getToken();
    String owner = user.userId();
    if (owner == null || owner.isEmpty()) throw new IllegalStateException(name + ": the token exchange returned no user id");
    checkOwnerId(ownerId, owner);
    return owner;
  }

  private void checkOwnerId(String ownerId, String userId) {
    if (ownerId != null && !ownerId.equals(userId)) {
      throw new IllegalArgumentException(
          name + ": ownerId doesn't match the signed-in user: with a UserContextAuth the owner is auth.userId(); "
              + "drop ownerId or pass that exact id");
    }
  }

  /** One session belongs to one owner; the same owner with a new auth (re-sign-in) is fine. */
  private void checkSessionOwner(String sessionId, String boundOwner, String owner) {
    if (boundOwner != null && !boundOwner.equals(owner)) {
      throw new IllegalArgumentException(
          name + ": session " + PyJson.dumps(sessionId) + " belongs to another owner: one session serves one owner; "
              + "use a new sessionId for this user");
    }
  }

  // ── Calls ──

  /**
   * Validate a hook's or tool's auth when it is built, so a bad call fails at
   * construction: a missing or released auth, or a known owner that doesn't
   * own {@code sessionId}. Returns the auth.
   */
  public PerCallAuth bindAuth(PerCallAuth auth, String sessionId, String ownerId) {
    PerCallAuth user = requireAuth(auth);
    connections.checkUsable(user);
    String owner = knownOwner(user);
    if (owner != null && user instanceof UserContextAuth) checkOwnerId(ownerId, owner);
    if (owner != null && sessionId != null) {
      synchronized (lock) {
        checkSessionOwner(sessionId, sessionOwners.get(sessionId), owner);
      }
    }
    return user;
  }

  /**
   * Resolve a call: its owner (from the auth), connection, and session. Without
   * {@code sessionId} the call goes to the owner's last-written session (never
   * another owner's), or none. Throws for a missing or released auth and for a
   * session that belongs to another owner.
   */
  public Resolved resolve(String sessionId, CallOptions call) {
    return resolve(sessionId, call, true);
  }

  public Resolved resolve(String sessionId, CallOptions call, boolean fallback) {
    PerCallAuth auth = requireAuth(call == null ? null : call.auth());
    connections.checkUsable(auth);
    String owner = userOwner(auth, call.ownerId());
    Connection conn = connections.connection(auth);
    synchronized (lock) {
      String sid = sessionId != null ? sessionId : fallback ? lastSessions.get(owner) : null;
      if (sid != null) checkSessionOwner(sid, sessionOwners.get(sid), owner);
      return new Resolved(sid, owner, conn);
    }
  }

  /** Record {@code owner} as the session's owner (a session serves one owner); throws if another owns it. */
  public void claimSession(String sessionId, String owner) {
    synchronized (lock) {
      checkSessionOwner(sessionId, sessionOwners.get(sessionId), owner);
      sessionOwners.putIfAbsent(sessionId, owner);
    }
  }

  /** The resolved session, or a throw when the owner has none yet. */
  public String requireSession(Resolved resolved) {
    if (resolved.sessionId() == null) {
      throw new IllegalStateException(name + ": no sessionId given and this owner has no session yet; pass sessionId");
    }
    return resolved.sessionId();
  }

  /** The session's manager on {@code conn}, created on first use; writing to it makes it the owner's last session. */
  public SessionManager manager(String sessionId, String owner, Connection conn) {
    if (conn.closed()) throw new IllegalStateException(name + ": this connection was released or the adapter closed");
    String key = sessionId + SEP + conn.key();
    synchronized (lock) {
      // Rechecked under the lock release() removes managers under, so none is created for a released connection.
      if (conn.closed()) throw new IllegalStateException(name + ": this connection was released or the adapter closed");
      // Checked under the lock that records the owner, so two owners racing on a new session can't both pass.
      checkSessionOwner(sessionId, sessionOwners.get(sessionId), owner);
      SessionManager manager = managers.get(key);
      if (manager == null) {
        manager =
            SessionManager.builder()
                .client(conn.client())
                .agentId(agentId)
                .ownerId(owner)
                .ownerType(conn.ownerType())
                .sessionId(sessionId)
                .callbacks(callbacks)
                .agentParticipantVariable(agentParticipantVariable)
                .build();
        sessionOwners.putIfAbsent(sessionId, owner);
        managers.put(key, manager);
      }
      lastSessions.put(owner, sessionId);
      return manager;
    }
  }

  /**
   * Schedule delivery (non-blocking) of the records this conversation hasn't
   * sent yet, and return them. User records without a participant are the
   * owner's. Lifecycle is created lazily.
   */
  public List<AceRecord> ingest(String sessionId, List<AceRecord> records, CallOptions call) {
    if (records.isEmpty()) return List.of();
    Resolved resolved = resolve(sessionId, call);
    return deliver(requireSession(resolved), records, resolved);
  }

  /** {@link #ingest} for an already-resolved call. */
  public List<AceRecord> deliver(String sessionId, List<AceRecord> records, Resolved resolved) {
    List<AceRecord> owned = new ArrayList<>(records.size());
    for (AceRecord r : records) {
      owned.add(
          AceRecord.USER_MESSAGE.equals(r.eventType()) && (r.participantId() == null || r.participantId().isEmpty())
              ? r.toBuilder().participantId(resolved.owner()).build()
              : r);
    }
    List<String> keys = sentKeys(owned);
    LinkedHashMap<String, AceRecord> fresh = new LinkedHashMap<>();
    // Reserve the fresh keys under the lock, so overlapping re-sends from two threads can't both classify
    // the same records as new; schedule outside it, so no callback runs under the runtime-wide lock.
    synchronized (lock) {
      Set<String> seen = sent.computeIfAbsent(sessionId, k -> new HashSet<>());
      for (int i = 0; i < owned.size(); i++) {
        if (!seen.contains(keys.get(i))) fresh.putIfAbsent(keys.get(i), owned.get(i));
      }
      if (fresh.isEmpty()) return List.of();
      seen.addAll(fresh.keySet());
    }
    try {
      manager(sessionId, resolved.owner(), resolved.conn()).ingest(new ArrayList<>(fresh.values()));
    } catch (RuntimeException e) {
      // Not scheduled: release the reservation so the next re-send retries these records.
      synchronized (lock) {
        Set<String> seen = sent.get(sessionId);
        if (seen != null) seen.removeAll(fresh.keySet());
      }
      throw e;
    }
    synchronized (lock) {
      Set<String> seen = sent.computeIfAbsent(sessionId, k -> new HashSet<>());
      if (seen.size() > MAX_SENT_PER_CONVERSATION) {
        seen.clear();
        seen.addAll(keys);
      }
    }
    return new ArrayList<>(fresh.values());
  }

  /** Keep {@code work} (a turn ingested in the background) for {@link #release} / {@link #close} to wait on. */
  public <T> CompletableFuture<T> track(CompletableFuture<T> work) {
    pendingTurns.add(work);
    work.whenComplete((value, error) -> pendingTurns.remove(work));
    return work;
  }

  /** Wait for turns being ingested in the background. */
  public void settle() {
    for (CompletableFuture<?> work : List.copyOf(pendingTurns)) {
      try {
        work.join();
      } catch (RuntimeException ignored) {
        // Settled either way.
      }
    }
  }

  /**
   * Map and ingest one finished turn without ever throwing: the turn already
   * succeeded, so a mapping, auth or delivery problem is logged (and reported
   * to {@code callbacks.onError}) instead of failing it. {@code build} gets the owner.
   */
  public List<AceRecord> ingestTurn(String sessionId, Function<String, List<AceRecord>> build, CallOptions call) {
    try {
      Resolved resolved = resolve(sessionId, call);
      List<AceRecord> records = build.apply(resolved.owner());
      if (!records.isEmpty()) deliver(requireSession(resolved), records, resolved);
      return records;
    } catch (RuntimeException error) {
      log.log(Level.WARNING, "[" + name + "] ingesting a turn failed; the turn is unaffected: " + describe(error));
      if (callbacks != null) {
        try {
          callbacks.onError(List.of(), error, 0);
        } catch (RuntimeException ignored) {
          // A bad hook must not break the turn.
        }
      }
      return List.of();
    }
  }

  // ── Sessions ──

  /** Eagerly create the conversation (409 = already exists = success). Lifecycle is otherwise lazy. Returns the session id. */
  public String startSession(String sessionId, CallOptions call) {
    Resolved resolved = resolve(sessionId, call);
    String sid = requireSession(resolved);
    manager(sid, resolved.owner(), resolved.conn()).start();
    return sid;
  }

  /** The conversation's stored record (best-effort: null on failure or with no session). */
  public Map<String, Object> getSession(String sessionId, CallOptions call) {
    Resolved r = resolve(sessionId, call);
    if (r.sessionId() == null) return null;
    try {
      return r.conn().client().getConversation(r.sessionId(), new Caller(r.owner(), agentId), "all", r.conn().ownerType(), null, null, null);
    } catch (RuntimeException error) {
      log.log(Level.WARNING, "[" + name + "] get_session failed (best-effort): " + describe(error));
      return null;
    }
  }

  /** The owner's conversations with this agent (best-effort: empty on failure). */
  public List<Map<String, Object>> listSessions(CallOptions call) {
    Resolved r = resolve(null, call, false);
    try {
      return r.conn().client().listConversations(new Caller(r.owner(), agentId), ListFilters.ownerType(r.conn().ownerType()));
    } catch (RuntimeException error) {
      log.log(Level.WARNING, "[" + name + "] list_sessions failed for owner=" + r.owner() + " (best-effort, returning []): " + describe(error));
      return List.of();
    }
  }

  /** Forget the session's local state and drain its deliveries. Frees the id for another owner. Beacon sessions are never closed. */
  public void endSession(String sessionId) {
    String prefix = sessionId + SEP;
    List<SessionManager> closing = new ArrayList<>();
    List<PackCatalog> all;
    synchronized (lock) {
      managers.entrySet().removeIf(e -> {
        if (!e.getKey().startsWith(prefix)) return false;
        closing.add(e.getValue());
        return true;
      });
      sessionOwners.remove(sessionId);
      lastSessions.values().removeIf(sessionId::equals);
      opened.remove(sessionId);
      catalogFetched.remove(sessionId);
      seeds.keySet().removeIf(k -> k.startsWith(prefix));
      seededPayloads.keySet().removeIf(k -> k.startsWith(prefix));
      sent.remove(sessionId);
      all = new ArrayList<>(catalogs.values());
    }
    for (PackCatalog catalog : all) catalog.prompt().forget(sessionId);
    closing.forEach(SessionManager::close);
  }

  /** Close {@code auth}'s connection, draining its deliveries. Final: the auth, and hooks or tools built with it, stop working. */
  public void release(PerCallAuth auth) {
    settle();
    connections.release(auth);
  }

  /** Drain every delivery and close every connection. Call on shutdown. */
  public void close() {
    settle();
    connections.close();
    List<PackCatalog> all;
    synchronized (lock) {
      all = new ArrayList<>(catalogs.values());
    }
    for (PackCatalog catalog : all) catalog.prompt().clear();
  }

  private void closeConnection(Connection conn) {
    String suffix = SEP + conn.key();
    List<SessionManager> closing = new ArrayList<>();
    synchronized (lock) {
      managers.entrySet().removeIf(e -> {
        if (!e.getKey().endsWith(suffix)) return false;
        closing.add(e.getValue());
        return true;
      });
      seeds.keySet().removeIf(k -> k.endsWith(suffix));
      seededPayloads.keySet().removeIf(k -> k.endsWith(suffix));
    }
    closing.forEach(SessionManager::close);
  }

  // ── Context mode ──

  public ContextMode contextMode() {
    return mode;
  }

  public void setContextMode(ContextMode next) {
    Objects.requireNonNull(next, "contextMode");
    if (next != mode) log.log(Level.INFO, "[" + name + "] context_mode: " + mode + " → " + next + " (runtime toggle)");
    mode = next;
  }

  /** Claim the conversation's first-turn slot; true when this is that turn and the mode is AUTO. */
  public boolean shouldSeed(String sessionId) {
    boolean isOpen;
    synchronized (lock) {
      isOpen = opened.add(sessionId);
    }
    return isOpen && mode == ContextMode.AUTO;
  }

  /**
   * On a session's first turn in AUTO mode, read its context and keep it for
   * the turn's first recall call (one Beacon round-trip saved). Best-effort;
   * claims the slot either way.
   */
  public void seedForRecall(Resolved resolved) {
    if (resolved.sessionId() == null || !shouldSeed(resolved.sessionId())) return;
    ContextResponse context = read(resolved);
    if (context != null) {
      synchronized (lock) {
        seededPayloads.put(resolved.sessionId() + SEP + resolved.conn().key(), context);
      }
    }
  }

  /** Context for the conversation's first turn in AUTO mode, else "". Claims the slot either way. */
  public String seedContext(Resolved resolved, ContextFormatter formatter) {
    if (resolved.sessionId() == null || !shouldSeed(resolved.sessionId())) return "";
    ContextResponse context = read(resolved);
    return context == null ? "" : (formatter == null ? ContextFormatter.standard() : formatter).format(context);
  }

  /**
   * Context for every turn of the conversation in AUTO mode, for frameworks
   * that rebuild the prompt each call and keep nothing: one read per
   * (session, connection), cached, shared by concurrent callers.
   */
  public String seededContext(Resolved resolved, ContextFormatter formatter) {
    if (mode != ContextMode.AUTO || resolved.sessionId() == null) return "";
    String key = resolved.sessionId() + SEP + resolved.conn().key();
    CompletableFuture<String> seed;
    boolean mine = false;
    synchronized (lock) {
      seed = seeds.get(key);
      if (seed == null) {
        seed = new CompletableFuture<>();
        seeds.put(key, seed);
        mine = true;
      }
    }
    if (mine) {
      try {
        ContextResponse context = read(resolved);
        seed.complete(context == null ? "" : (formatter == null ? ContextFormatter.standard() : formatter).format(context));
      } catch (RuntimeException e) {
        // As Python's seeded_context: continue without context, and don't cache the failure (the next turn reads again).
        log.log(Level.WARNING, "[" + name + "] context seeding failed [session=" + resolved.sessionId().substring(0, Math.min(8, resolved.sessionId().length())) + "]; continuing without it", e);
        synchronized (lock) {
          seeds.remove(key, seed);
        }
        seed.complete("");
      } finally {
        // An Error gets here with the seed still open: never leave concurrent callers waiting on it.
        if (!seed.isDone()) {
          synchronized (lock) {
            seeds.remove(key, seed);
          }
          seed.completeExceptionally(new IllegalStateException(name + ": context seeding failed"));
        }
      }
    }
    return seed.join();
  }

  // ── Reads ──

  /** The conversation's context (best-effort: null on failure or with no session). */
  public ContextResponse getContext(String sessionId, CallOptions call) {
    return read(resolve(sessionId, call));
  }

  /** {@link #getContext} for an already-resolved call. */
  public ContextResponse read(Resolved r) {
    if (r.sessionId() == null) return null;
    try {
      return r.conn().client().getContext(r.sessionId(), r.owner(), agentId, r.conn().ownerType());
    } catch (RuntimeException error) {
      log.log(Level.WARNING, "[" + name + "] get_context failed (best-effort): " + describe(error));
      return null;
    }
  }

  /**
   * Body of the recall tool, as a JSON-ready map. Never throws: a released
   * auth, another owner's session or no session yet answer {@code not_ready}
   * (or an empty context with {@link OnMiss#EMPTY}).
   */
  public Map<String, Object> recall(String sessionId, CallOptions call, String topic, OnMiss onMiss) {
    Resolved resolved;
    try {
      resolved = resolve(sessionId, call);
    } catch (RuntimeException error) {
      log.log(Level.INFO, "[" + name + "] " + ToolSpecs.RECALL_TOOL_NAME + ": topic=" + PyJson.dumps(topic) + " → not_ready (" + describe(error) + ")");
      return miss(onMiss, "Context recall is not available for this turn — no owner or open connection.");
    }
    if (resolved.sessionId() == null) {
      return miss(onMiss, "Context recall is not available for this turn — there is no conversation yet.");
    }
    // The turn's first recall serves what the auto-seed read; later recalls read live.
    ContextResponse seeded;
    synchronized (lock) {
      seeded = seededPayloads.remove(resolved.sessionId() + SEP + resolved.conn().key());
    }
    ContextResponse context = seeded != null ? seeded : read(resolved);
    boolean has = context != null && !context.entries().isEmpty();
    // Audit actor + target + outcome only — never the payload.
    log.log(
        Level.INFO,
        "[" + name + "] " + ToolSpecs.RECALL_TOOL_NAME + ": owner=" + resolved.owner() + " session_id=" + resolved.sessionId()
            + " topic=" + PyJson.dumps(topic) + " → has_context=" + has);
    return context == null ? emptyContext() : Json.toMap(context);
  }

  private static Map<String, Object> miss(OnMiss onMiss, String message) {
    if (onMiss == OnMiss.EMPTY) return emptyContext();
    Map<String, Object> out = new LinkedHashMap<>();
    out.put("status", "not_ready");
    out.put("message", message);
    return out;
  }

  private static Map<String, Object> emptyContext() {
    Map<String, Object> out = new LinkedHashMap<>();
    out.put("userContext", new ArrayList<>());
    return out;
  }

  /** Arguments of one context-pack call; every field may be null. */
  public record PackCall(
      Object params, Object version, String query, Map<String, Object> paramDefaults, Duration timeout, Collection<String> fallbackIds) {
    public static PackCall of(Object params, Object version) {
      return new PackCall(params, version, null, null, null, null);
    }
  }

  /**
   * Body of the context-pack tool, as a JSON-ready map. Never throws; every
   * outcome is a {@code status}: {@code ok}, {@code pack_removed},
   * {@code invalid_pack}, {@code invalid_version}, {@code version_expired} or
   * {@code not_ready}. The owner is bound here, never by the model.
   * {@code params} is the model's parameter object (or JSON object text);
   * {@code version} the catalog version it pinned, filled in from the catalog
   * when omitted.
   */
  public Map<String, Object> getContextPack(String sessionId, CallOptions call, String contextPackId, PackCall opts) {
    PackCall o = opts == null ? PackCall.of(null, null) : opts;
    if (o.version() != null && !ToolSpecs.isInteger(o.version())) {
      // A bad value must never pass as "omitted", which would bypass versioning.
      return result(
          "invalid_version",
          contextPackId,
          "message",
          "`context_pack_version` must be an integer from the catalog's `version` field. "
              + "Re-call with the integer value, or omit it if the catalog entry has no version.");
    }
    Resolved resolved;
    try {
      resolved = resolve(sessionId, call);
    } catch (RuntimeException error) {
      // The reason can name owners; keep it out of the model's view.
      log.log(Level.INFO, "[" + name + "] " + ToolSpecs.CONTEXT_PACK_TOOL_NAME + ": no connection (" + describe(error) + ")");
      return notReady(contextPackId, "no open connection for this turn");
    }
    if (resolved.sessionId() == null) return notReady(contextPackId, "no session for this owner yet");
    PackCatalog catalog = catalogFor(resolved.conn());
    catalog.seedPinned();
    // The newest version the SDK knows wins over an omitted or older one.
    Integer version =
        ToolSpecs.resolvePackVersion(o.version() == null ? null : ((Number) o.version()).intValue(), catalog.versions().get(contextPackId));

    // Fallback ids stand in only until the server has listed packs; after that its list is authoritative, even when empty.
    Set<String> known = catalog.allowedIds();
    Collection<String> allowedIds =
        !known.isEmpty() || catalog.serverSeen() ? known : o.fallbackIds() == null ? List.of() : o.fallbackIds();
    Set<String> removed = catalog.removed();
    if (removed.contains(contextPackId)) {
      log.log(Level.INFO, "[" + name + "] " + ToolSpecs.CONTEXT_PACK_TOOL_NAME + ": " + PyJson.dumps(contextPackId) + " was removed");
      return ToolSpecs.packRemovedResult(contextPackId, allowedIds.stream().filter(id -> !removed.contains(id)).toList());
    }
    // No catalog has loaded and nothing is pinned: retrieval isn't ready, rather than the pack invalid.
    if (allowedIds.isEmpty() && !catalog.loaded()) return notReady(contextPackId, "context-pack catalog not loaded yet");
    List<String> allowed = new ArrayList<>(new TreeSet<>(allowedIds));
    if (!allowed.contains(contextPackId)) {
      log.log(Level.INFO, "[" + name + "] " + ToolSpecs.CONTEXT_PACK_TOOL_NAME + ": invalid pack id " + PyJson.dumps(contextPackId));
      Map<String, Object> out = result("invalid_pack", contextPackId, "valid_pack_ids", allowed);
      out.put("message", "'" + contextPackId + "' is not an available context pack. Valid pack ids: " + String.join(", ", allowed) + ".");
      return out;
    }
    // Blank values are dropped so a data need that requires them is skipped, not queried empty.
    Map<String, Object> params = ToolSpecs.contextPackParams(o.params(), o.query() == null ? "" : o.query(), o.paramDefaults());
    Map<String, Object> payload;
    try {
      payload =
          resolved.conn().client().getContextPack(
              new ContextPackRequest(
                  resolved.sessionId(), resolved.owner(), resolved.conn().ownerType(), agentId, contextPackId, params, version),
              o.timeout() == null ? ToolSpecs.CONTEXT_PACK_TIMEOUT : o.timeout());
    } catch (RuntimeException error) {
      if (Retry.isPackRemoved(error)) {
        log.log(Level.INFO, "[" + name + "] " + ToolSpecs.CONTEXT_PACK_TOOL_NAME + ": " + PyJson.dumps(contextPackId) + " gone on the server");
        catalog.forget(contextPackId);
        Set<String> gone = catalog.removed();
        return ToolSpecs.packRemovedResult(contextPackId, catalog.allowedIds().stream().filter(id -> !gone.contains(id)).toList());
      }
      // Full error to the log; only its type reaches the model (messages can carry URLs or upstream text).
      log.log(Level.WARNING, "[" + name + "] " + ToolSpecs.CONTEXT_PACK_TOOL_NAME + ": " + PyJson.dumps(contextPackId) + " request failed: " + describe(error));
      return notReady(contextPackId, "request failed: " + error.getClass().getSimpleName());
    }
    ToolSpecs.VersionMismatch mismatch = ToolSpecs.versionMismatchEntry(payload);
    if (mismatch != null) {
      log.log(
          Level.INFO,
          "[" + name + "] " + ToolSpecs.CONTEXT_PACK_TOOL_NAME + ": " + PyJson.dumps(contextPackId) + " → version_expired (requested="
              + version + ", latest=" + mismatch.version() + ")");
      // So the next call, and the next catalog block, carry the fresh version.
      catalog.patchVersion(contextPackId, mismatch.version());
      Map<String, Object> out = result("version_expired", contextPackId, "requested_version", version);
      out.put("latest_version", mismatch.version());
      out.put("latest", mismatch.entry());
      out.put(
          "message",
          "The pack has been republished since this agent saw the catalog. Review the `latest` description, then "
              + "retry get_context_pack with context_pack_version=latest_version if the new data needs still cover your plan.");
      return out;
    }
    log.log(Level.INFO, "[" + name + "] " + ToolSpecs.CONTEXT_PACK_TOOL_NAME + ": " + PyJson.dumps(contextPackId) + " → ok");
    // The version stamp tells the model, from history alone, which revision this result holds.
    Map<String, Object> out = new LinkedHashMap<>();
    out.put("status", "ok");
    out.put("context_pack_id", contextPackId);
    if (version != null) out.put("context_pack_version", version);
    out.put("context", payload);
    return out;
  }

  private static Map<String, Object> result(String status, String packId, String key, Object value) {
    Map<String, Object> out = new LinkedHashMap<>();
    out.put("status", status);
    out.put("context_pack_id", packId);
    out.put(key, value);
    return out;
  }

  private Map<String, Object> notReady(String packId, String detail) {
    log.log(Level.INFO, "[" + name + "] " + ToolSpecs.CONTEXT_PACK_TOOL_NAME + ": " + PyJson.dumps(packId) + " → not_ready (" + detail + ")");
    Map<String, Object> out =
        result(
            "not_ready",
            packId,
            "message",
            "Context pack retrieval is a preview capability and is not available in this environment yet. "
                + "Fall back to the context you already have.");
    out.put("detail", detail);
    return out;
  }

  /**
   * Run a memory tool by name, for frameworks that hand back raw tool calls.
   * {@code args} is a map or JSON text. Null when {@code name} is not a memory
   * tool. Never throws for a bad call: every outcome is a result or a status.
   */
  public Map<String, Object> callTool(String toolName, Object args, String sessionId, CallOptions call, PackToolOptions packs) {
    if (!ToolSpecs.RECALL_TOOL_NAME.equals(toolName) && !ToolSpecs.CONTEXT_PACK_TOOL_NAME.equals(toolName)) return null;
    Map<String, Object> input = toolInput(args);
    if (ToolSpecs.RECALL_TOOL_NAME.equals(toolName)) {
      Object topic = input.get("topic");
      return recall(sessionId, call, topic == null ? "" : String.valueOf(topic), OnMiss.EMPTY);
    }
    PackToolOptions p = packs == null ? PackToolOptions.none() : packs;
    Object id = input.get("context_pack_id");
    return getContextPack(
        sessionId,
        call,
        id == null ? "" : String.valueOf(id),
        new PackCall(
            input.get("params"),
            input.get("context_pack_version"),
            null,
            p.paramDefaults(),
            p.timeout() == null ? ToolSpecs.CONTEXT_PACK_TIMEOUT : p.timeout(),
            p.validPackIds()));
  }

  /** A tool call's arguments as a map: an object, or JSON object text; anything else is no arguments. */
  static Map<String, Object> toolInput(Object args) {
    Object parsed = args;
    if (args instanceof String text) {
      try {
        parsed = Json.MAPPER.readValue(text.isBlank() ? "{}" : text, Object.class);
      } catch (com.fasterxml.jackson.core.JsonProcessingException e) {
        parsed = null; // Not JSON: no arguments.
      }
    }
    Map<String, Object> out = new LinkedHashMap<>();
    if (parsed instanceof Map<?, ?> map) map.forEach((k, v) -> out.put(String.valueOf(k), v));
    return out;
  }

  /** The agent's pack list from Beacon (best-effort: null on failure). */
  public List<Map<String, Object>> getContextPackList(CallOptions call) {
    Resolved r = resolve(null, call, false);
    try {
      return r.conn().client().getContextPackList(agentId);
    } catch (RuntimeException error) {
      log.log(Level.WARNING, "[" + name + "] get_context_pack_list failed (best-effort): " + describe(error));
      return null;
    }
  }

  /**
   * Refresh the per-org catalog from the server: on each session's first turn,
   * on any turn once it is older than {@code contextPackCatalogTtl} (when set),
   * and every {@link #CATALOG_RETRY} while no fetch has loaded. A failure keeps
   * the cached catalog (or the pinned ids) and waits for the next one.
   */
  public PackCatalog refreshCatalog(Resolved resolved) {
    PackCatalog catalog = catalogFor(resolved.conn());
    String sid = resolved.sessionId();
    if (sid == null) return catalog;
    boolean isOpen;
    synchronized (lock) {
      isOpen = catalogFetched.add(sid);
    }
    synchronized (catalog) {
      long fetchedAt = catalog.fetchedAtNanos();
      boolean missing = !catalog.loaded() && (fetchedAt < 0 || System.nanoTime() - fetchedAt >= CATALOG_RETRY.toNanos());
      if (!isOpen && !missing && !catalog.isStale(catalogTtlNanos)) return catalog;
      // Set before the fetch: a failed refresh waits a full TTL before the next (and concurrent turns skip it).
      catalog.markFetched();
    }
    List<Map<String, Object>> list;
    try {
      list = resolved.conn().client().getContextPackList(agentId);
    } catch (RuntimeException error) {
      log.log(Level.WARNING, "[" + name + "] context pack list fetch failed; keeping the current catalog: " + describe(error));
      catalog.fetchFailed();
      return catalog;
    }
    if (list != null) catalog.update(list);
    else catalog.fetchFailed();
    return catalog;
  }

  /**
   * The context-pack catalog for {@code conn}'s org (keyed by its Context
   * Service URL; created on first use, starting from the pinned ids). One fetch
   * serves every user of that org. Without a connection, or when its URL can't
   * be discovered, the catalog keyed "".
   */
  public PackCatalog catalogFor(Connection conn) {
    String key = "";
    if (conn != null) {
      try {
        key = conn.client().baseUrl();
      } catch (RuntimeException e) {
        // The URL comes from the token exchange; a failed one keeps the shared catalog.
      }
    }
    synchronized (lock) {
      PackCatalog catalog = catalogs.get(key);
      if (catalog == null) {
        catalog = new PackCatalog();
        if (!pinnedPackIds.isEmpty()) catalog.pin(pinnedPackIds, name);
        catalogs.put(key, catalog);
      }
      return catalog;
    }
  }

  /**
   * The context-pack instruction (when the catalog lists a pack) and the
   * {@code [Available context packs]} block ({@code {}} when empty) for this
   * turn's instructions, as the official adapters add them in either context
   * mode. Refreshes the catalog on the session's first turn and once it is stale.
   */
  public String contextPackBlock(Resolved resolved) {
    PackCatalog catalog = refreshCatalog(resolved);
    List<String> parts = new ArrayList<>(2);
    if (!catalog.allowedIds().isEmpty() && resolved.sessionId() != null) {
      parts.add(catalog.prompt().get(resolved.sessionId(), resolved.conn().client()));
    }
    String block = catalog.block();
    parts.add(block.isEmpty() ? EMPTY_PACK_LIST : block);
    return String.join("\n\n", parts);
  }

  /**
   * Declare the pack tool's ids for every org's catalog. One adapter has one
   * pinned set: a different second set throws (build a second adapter). An
   * empty set leaves the pins as they are.
   */
  public void pinPacks(List<String> validPackIds, String adapter) {
    List<String> next = List.copyOf(validPackIds);
    if (next.isEmpty()) return;
    List<PackCatalog> all;
    synchronized (lock) {
      if (!pinnedPackIds.isEmpty() && !pinnedPackIds.equals(next)) {
        throw new IllegalStateException(
            adapter + ": the context-pack tool was already built with pinned ids " + PyJson.dumps(pinnedPackIds)
                + "; a second set " + PyJson.dumps(next) + " would change the catalog under the first tool. Build a second adapter for it.");
      }
      pinnedPackIds = next;
      all = new ArrayList<>(catalogs.values());
    }
    for (PackCatalog catalog : all) catalog.pin(next, adapter);
  }

  /**
   * The context-pack instruction pinned for {@code sessionId}: the server's
   * copy, fetched on the session's first call through the auth's connection, or
   * the bundled {@link ToolSpecs#CONTEXT_PACK_INSTRUCTION}. Without an auth, the
   * bundled text.
   */
  public String getContextPackInstruction(String sessionId, CallOptions call) {
    if (call == null || call.auth() == null) {
      if (connections.closed()) throw new IllegalStateException(name + ": the adapter is closed");
      return ToolSpecs.CONTEXT_PACK_INSTRUCTION;
    }
    Resolved r = resolve(sessionId, call, false);
    return catalogFor(r.conn()).prompt().get(sessionId, r.conn().client());
  }

  // ── Helpers ──

  /**
   * Each record's identity for skipping re-sends: its id plus the entry it
   * puts on the wire, minus the timestamp (a re-mapped history is stamped again).
   */
  static List<String> sentKeys(List<AceRecord> records) {
    List<Entry> entries = Entries.toEntries(records, "");
    List<String> keys = new ArrayList<>(records.size());
    for (int i = 0; i < records.size(); i++) {
      Map<String, Object> wire = Json.toMap(entries.get(i));
      wire.remove("timestamp");
      MessageDigest sha1 = sha1();
      sha1.update(String.valueOf(records.get(i).eventId()).getBytes(StandardCharsets.UTF_8));
      sha1.update(Json.write(wire).getBytes(StandardCharsets.UTF_8));
      keys.add(Base64.getEncoder().encodeToString(sha1.digest()));
    }
    return keys;
  }

  private static MessageDigest sha1() {
    try {
      return MessageDigest.getInstance("SHA-1");
    } catch (NoSuchAlgorithmException e) {
      throw new IllegalStateException("SHA-1 is required by every Java platform", e);
    }
  }

  /** Interaction id for one turn: {@code turn-} + 12 hex characters (every SDK). */
  public static String newTurnId() {
    return "turn-" + UUID.randomUUID().toString().replace("-", "").substring(0, 12);
  }

  static String describe(Throwable error) {
    return error.getClass().getSimpleName() + ": " + error.getMessage();
  }
}
