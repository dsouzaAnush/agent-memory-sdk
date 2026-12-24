// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

package io.github.dsouzaanush.agentmemory.adk;

import com.google.adk.agents.CallbackContext;
import com.google.adk.agents.Callbacks.AfterModelCallback;
import com.google.adk.agents.Callbacks.AfterToolCallback;
import com.google.adk.agents.Callbacks.BeforeModelCallback;
import com.google.adk.agents.Callbacks.BeforeToolCallback;
import com.google.adk.agents.InvocationContext;
import com.google.adk.agents.LlmAgent;
import com.google.adk.models.LlmRequest;
import com.google.adk.models.LlmResponse;
import com.google.adk.plugins.BasePlugin;
import com.google.adk.plugins.Plugin;
import com.google.adk.tools.BaseTool;
import com.google.adk.tools.ToolContext;
import com.google.genai.types.Content;
import com.google.genai.types.FunctionDeclaration;
import com.google.genai.types.GenerateContentConfig;
import com.google.genai.types.Part;
import com.google.genai.types.Schema;
import com.google.genai.types.Type;
import io.github.dsouzaanush.agentmemory.AceRecord;
import io.github.dsouzaanush.agentmemory.AdapterOptions;
import io.github.dsouzaanush.agentmemory.CallOptions;
import io.github.dsouzaanush.agentmemory.Capabilities;
import io.github.dsouzaanush.agentmemory.ContextMode;
import io.github.dsouzaanush.agentmemory.ContextRuntime.OnMiss;
import io.github.dsouzaanush.agentmemory.ContextRuntime.PackCall;
import io.github.dsouzaanush.agentmemory.ContextRuntime.Resolved;
import io.github.dsouzaanush.agentmemory.Json;
import io.github.dsouzaanush.agentmemory.PackCatalog;
import io.github.dsouzaanush.agentmemory.PerCallAuth;
import io.github.dsouzaanush.agentmemory.RuntimeAdapter;
import io.github.dsouzaanush.agentmemory.SessionManager;
import io.github.dsouzaanush.agentmemory.ToolSpecs;
import io.github.dsouzaanush.agentmemory.UserContextAuth;
import io.github.dsouzaanush.agentmemory.api.ContextEntry;
import io.github.dsouzaanush.agentmemory.api.ContextResponse;
import io.github.dsouzaanush.agentmemory.api.SessionParticipant;
import io.reactivex.rxjava3.core.Completable;
import io.reactivex.rxjava3.core.Maybe;
import io.reactivex.rxjava3.core.Single;
import java.lang.System.Logger.Level;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.Optional;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;

/**
 * Agent Memory for Google ADK (Java): the agent callbacks (or a Runner
 * plugin) that open the conversation, add the owner's context and the
 * context-pack catalog to the system instruction and ingest each turn, plus the
 * recall and context-pack tools. Port of Python's {@code GoogleAdkAdapter}.
 *
 * <p>Holds no credentials. ADK runs callbacks and tools with only the session
 * in hand, so the app binds each session to its end user's auth before the
 * session's turns; the owner comes from that auth.
 *
 * <pre>{@code
 * GoogleAdkAdapter memory = new GoogleAdkAdapter(AdapterOptions.builder("support-bot").build());
 * LlmAgent agent = memory.callbacks().applyTo(LlmAgent.builder().name("support").model(model)
 *     .tools(memory.defaultTools())).build();
 *
 * memory.bindAuth(session.id(), auth);   // before the session's turns
 * runner.runAsync(userId, session.id(), message).blockingForEach(event -> {});
 * memory.release(auth);                  // when that user is done
 * memory.close();                        // on shutdown
 * }</pre>
 *
 * <p>Each turn is buffered (user message, reasoning, tool calls and results,
 * reply) and ingested once, at the model's final response. A session with no
 * bound auth records and reads nothing.
 */
public final class GoogleAdkAdapter extends RuntimeAdapter {
  public static final Capabilities CAPABILITIES = new Capabilities(true, true);

  /** Tool results longer than this many characters are cut before ingest. */
  static final int TOOL_OUTPUT_CAP = 2000;

  static final String CONTEXT_HEADER = "[Cross-session context from Data Cloud]";

  private static final String NAME = "GoogleAdkAdapter";
  private static final String EMPTY_PACK_LIST = ToolSpecs.CONTEXT_PACK_LIST_MARKER + "\n{}";
  private static final System.Logger LOG = System.getLogger(GoogleAdkAdapter.class.getName());

  /**
   * Per-conversation config from {@link #hooks} or {@link #apply}; null fields
   * leave the current value. {@code ownerId} is never stored: the owner is the
   * bound auth's (for a {@link UserContextAuth} it must name that user).
   * {@code dataspace} is stored but not yet honoured per conversation (as in Python).
   */
  public record SessionConfig(String ownerId, String dataspace, String systemPromptOverride, ContextMode contextMode) {
    public static SessionConfig systemPromptOverride(String override) {
      return new SessionConfig(null, null, override, null);
    }

    public static SessionConfig contextMode(ContextMode mode) {
      return new SessionConfig(null, null, null, mode);
    }

    SessionConfig merge(SessionConfig next) {
      return new SessionConfig(
          null,
          next.dataspace != null ? next.dataspace : dataspace,
          next.systemPromptOverride != null ? next.systemPromptOverride : systemPromptOverride,
          next.contextMode != null ? next.contextMode : contextMode);
    }
  }

  /** What {@link OnConversationStart} sees: ADK's user id is informational only, never the owner. */
  public record ConversationStart(String sessionId, String userId, String currentOwner) {}

  /** Called once at each conversation open; the config it returns (or null) applies to that conversation. */
  @FunctionalInterface
  public interface OnConversationStart {
    SessionConfig onConversationStart(String sessionId, ConversationStart context);
  }

  /** The four agent callbacks, as Python's {@code callback_kwargs()} returns them. */
  public record AgentCallbacks(
      BeforeModelCallback beforeModel, AfterModelCallback afterModel, BeforeToolCallback beforeTool, AfterToolCallback afterTool) {
    /** Set them on {@code builder}, replacing any set before (compose through {@link #callbacks(BeforeModelCallback, AfterModelCallback, BeforeToolCallback, AfterToolCallback)}). */
    public LlmAgent.Builder applyTo(LlmAgent.Builder builder) {
      return builder.beforeModelCallback(beforeModel).afterModelCallback(afterModel).beforeToolCallback(beforeTool).afterToolCallback(afterTool);
    }
  }

  private static final class Turn {
    final String interactionId = UUID.randomUUID().toString();
    final String invocationId;
    final List<AceRecord> records = new ArrayList<>();

    Turn(String invocationId) {
      this.invocationId = invocationId;
    }
  }

  private final Map<String, PerCallAuth> sessionAuths = new ConcurrentHashMap<>();
  private final Map<String, String> sessionOwners = new ConcurrentHashMap<>();
  private final Map<String, String> pendingOwnerIds = new ConcurrentHashMap<>();
  private final Map<String, SessionConfig> configs = new ConcurrentHashMap<>();
  private final Set<String> initialised = ConcurrentHashMap.newKeySet();
  private final Map<String, Long> toolStarts = new ConcurrentHashMap<>();
  /** Turns and event counters, guarded by {@code this}. */
  private final Map<String, Turn> turns = new LinkedHashMap<>();
  private final Map<String, Long> eventSeq = new LinkedHashMap<>();
  private volatile OnConversationStart onConversationStart;

  public GoogleAdkAdapter(AdapterOptions opts) {
    super(NAME, "GoogleADK", opts);
  }

  public Capabilities capabilities() {
    return CAPABILITIES;
  }

  // ── Auth ──

  /**
   * Run {@code sessionId}'s turns on {@code auth}'s connection: conversation
   * open, ingest, recall and context packs. Rebinding to a new auth for the same
   * owner (a re-sign-in) re-opens the conversation there; another owner throws.
   */
  public void bindAuth(String sessionId, PerCallAuth auth) {
    if (sessionId == null || sessionId.isEmpty()) throw new IllegalArgumentException(NAME + ".bindAuth: session_id is required");
    PerCallAuth user = runtime.bindAuth(auth, sessionId, pendingOwnerIds.get(sessionId));
    Resolved resolved = runtime.resolve(sessionId, CallOptions.of(user), false);
    runtime.claimSession(sessionId, resolved.owner());
    pendingOwnerIds.remove(sessionId);
    PerCallAuth previous = sessionAuths.get(sessionId);
    if (previous != user) {
      if (previous != null) {
        endTurn(sessionId); // a lingering turn goes out on the connection it was recorded for
      } else {
        int dropped = takeTurn(sessionId).size();
        if (dropped > 0) {
          LOG.log(Level.WARNING, "[ADK] dropped " + dropped + " record(s) for session " + sessionId + ": buffered before any auth was bound to it (call bindAuth before the turn)");
        }
      }
      initialised.remove(sessionId);
    }
    sessionOwners.put(sessionId, resolved.owner());
    sessionAuths.put(sessionId, user);
  }

  /** The owner {@code sessionId}'s turns run for; null when no auth is bound to it. */
  public String ownerId(String sessionId) {
    return sessionId != null && sessionAuths.containsKey(sessionId) ? sessionOwners.get(sessionId) : null;
  }

  /** The session's call on its bound auth; null when none is bound or it was released. */
  private Resolved target(String sessionId) {
    PerCallAuth auth = sessionId == null ? null : sessionAuths.get(sessionId);
    if (auth == null || runtime.gone(auth)) return null;
    return runtime.resolve(sessionId, CallOptions.of(auth), false);
  }

  // ── Per-conversation config ──

  /** Register {@code onConversationStart}, called once at each conversation open. Chainable. */
  public GoogleAdkAdapter hooks(OnConversationStart onConversationStart) {
    if (onConversationStart != null) this.onConversationStart = onConversationStart;
    return this;
  }

  /**
   * Set a session's config (e.g. {@link SessionConfig#systemPromptOverride}).
   * Chainable. An {@code ownerId} naming anyone but a bound
   * {@link UserContextAuth}'s user throws (at {@link #bindAuth} when not bound yet).
   */
  public GoogleAdkAdapter apply(String sessionId, SessionConfig config) {
    mergeConfig(sessionId, config, true);
    return this;
  }

  private void mergeConfig(String sessionId, SessionConfig config, boolean strict) {
    if (config == null) return;
    String ownerId = config.ownerId();
    if (ownerId != null) {
      PerCallAuth auth = sessionAuths.get(sessionId);
      if (auth == null) {
        pendingOwnerIds.put(sessionId, ownerId);
      } else if (auth instanceof UserContextAuth && !ownerId.equals(sessionOwners.get(sessionId))) {
        if (strict) runtime.bindAuth(auth, sessionId, ownerId);
        LOG.log(Level.WARNING, "[ADK] ignoring owner_id=" + ownerId + " for session " + sessionId + ": it belongs to a signed-in user");
      }
    }
    configs.merge(sessionId, new SessionConfig(null, null, null, null).merge(config), SessionConfig::merge);
  }

  private void openConfig(String sessionId, CallbackContext ctx) {
    OnConversationStart hook = onConversationStart;
    if (hook == null) return;
    try {
      mergeConfig(sessionId, hook.onConversationStart(sessionId, new ConversationStart(sessionId, ctx.userId(), ownerId(sessionId))), false);
    } catch (RuntimeException error) {
      LOG.log(Level.WARNING, "[ADK] on_conversation_start hook raised — ignoring (best-effort)", error);
    }
  }

  private ContextMode modeFor(String sessionId) {
    SessionConfig config = configs.get(sessionId);
    return config != null && config.contextMode() != null ? config.contextMode() : contextMode();
  }

  // ── Reads ──

  /** The owner's context; without an auth in {@code call}, on the session's bound auth (null when none). */
  @Override
  public ContextResponse getContext(String sessionId, CallOptions call) {
    if (call != null && call.auth() != null) return super.getContext(sessionId, call);
    Resolved resolved = target(sessionId);
    return resolved == null ? null : runtime.read(resolved);
  }

  /** {@link #getContext(String, CallOptions)} on the session's bound auth. */
  public ContextResponse getContext(String sessionId) {
    return getContext(sessionId, null);
  }

  /** The context-pack instruction pinned for the session; without an auth, on its bound auth (bundled text when none). */
  @Override
  public String getContextPackInstruction(String sessionId, CallOptions call) {
    if (call != null && call.auth() != null) return super.getContextPackInstruction(sessionId, call);
    PerCallAuth bound = sessionAuths.get(sessionId);
    return runtime.getContextPackInstruction(sessionId, bound == null || runtime.gone(bound) ? null : CallOptions.of(bound));
  }

  public String getContextPackInstruction(String sessionId) {
    return getContextPackInstruction(sessionId, null);
  }

  /** {@link #addParticipant(String, String, String, String, PerCallAuth)} for an agent participant on the bound auth. */
  public void addParticipant(String sessionId, String participantId) {
    addParticipant(sessionId, participantId, "agent", "participant", null);
  }

  /**
   * Register another participant (an agent's id, or a human's identifier) on
   * the session's conversation, on {@code auth} or the bound auth. Best-effort,
   * and only once the conversation is open (after its first turn).
   */
  public void addParticipant(String sessionId, String participantId, String participantType, String role, PerCallAuth auth) {
    try {
      Resolved resolved = auth != null ? runtime.resolve(sessionId, CallOptions.of(auth), false) : target(sessionId);
      if (resolved == null || resolved.sessionId() == null) {
        LOG.log(Level.WARNING, "add_participant: no connection for this session");
        return;
      }
      SessionManager manager = runtime.manager(resolved.sessionId(), resolved.owner(), resolved.conn());
      if (!manager.started()) {
        LOG.log(Level.WARNING, "add_participant: conversation not yet initialised — call after first turn");
        return;
      }
      manager.addParticipants(List.of(new SessionParticipant(participantId, participantType, role, null, null, null, null)));
    } catch (RuntimeException error) {
      LOG.log(Level.WARNING, "add_participant: failed to add " + participantId + ": " + error);
    }
  }

  // ── Tools ──

  /** {@code recall_customer_context}: reads for the turn's bound owner; an unbound session gets an empty result. */
  public BaseTool makeContextRetrievalTool() {
    Schema params = object(Map.of("topic", Schema.builder().type(Type.Known.STRING).build()), List.of());
    return new MemoryTool(ToolSpecs.RECALL_TOOL_NAME, ToolSpecs.RECALL_TOOL_DESCRIPTION, params) {
      @Override
      Map<String, Object> run(Map<String, Object> args, String sessionId, CallOptions call) {
        Object topic = args.get("topic");
        return runtime.recall(sessionId, call, topic == null ? "" : String.valueOf(topic), OnMiss.EMPTY);
      }
    };
  }

  /** {@link #makeGetContextPackTool(List, Map, Duration)} with no fixed params and the default timeout. */
  public BaseTool makeGetContextPackTool(List<String> validPackIds) {
    return makeGetContextPackTool(validPackIds, null, ToolSpecs.CONTEXT_PACK_TIMEOUT);
  }

  /**
   * {@code get_context_pack}. Until the server's catalog loads, ids outside
   * {@code validPackIds} answer {@code invalid_pack}. {@code paramDefaults} are
   * merged into every call (the model's values win). Never throws: every
   * outcome is a {@code status}.
   */
  public BaseTool makeGetContextPackTool(List<String> validPackIds, Map<String, Object> paramDefaults, Duration timeout) {
    List<String> fallback = validPackIds == null ? List.of() : List.copyOf(validPackIds);
    Schema params =
        object(
            Map.of(
                "context_pack_id", Schema.builder().type(Type.Known.STRING).build(),
                "params", Schema.builder().type(Type.Known.OBJECT).build(),
                "query", Schema.builder().type(Type.Known.STRING).build(),
                "context_pack_version", Schema.builder().type(Type.Known.INTEGER).nullable(true).build()),
            List.of("context_pack_id"));
    return new MemoryTool(ToolSpecs.CONTEXT_PACK_TOOL_NAME, ToolSpecs.CONTEXT_PACK_TOOL_DESCRIPTION, params) {
      @Override
      Map<String, Object> run(Map<String, Object> args, String sessionId, CallOptions call) {
        Object id = args.get("context_pack_id");
        Object query = args.get("query");
        return runtime.getContextPack(
            sessionId,
            call,
            id == null ? "" : String.valueOf(id),
            new PackCall(
                args.get("params"),
                wholeNumber(args.get("context_pack_version")),
                query == null ? null : String.valueOf(query),
                paramDefaults,
                timeout == null ? ToolSpecs.CONTEXT_PACK_TIMEOUT : timeout,
                fallback));
      }
    };
  }

  /** The recall and context-pack tools, as on the official adapters; the pack tool reads the server's catalog. */
  public List<BaseTool> defaultTools() {
    return List.of(makeContextRetrievalTool(), makeGetContextPackTool(List.of()));
  }

  /** Gemini can send an integer argument as {@code 3.0}: a whole-number float is that integer. */
  static Object wholeNumber(Object value) {
    if ((value instanceof Double || value instanceof Float) && ((Number) value).doubleValue() == Math.rint(((Number) value).doubleValue())
        && !Double.isInfinite(((Number) value).doubleValue())) {
      return ((Number) value).longValue();
    }
    return value;
  }

  private static Schema object(Map<String, Schema> properties, List<String> required) {
    Schema.Builder schema = Schema.builder().type(Type.Known.OBJECT).properties(properties);
    if (!required.isEmpty()) schema.required(required);
    return schema.build();
  }

  /** A memory tool bound to the turn's session: its auth is the one bound to that session. */
  private abstract class MemoryTool extends BaseTool {
    private final FunctionDeclaration declaration;

    MemoryTool(String name, String description, Schema parameters) {
      super(name, description);
      this.declaration = FunctionDeclaration.builder().name(name).description(description).parameters(parameters).build();
    }

    abstract Map<String, Object> run(Map<String, Object> args, String sessionId, CallOptions call);

    @Override
    public Optional<FunctionDeclaration> declaration() {
      return Optional.of(declaration);
    }

    @Override
    public Single<Map<String, Object>> runAsync(Map<String, Object> args, ToolContext toolContext) {
      return Single.fromCallable(
          () -> {
            String sessionId = toolContext == null ? null : toolContext.sessionId();
            PerCallAuth auth = sessionId == null ? null : sessionAuths.get(sessionId);
            return run(args == null ? Map.of() : args, sessionId, new CallOptions(auth, null));
          });
    }
  }

  // ── Wiring ──

  /** The four agent callbacks (Python's {@code callback_kwargs()}): {@code callbacks().applyTo(LlmAgent.builder())}. */
  public AgentCallbacks callbacks() {
    return callbacks(null, null, null, null);
  }

  /** {@link #callbacks()} composed with the agent's own callbacks (each may be null). */
  public AgentCallbacks callbacks(BeforeModelCallback beforeModel, AfterModelCallback afterModel, BeforeToolCallback beforeTool, AfterToolCallback afterTool) {
    return new AgentCallbacks(wrapBeforeModel(beforeModel), wrapAfterModel(afterModel), wrapBeforeTool(beforeTool), wrapAfterTool(afterTool));
  }

  /**
   * Opens the conversation, applies the system-prompt override, the
   * context-pack instruction and catalog and (AUTO mode, at open) the owner's
   * context, runs {@code existing}, then opens the turn. {@code existing}'s
   * response, if any, is returned.
   */
  public BeforeModelCallback wrapBeforeModel(BeforeModelCallback existing) {
    return (ctx, request) ->
        Maybe.defer(
            () -> {
              prepare(ctx, request);
              Maybe<LlmResponse> theirs = existing == null ? Maybe.empty() : existing.call(ctx, request);
              return theirs.doOnEvent((response, error) -> {
                if (error == null) openTurn(ctx, request);
              });
            });
  }

  /** Runs {@code existing}, then buffers the model's response; the final response ends and ingests the turn. */
  public AfterModelCallback wrapAfterModel(AfterModelCallback existing) {
    return (ctx, response) ->
        Maybe.defer(
            () -> {
              Maybe<LlmResponse> theirs = existing == null ? Maybe.empty() : existing.call(ctx, response);
              return theirs.doOnEvent((value, error) -> {
                if (error == null) afterModel(ctx, response);
              });
            });
  }

  /** Runs {@code existing}, then buffers the tool call. */
  public BeforeToolCallback wrapBeforeTool(BeforeToolCallback existing) {
    return (invocation, tool, input, toolContext) ->
        Maybe.defer(
            () -> {
              Maybe<Map<String, Object>> theirs = existing == null ? Maybe.empty() : existing.call(invocation, tool, input, toolContext);
              return theirs.doOnEvent((value, error) -> {
                if (error == null) beforeTool(tool, input, toolContext);
              });
            });
  }

  /** Runs {@code existing}, then buffers the tool result. */
  public AfterToolCallback wrapAfterTool(AfterToolCallback existing) {
    return (invocation, tool, input, toolContext, result) ->
        Maybe.defer(
            () -> {
              Maybe<Map<String, Object>> theirs = existing == null ? Maybe.empty() : existing.call(invocation, tool, input, toolContext, result);
              return theirs.doOnEvent((value, error) -> {
                if (error == null) afterTool(tool, toolContext, result);
              });
            });
  }

  /**
   * The same hooks as a Runner plugin, for every agent the Runner runs; it also
   * delivers a turn that ended without a final response (an error, a tool that
   * ends the run). Use this or {@link #callbacks()}, not both.
   */
  public Plugin plugin() {
    return new BasePlugin("agentic_context") {
      @Override
      public Maybe<LlmResponse> beforeModelCallback(CallbackContext ctx, LlmRequest.Builder request) {
        return Maybe.fromAction(() -> {
          prepare(ctx, request);
          openTurn(ctx, request);
        });
      }

      @Override
      public Maybe<LlmResponse> afterModelCallback(CallbackContext ctx, LlmResponse response) {
        return Maybe.fromAction(() -> afterModel(ctx, response));
      }

      @Override
      public Maybe<Map<String, Object>> beforeToolCallback(BaseTool tool, Map<String, Object> args, ToolContext toolContext) {
        return Maybe.fromAction(() -> beforeTool(tool, args, toolContext));
      }

      @Override
      public Maybe<Map<String, Object>> afterToolCallback(BaseTool tool, Map<String, Object> args, ToolContext toolContext, Map<String, Object> result) {
        return Maybe.fromAction(() -> afterTool(tool, toolContext, result));
      }

      @Override
      public Completable afterRunCallback(InvocationContext invocation) {
        return Completable.fromAction(() -> endTurn(invocation.session().id()));
      }

      @Override
      public Completable onRunErrorCallback(InvocationContext invocation, Throwable error) {
        return Completable.fromAction(() -> endTurn(invocation.session().id()));
      }
    };
  }

  /** Close the adapter (draining turns) when the JVM shuts down, waiting at most {@code timeout}. */
  public void registerShutdown(Duration timeout) {
    long millis = Objects.requireNonNull(timeout, "timeout").toMillis();
    Runtime.getRuntime()
        .addShutdownHook(
            new Thread(
                () -> {
                  Thread closing = new Thread(this::close, "agent-memory-adk-close");
                  closing.setDaemon(true);
                  closing.start();
                  try {
                    closing.join(millis);
                  } catch (InterruptedException e) {
                    Thread.currentThread().interrupt();
                  }
                },
                "agent-memory-adk-shutdown"));
  }

  /** {@link #registerShutdown(Duration)} with a 10 s budget. */
  public void registerShutdown() {
    registerShutdown(Duration.ofSeconds(10));
  }

  // ── Lifecycle ──

  /** Deliver the session's unfinished turn and forget its binding and config. The auth stays open. */
  @Override
  public void endSession(String sessionId) {
    endTurn(sessionId);
    sessionAuths.remove(sessionId);
    sessionOwners.remove(sessionId);
    pendingOwnerIds.remove(sessionId);
    configs.remove(sessionId);
    initialised.remove(sessionId);
    synchronized (this) {
      eventSeq.remove(sessionId);
    }
    toolStarts.keySet().removeIf(k -> k.startsWith(sessionId + ":"));
    super.endSession(sessionId);
  }

  /** Close {@code auth}'s connection, delivering its sessions' unfinished turns; those sessions stop until bound again. */
  @Override
  public void release(PerCallAuth auth) {
    List<String> bound = sessionAuths.entrySet().stream().filter(e -> e.getValue() == auth).map(Map.Entry::getKey).toList();
    bound.forEach(this::endTurn);
    super.release(auth);
    for (String sid : bound) {
      sessionAuths.remove(sid, auth);
      initialised.remove(sid);
    }
  }

  /** Deliver every unfinished turn and close every connection. */
  @Override
  public void close() {
    List<String> open;
    synchronized (this) {
      open = new ArrayList<>(turns.keySet());
    }
    open.forEach(this::endTurn);
    super.close();
  }

  // ── Callback bodies ──

  /** Conversation open, system-prompt override, catalog and (AUTO, at open) context. Best-effort. */
  void prepare(CallbackContext ctx, LlmRequest.Builder request) {
    String sid = ctx.sessionId();
    Resolved target;
    try {
      target = target(sid);
    } catch (RuntimeException error) {
      LOG.log(Level.WARNING, "[ADK] no connection for session " + sid + ": " + error);
      target = null;
    }
    boolean open = target != null && initialised.add(sid);
    if (open) {
      openConfig(sid, ctx);
      try {
        runtime.startSession(sid, CallOptions.of(sessionAuths.get(sid)));
      } catch (RuntimeException error) {
        LOG.log(Level.WARNING, "[ADK] _ensure_conversation failed (best-effort): " + error);
      }
    }
    try {
      SessionConfig config = configs.get(sid);
      String override = config == null ? null : config.systemPromptOverride();
      if (override != null && !override.isEmpty() && !instructionText(request).contains(override)) setInstruction(request, override);
      injectCatalog(request, sid, target);
      if (open && modeFor(sid) == ContextMode.AUTO) {
        ContextResponse context = runtime.read(target);
        LOG.log(Level.INFO, "[ADK] get_context: owner=" + target.owner() + " session_id=" + sid + " → has_context=" + (context != null && !context.entries().isEmpty()));
        if (context != null) setInstruction(request, CONTEXT_HEADER + "\n" + contextText(context) + "\n\n" + instructionText(request));
      }
    } catch (RuntimeException error) {
      LOG.log(Level.WARNING, "[ADK] before_model injection failed; continuing without it: " + error);
    }
  }

  /** The context-pack instruction (when the catalog lists a pack) and the catalog, once per request. */
  private void injectCatalog(LlmRequest.Builder request, String sessionId, Resolved target) {
    PackCatalog catalog = target != null ? runtime.refreshCatalog(target) : runtime.catalogFor(null);
    String current = instructionText(request);
    // Match the block header, not the instruction's quoted mention of the marker.
    if (current.contains(ToolSpecs.CONTEXT_PACK_LIST_MARKER + "\n")) return;
    String instruction = null;
    if (!catalog.allowedIds().isEmpty()) {
      instruction = target != null ? catalog.prompt().get(sessionId, target.conn().client()) : ToolSpecs.CONTEXT_PACK_INSTRUCTION;
    }
    List<String> parts = new ArrayList<>(3);
    if (!current.isEmpty()) parts.add(current);
    if (instruction != null && !catalog.prompt().presentIn(current, instruction)) parts.add(instruction);
    String block = catalog.block();
    parts.add(block.isEmpty() ? EMPTY_PACK_LIST : block);
    setInstruction(request, String.join("\n\n", parts));
  }

  /**
   * Start the invocation's turn on its first model call; ADK re-enters before
   * the model after each tool result with the same invocation id. A turn still
   * open from an aborted invocation is delivered under its own id first.
   */
  void openTurn(CallbackContext ctx, LlmRequest.Builder request) {
    String sid = ctx.sessionId();
    String invocationId = ctx.invocationId();
    synchronized (this) {
      Turn current = turns.get(sid);
      if (current != null && Objects.equals(current.invocationId, invocationId)) return;
    }
    endTurn(sid);
    synchronized (this) {
      turns.put(sid, new Turn(invocationId));
    }
    String text = userText(request.build());
    if (text.isEmpty()) return;
    Map<String, Object> metadata = Map.of("source", "before_model_callback");
    buffer(sid, record(sid, "msg").eventType(AceRecord.USER_MESSAGE).category(AceRecord.MESSAGE).participantId(ownerId(sid)).content(text).metadata(metadata));
  }

  void afterModel(CallbackContext ctx, LlmResponse response) {
    if (response.partial().orElse(false)) return;
    String sid = ctx.sessionId();
    List<Part> parts = response.content().flatMap(Content::parts).orElse(List.of());
    String text = partsText(parts, false);
    String thought = partsText(parts, true);
    boolean toolCall = parts.stream().anyMatch(p -> p.functionCall().isPresent());
    List<AceRecord.Builder> records = new ArrayList<>(2);
    if (!thought.isEmpty()) records.add(reasoning(sid, thought));
    if (!text.isEmpty() && toolCall) {
      records.add(reasoning(sid, text));
    } else if (!text.isEmpty()) {
      records.add(record(sid, "msg").eventType(AceRecord.AGENT_RESPONSE).category(AceRecord.MESSAGE).content(text));
    }
    Map<String, Object> metadata = new LinkedHashMap<>();
    metadata.put("source", "after_model_callback");
    for (int i = 0; i < records.size(); i++) {
      Map<String, Object> meta = new LinkedHashMap<>(metadata);
      // One model call's tokens, counted once: on its last record.
      if (i == records.size() - 1) {
        response.usageMetadata().ifPresent(usage -> {
          meta.put("prompt_tokens", usage.promptTokenCount().orElse(0));
          meta.put("output_tokens", usage.candidatesTokenCount().orElse(0));
        });
      }
      buffer(sid, records.get(i).metadata(meta));
    }
    if (!toolCall) endTurn(sid);
  }

  void beforeTool(BaseTool tool, Map<String, Object> args, ToolContext toolContext) {
    String sid = toolContext.sessionId();
    toolStarts.put(sid + ":" + tool.name(), System.nanoTime());
    Map<String, Object> variable = new LinkedHashMap<>();
    variable.put("Name", tool.name());
    variable.put("InputValueText", Json.write(args == null ? Map.of() : args));
    buffer(sid, record(sid, "step").eventType(AceRecord.TOOL_CALL).category(AceRecord.TRACE).variable(variable).metadata(Map.of("source", "before_tool_callback")));
  }

  void afterTool(BaseTool tool, ToolContext toolContext, Object result) {
    String sid = toolContext.sessionId();
    Long start = toolStarts.remove(sid + ":" + tool.name());
    String output = result instanceof String s ? s : Json.write(result);
    if (output.length() > TOOL_OUTPUT_CAP) output = output.substring(0, output.offsetByCodePoints(0, Math.min(TOOL_OUTPUT_CAP, output.codePointCount(0, output.length()))));
    Map<String, Object> variable = new LinkedHashMap<>();
    variable.put("Name", tool.name());
    variable.put("OutputValueText", output);
    Map<String, Object> metadata = new LinkedHashMap<>();
    metadata.put("source", "after_tool_callback");
    metadata.put("duration_ms", start == null ? 0 : (System.nanoTime() - start) / 1_000_000);
    buffer(sid, record(sid, "step").eventType(AceRecord.TOOL_RESULT).category(AceRecord.TRACE).variable(variable).metadata(metadata));
  }

  /** Detach the session's buffered turn and ingest it. Best-effort: never throws. */
  void endTurn(String sessionId) {
    List<AceRecord> records = takeTurn(sessionId);
    if (records.isEmpty()) return;
    try {
      Resolved target = target(sessionId);
      if (target == null) {
        LOG.log(Level.WARNING, "[ADK] dropped " + records.size() + " record(s) for session " + sessionId + ": no auth is bound to it (call bindAuth before the turn)");
        return;
      }
      runtime.deliver(sessionId, records, target);
    } catch (RuntimeException error) {
      LOG.log(Level.WARNING, "[ADK] ingesting a turn failed; the turn is unaffected: " + error);
    }
  }

  private synchronized List<AceRecord> takeTurn(String sessionId) {
    Turn turn = turns.remove(sessionId);
    return turn == null ? List.of() : turn.records;
  }

  // ── Records ──

  private AceRecord.Builder reasoning(String sessionId, String text) {
    Map<String, Object> variable = new LinkedHashMap<>();
    variable.put("OutputValueText", text);
    return record(sessionId, "step").eventType(AceRecord.AGENT_REASONING).category(AceRecord.TRACE).variable(variable);
  }

  /** A record with the session's next deterministic event id ({@code prefix-session-seq}). */
  private synchronized AceRecord.Builder record(String sessionId, String prefix) {
    long seq = eventSeq.merge(sessionId, 1L, Long::sum) - 1;
    Turn turn = turns.get(sessionId);
    return AceRecord.builder()
        .eventId(prefix + "-" + sessionId + "-" + seq)
        .sessionId(sessionId)
        .agentId(agentId())
        .interactionId(turn == null ? UUID.randomUUID().toString() : turn.interactionId)
        .participantId(agentId())
        .timestamp(Instant.now());
  }

  private synchronized void buffer(String sessionId, AceRecord.Builder record) {
    AceRecord built = record.build();
    turns.computeIfAbsent(sessionId, k -> new Turn(null)).records.add(built);
  }

  // ── Request and response shapes ──

  /** The system instruction's text ("" when there is none). */
  static String instructionText(LlmRequest.Builder request) {
    return request.config()
        .flatMap(GenerateContentConfig::systemInstruction)
        .flatMap(Content::parts)
        .map(parts -> String.join("", parts.stream().map(p -> p.text().orElse("")).toList()))
        .orElse("");
  }

  static void setInstruction(LlmRequest.Builder request, String text) {
    GenerateContentConfig config = request.config().orElseGet(() -> GenerateContentConfig.builder().build());
    String role = config.systemInstruction().flatMap(Content::role).orElse("user");
    request.config(config.toBuilder().systemInstruction(Content.builder().role(role).parts(Part.fromText(text)).build()).build());
  }

  /** Text of the newest user content ("" when it has none, e.g. a tool response). */
  static String userText(LlmRequest request) {
    List<Content> contents = request.contents();
    for (int i = contents.size() - 1; i >= 0; i--) {
      Content content = contents.get(i);
      if (!"user".equals(content.role().orElse(null))) continue;
      List<String> texts = new ArrayList<>();
      for (Part part : content.parts().orElse(List.of())) part.text().filter(t -> !t.isEmpty()).ifPresent(texts::add);
      return String.join(" ", texts);
    }
    return "";
  }

  private static String partsText(List<Part> parts, boolean thoughts) {
    StringBuilder out = new StringBuilder();
    for (Part part : parts) {
      if (part.thought().orElse(false) == thoughts) part.text().ifPresent(out::append);
    }
    return out.toString();
  }

  /** The context block prepended at conversation open: the entries' text, else the payload. */
  static String contextText(ContextResponse context) {
    List<String> entries = new ArrayList<>();
    for (ContextEntry item : context.entries()) {
      if (item != null && item.entry() instanceof String entry && !entry.isEmpty()) entries.add(entry.strip());
    }
    return entries.isEmpty() ? Json.write(context) : String.join("\n\n", entries);
  }
}
