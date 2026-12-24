// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

package io.github.dsouzaanush.agentmemory;

import io.github.dsouzaanush.agentmemory.api.AddEntriesRequest;
import io.github.dsouzaanush.agentmemory.api.Channel;
import io.github.dsouzaanush.agentmemory.api.CreateConversationRequest;
import io.github.dsouzaanush.agentmemory.api.CreateSessionRequest;
import io.github.dsouzaanush.agentmemory.api.Entry;
import io.github.dsouzaanush.agentmemory.api.OwnerType;
import io.github.dsouzaanush.agentmemory.api.SessionParticipant;
import java.lang.System.Logger.Level;
import java.time.Duration;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.concurrent.atomic.AtomicInteger;

/**
 * One conversation's delivery to Beacon: the Python {@code AsyncSessionManager}.
 *
 * <p>{@link #ingest} never blocks: it queues the records and returns. Batches of
 * one conversation are sent in order, on a background thread, with the shared
 * retry policy. The lifecycle (conversation, session, agent participant) is
 * created lazily on the first non-empty batch, with 409 treated as success.
 * {@link #close} drains queued deliveries (30 s budget) and is local cleanup
 * only: no Beacon call. Thread-safe.
 */
public final class SessionManager implements AutoCloseable {
  private static final int MAX_PENDING = 1000;

  /** Beacon rejects a request over 200 KB; Python's {@code _MAX_PAYLOAD_BYTES} leaves room for the wrapper. */
  static final int MAX_PAYLOAD_BYTES = 180 * 1024;
  private static final Duration CLOSE_BUDGET = Duration.ofSeconds(30);
  private static final System.Logger LOG = System.getLogger(SessionManager.class.getName());
  /** Shared by every manager; daemon threads, so pending work never keeps a JVM alive. */
  private static final ExecutorService DELIVERY =
      Executors.newCachedThreadPool(
          r -> {
            Thread t = new Thread(r, "agent-memory-delivery");
            t.setDaemon(true);
            return t;
          });

  private final ContextClient client;
  private final String agentId;
  private final OwnerType ownerType;
  private final IngestionCallbacks callbacks;
  private final String name;
  private final Channel channel;
  private final Map<String, String> variable;
  private final Map<String, Object> agentParticipantVariable;
  private final AtomicInteger pending = new AtomicInteger();
  private final Object lifecycleLock = new Object();
  private volatile String ownerId;
  private volatile String sessionId;
  private volatile boolean started;
  private volatile boolean closed;
  /** The last queued delivery; the next one runs after it, so batches keep their order. */
  private CompletableFuture<Void> tail = CompletableFuture.completedFuture(null);

  private SessionManager(Builder b) {
    this.client = Objects.requireNonNull(b.client, "client");
    this.agentId = Objects.requireNonNull(b.agentId, "agentId");
    this.ownerId = Objects.requireNonNull(b.ownerId, "ownerId");
    this.ownerType = b.ownerType == null ? OwnerType.INDIVIDUAL : b.ownerType;
    this.sessionId = b.sessionId;
    this.callbacks = b.callbacks == null ? new IngestionCallbacks() {} : b.callbacks;
    this.name = b.name;
    this.channel = b.channel;
    this.variable = b.variable;
    this.agentParticipantVariable = b.agentParticipantVariable;
  }

  public static Builder builder() {
    return new Builder();
  }

  public String agentId() {
    return agentId;
  }

  public OwnerType ownerType() {
    return ownerType;
  }

  public String ownerId() {
    return ownerId;
  }

  /** Null until given or taken from the first ingested record. Used as both conversation and session id. */
  public String sessionId() {
    return sessionId;
  }

  /** Whether the conversation lifecycle has been created in Beacon. */
  public boolean started() {
    return started;
  }

  /** Re-scope to another owner. Only before the lifecycle starts: afterwards writes would split owners. */
  public void setOwner(String newOwnerId) {
    synchronized (lifecycleLock) {
      if (started) throw new IllegalStateException("Cannot change the owner after the conversation was created");
      ownerId = Objects.requireNonNull(newOwnerId, "ownerId");
    }
  }

  /**
   * Queue delivery of {@code records} and return at once. Throws if the manager
   * is closed, or if the first record belongs to another session than the one
   * this manager is bound to (as Python's {@code AsyncSessionManager.ingest}).
   */
  public void ingest(List<AceRecord> records) {
    if (closed) throw new IllegalStateException("Session already closed");
    if (records.isEmpty()) return;
    List<AceRecord> batch = List.copyOf(records);
    IllegalStateException saturated = null;
    synchronized (this) {
      // Checked under the lock close() takes its final snapshot under, so no delivery is queued after it.
      if (closed) throw new IllegalStateException("Session already closed");
      String first = batch.get(0).sessionId();
      if (sessionId == null) {
        sessionId = first;
      } else if (first != null && !first.isEmpty() && !first.equals(sessionId)) {
        throw new IllegalArgumentException(
            "Record session_id=" + first + " does not match this manager's session_id=" + sessionId + "; managers are bound to a single session.");
      }
      if (pending.get() >= MAX_PENDING) {
        saturated = new IllegalStateException("Dropped " + batch.size() + " records: " + MAX_PENDING + " deliveries already queued");
      } else {
        pending.incrementAndGet();
        // exceptionally(): a failed stage must never stop the stages queued after it.
        tail =
          tail.exceptionally(e -> null).thenRunAsync(
              () -> {
                try {
                  deliver(batch);
                } finally {
                  pending.decrementAndGet();
                }
              },
              DELIVERY);
      }
    }
    if (saturated != null) {
      // Reported outside the lock: a callback must not hold up other ingests.
      IllegalStateException error = saturated;
      LOG.log(Level.ERROR, "[agentic-context] " + error.getMessage());
      safe(() -> callbacks.onError(batch, error, 0));
    }
  }

  /** Create the conversation, session and agent participant now (409 = already exists = success). */
  public void start() {
    String sid = sessionId;
    if (sid == null) throw new IllegalStateException("start() needs a sessionId");
    synchronized (lifecycleLock) {
      if (started) return;
      ensureLifecycle(sid);
      started = true;
    }
  }

  /** Register more participants on the conversation (created first if needed). */
  public void addParticipants(List<SessionParticipant> participants) {
    start();
    client.addParticipants(caller(), sessionId, sessionId, participants);
  }

  /** Block until every queued delivery has finished. */
  public void flush() {
    CompletableFuture<Void> last;
    synchronized (this) {
      last = tail;
    }
    last.join();
  }

  /** Drain queued deliveries (30 s budget). Idempotent. No Beacon call. */
  @Override
  public void close() {
    CompletableFuture<Void> last;
    synchronized (this) {
      if (closed) return;
      closed = true;
      last = tail;
    }
    try {
      last.get(CLOSE_BUDGET.toMillis(), TimeUnit.MILLISECONDS);
    } catch (TimeoutException e) {
      LOG.log(Level.WARNING, "[agentic-context] close: deliveries still queued after {0} s", CLOSE_BUDGET.toSeconds());
    } catch (InterruptedException e) {
      Thread.currentThread().interrupt();
    } catch (ExecutionException e) {
      // deliver() reports its own failures through the callbacks.
    }
  }

  // ── internals ──

  private Caller caller() {
    return new Caller(ownerId, agentId);
  }

  private void deliver(List<AceRecord> records) {
    List<List<Entry>> chunks;
    try {
      chunks = chunk(Entries.toEntries(records, ownerId), MAX_PAYLOAD_BYTES);
    } catch (RuntimeException e) {
      // A record that can't be mapped or serialized is reported, never left to fail the queue.
      LOG.log(Level.ERROR, "[agentic-context] could not prepare {0} records for delivery: {1}", records.size(), describe(e));
      safe(() -> callbacks.onError(records, e, 1));
      return;
    }
    int status = 0;
    for (List<Entry> chunk : chunks) {
      Integer sent = deliverChunk(records, chunk);
      if (sent == null) return; // reported through onError
      status = sent;
    }
    int last = status;
    safe(() -> callbacks.onSuccess(records, last));
  }

  /** One request's worth of entries, with the retry policy; the HTTP status, or null once onError has fired. */
  private Integer deliverChunk(List<AceRecord> records, List<Entry> chunk) {
    for (int attempt = 0; ; attempt++) {
      try {
        start();
        String sid = sessionId;
        return client.addEntries(caller(), sid, new AddEntriesRequest(sid, ownerId, chunk)).status();
      } catch (RuntimeException e) {
        if (!Retry.isRetryable(e) || attempt >= Retry.MAX_RETRIES) {
          int attempts = attempt + 1;
          LOG.log(Level.ERROR, "[agentic-context] delivery of {0} records failed after {1} attempts: {2}", records.size(), attempts, describe(e));
          safe(() -> callbacks.onError(records, e, attempts));
          return null;
        }
        Duration delay = Retry.delay(attempt, e);
        int tried = attempt;
        safe(() -> callbacks.onRetry(records, e, tried, delay));
        try {
          Thread.sleep(delay.toMillis());
        } catch (InterruptedException interrupted) {
          Thread.currentThread().interrupt();
          safe(() -> callbacks.onError(records, interrupted, tried + 1));
          return null;
        }
      }
    }
  }

  /**
   * Port of Python's {@code _chunk_entries}: greedy runs of entries whose
   * compact {@code json.dumps} (with {@code ensure_ascii}, and Python's float
   * text) stays under {@code maxBytes}. An entry larger than the limit goes alone.
   */
  static <T> List<List<T>> chunk(List<T> entries, int maxBytes) {
    // One entry always goes alone, so only a batch needs measuring (most turns are a single record).
    if (entries.size() <= 1) return entries.isEmpty() ? List.of() : List.of(entries);
    List<List<T>> chunks = new ArrayList<>();
    List<T> current = new ArrayList<>();
    long size = 0;
    for (T entry : entries) {
      long entrySize = payloadSize(entry);
      if (!current.isEmpty() && size + entrySize > maxBytes) {
        chunks.add(current);
        current = new ArrayList<>();
        size = 0;
      }
      current.add(entry);
      size += entrySize;
    }
    if (!current.isEmpty()) chunks.add(current);
    if (chunks.size() > 1) {
      LOG.log(Level.INFO, "[agentic-context] Payload exceeded {0}KB limit; split {1} entries into {2} chunks", maxBytes / 1024, entries.size(), chunks.size());
    }
    return chunks;
  }

  /**
   * Python's {@code len(json.dumps(entry, separators=(",", ":")))} for an entry.
   * The text round trip (not {@code convertValue}) is deliberate: it turns a
   * {@code Float} into the double Python would see ({@code 0.1}, not {@code 0.10000000149011612}).
   */
  static long payloadSize(Object entry) {
    return PyJson.dumpsCompact(Json.read(Json.write(entry), Object.class)).length();
  }

  private void ensureLifecycle(String sid) {
    String title = name == null || name.isEmpty() ? "Conversation " + sid.substring(0, Math.min(12, sid.length())) : name;
    Map<String, String> conversationVariable = variable;
    if (conversationVariable == null) {
      Map<String, String> defaults = new LinkedHashMap<>();
      defaults.put("Name", title);
      defaults.put("ConversationState", "ACTIVE");
      defaults.put("ExternalRecordId", "ext-" + sid);
      defaults.put("MessageDeliveryShortCodeText", "sdk-default");
      defaults.put("ConversationExpirationDateTime", "2099-01-01T00:00:00Z");
      conversationVariable = defaults;
    }
    Map<String, String> sentVariable = conversationVariable;
    Caller caller = caller();
    String owner = ownerId;
    ignore409(
        () ->
            client.createConversation(
                caller,
                new CreateConversationRequest(
                    sid, owner, ownerType, title, channel == null ? new Channel("web", "agent-sdk") : channel, sentVariable)));
    // Participants are the plain owner / agent ids (no suffix), as in Python.
    SessionParticipant ownerParticipant =
        new SessionParticipant(owner, ownerType.wire(), "owner", Entries.now(), null, "default", Map.of());
    ignore409(
        () -> client.createSession(caller, sid, new CreateSessionRequest(sid, owner, ownerType, List.of(ownerParticipant), null)));
    // The agent joins in a separate call so get_context scopes by participant.
    ignore409(() -> client.addParticipants(caller, sid, sid, List.of(agentParticipant(agentId, Entries.now(), agentParticipantVariable))));
  }

  /** The agent participant the lifecycle registers (Python {@code _build_agent_participant}). */
  static SessionParticipant agentParticipant(String agentId, String startTime, Map<String, Object> variable) {
    Map<String, Object> label = variable;
    if (label == null) {
      label = new LinkedHashMap<>();
      label.put("AiAgentType", "Custom");
      label.put("AiAgentApiName", agentId);
      label.put("AiAgentVersionApiName", "v1");
      label.put("AiAgentTemplateApiName", "default");
    }
    return new SessionParticipant(agentId, "agent", "participant", startTime, null, "default", label);
  }

  private static void ignore409(Runnable call) {
    try {
      call.run();
    } catch (IngestionError e) {
      if (e.statusCode() != 409) throw e;
    }
  }

  private static void safe(Runnable hook) {
    try {
      hook.run();
    } catch (RuntimeException ignored) {
      // A bad hook must never break delivery.
    }
  }

  static String describe(Throwable error) {
    return error.getClass().getSimpleName() + ": " + error.getMessage();
  }

  /** Builder for {@link SessionManager}. */
  public static final class Builder {
    private ContextClient client;
    private String agentId;
    private String ownerId;
    private OwnerType ownerType;
    private String sessionId;
    private IngestionCallbacks callbacks;
    private String name;
    private Channel channel;
    private Map<String, String> variable;
    private Map<String, Object> agentParticipantVariable;

    private Builder() {}

    public Builder client(ContextClient value) {
      client = value;
      return this;
    }

    public Builder agentId(String value) {
      agentId = value;
      return this;
    }

    public Builder ownerId(String value) {
      ownerId = value;
      return this;
    }

    /** Default {@code individual}. */
    public Builder ownerType(OwnerType value) {
      ownerType = value;
      return this;
    }

    /** Optional; otherwise taken from the first ingested record. Used as both conversation and session id. */
    public Builder sessionId(String value) {
      sessionId = value;
      return this;
    }

    public Builder callbacks(IngestionCallbacks value) {
      callbacks = value;
      return this;
    }

    /** Conversation name; default {@code Conversation <first 12 chars of the id>}. */
    public Builder name(String value) {
      name = value;
      return this;
    }

    /** Conversation channel; default {@code {type: "web", id: "agent-sdk"}}. */
    public Builder channel(Channel value) {
      channel = value;
      return this;
    }

    /** Conversation {@code variable} block; replaces the SDK default entirely. */
    public Builder variable(Map<String, String> value) {
      variable = value;
      return this;
    }

    /** Agent participant {@code variable} (AiAgentParticipant); default {@code AiAgentType: "Custom"}. */
    public Builder agentParticipantVariable(Map<String, Object> value) {
      agentParticipantVariable = value;
      return this;
    }

    public SessionManager build() {
      return new SessionManager(this);
    }
  }
}
