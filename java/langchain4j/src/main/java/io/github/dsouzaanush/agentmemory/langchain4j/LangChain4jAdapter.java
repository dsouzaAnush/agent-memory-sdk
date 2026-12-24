// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

package io.github.dsouzaanush.agentmemory.langchain4j;

import dev.langchain4j.agent.tool.ToolExecutionRequest;
import dev.langchain4j.agent.tool.ToolSpecification;
import dev.langchain4j.data.message.UserMessage;
import dev.langchain4j.invocation.InvocationContext;
import dev.langchain4j.invocation.InvocationParameters;
import dev.langchain4j.observability.api.event.AiServiceCompletedEvent;
import dev.langchain4j.observability.api.event.AiServiceErrorEvent;
import dev.langchain4j.observability.api.event.ToolExecutedEvent;
import dev.langchain4j.observability.api.listener.AiServiceListener;
import dev.langchain4j.service.AiServices;
import dev.langchain4j.service.Result;
import dev.langchain4j.service.tool.ToolExecutionResult;
import dev.langchain4j.service.tool.ToolExecutor;
import dev.langchain4j.service.tool.ToolProvider;
import dev.langchain4j.service.tool.ToolProviderResult;
import io.github.dsouzaanush.agentmemory.AceRecord;
import io.github.dsouzaanush.agentmemory.AdapterOptions;
import io.github.dsouzaanush.agentmemory.CallOptions;
import io.github.dsouzaanush.agentmemory.ContextFormatter;
import io.github.dsouzaanush.agentmemory.ContextRuntime;
import io.github.dsouzaanush.agentmemory.ContextRuntime.PackToolOptions;
import io.github.dsouzaanush.agentmemory.ContextRuntime.Resolved;
import io.github.dsouzaanush.agentmemory.Json;
import io.github.dsouzaanush.agentmemory.PerCallAuth;
import io.github.dsouzaanush.agentmemory.RuntimeAdapter;
import io.github.dsouzaanush.agentmemory.ToolSpecs;
import java.time.Instant;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.function.BiFunction;

/**
 * Agent Memory for LangChain4j AI Services (1.x): a system-message
 * transformer that adds the conversation's context and the context-pack
 * catalog, a tool provider with the recall and context-pack tools, and
 * listeners that ingest each finished invocation. Java only: the Python SDK has
 * no counterpart.
 *
 * <p>Holds no credentials: each invocation passes the end user's auth in its
 * {@link InvocationParameters}; the conversation is the invocation's
 * {@code @MemoryId} (or {@link #SESSION_ID}).
 *
 * <pre>{@code
 * interface Assistant {
 *   String chat(@MemoryId String sessionId, @UserMessage String message, InvocationParameters params);
 * }
 * LangChain4jAdapter memory = new LangChain4jAdapter(AdapterOptions.builder("support-bot").build());
 * Assistant assistant = memory.configure(AiServices.builder(Assistant.class).chatModel(model)).build();
 *
 * assistant.chat(sessionId, question, LangChain4jAdapter.params(auth));
 * memory.release(auth); // when that user is done
 * memory.close();       // on shutdown
 * }</pre>
 *
 * <p>One ingest per invocation: the user message, every tool call and result,
 * and the final answer. A failed invocation ingests nothing.
 */
public final class LangChain4jAdapter extends RuntimeAdapter {
  /** Invocation parameter: the end user's {@link PerCallAuth}. Required. */
  public static final String AUTH = "agentMemory.auth";

  /** Invocation parameter: the owner id, checked against a UserContextAuth's user. Optional. */
  public static final String OWNER_ID = "agentMemory.ownerId";

  /** Invocation parameter: the conversation id, when it isn't the invocation's {@code @MemoryId}. Optional. */
  public static final String SESSION_ID = "agentMemory.sessionId";

  private final ContextFormatter formatter;
  private final boolean contextPackTool;
  private final PackToolOptions packs;
  /** Tool records per running invocation, ingested with the turn when it completes. */
  private final Map<UUID, List<AceRecord>> toolRecords = new ConcurrentHashMap<>();

  public LangChain4jAdapter(AdapterOptions opts) {
    this(opts, ContextFormatter.standard(), true, PackToolOptions.none());
  }

  /**
   * @param formatter renders the seeded context
   * @param contextPackTool offer {@code get_context_pack} and add its
   *     instruction and catalog to the system message (default true, as on the
   *     official adapters)
   * @param packs ids that stand in for the catalog until the server's loads,
   *     fixed params, and the pack timeout
   */
  public LangChain4jAdapter(AdapterOptions opts, ContextFormatter formatter, boolean contextPackTool, PackToolOptions packs) {
    super("LangChain4jAdapter", "LangChain4j", opts);
    this.formatter = formatter;
    this.contextPackTool = contextPackTool;
    this.packs = packs == null ? PackToolOptions.none() : packs;
    // Pinned so the system message's catalog lists the same fallback ids the tool accepts.
    if (contextPackTool && !this.packs.validPackIds().isEmpty()) runtime.pinPacks(this.packs.validPackIds(), "LangChain4jAdapter");
  }

  /** The invocation parameters that carry the user: pass them to the AI Service method. */
  public static InvocationParameters params(PerCallAuth auth) {
    InvocationParameters params = new InvocationParameters();
    params.put(AUTH, auth);
    return params;
  }

  /** {@link #params(PerCallAuth)} plus a session id, for services without {@code @MemoryId}. */
  public static InvocationParameters params(PerCallAuth auth, String sessionId) {
    InvocationParameters params = params(auth);
    params.put(SESSION_ID, sessionId);
    return params;
  }

  /** Install the system-message transformer, the tool provider and the listeners on {@code builder}. */
  public <T> AiServices<T> configure(AiServices<T> builder) {
    builder.systemMessageTransformer(systemMessageTransformer());
    builder.toolProvider(toolProvider());
    builder.registerListeners(listeners());
    return builder;
  }

  /**
   * Appends the FAST context (AUTO mode) and the context-pack instruction and
   * {@code [Available context packs]} catalog to the system message. The
   * conversation's one context read is cached; the catalog refreshes as the
   * official adapters' does. An invocation without auth is left unchanged.
   */
  public BiFunction<String, InvocationContext, String> systemMessageTransformer() {
    return (system, context) -> {
      Who who = who(context);
      if (who.call().auth() == null || who.sessionId() == null) return system;
      Resolved resolved = runtime.resolve(who.sessionId(), who.call(), false);
      List<String> parts = new ArrayList<>(3);
      if (system != null && !system.isEmpty()) parts.add(system);
      String seeded = runtime.seededContext(resolved, formatter);
      if (!seeded.isEmpty()) parts.add(seeded);
      if (contextPackTool) parts.add(runtime.contextPackBlock(resolved));
      return parts.isEmpty() ? system : String.join("\n\n", parts);
    };
  }

  /** The recall tool and (unless disabled) the context-pack tool, bound to each invocation's user. */
  public ToolProvider toolProvider() {
    return request -> {
      Who who = who(request.invocationContext());
      ToolProviderResult.Builder result = ToolProviderResult.builder();
      for (ToolSpecs.ToolSpec spec : ToolSpecs.toolSpecs(contextPackTool)) {
        result.add(Schemas.toolSpecification(spec), new MemoryToolExecutor(spec.name(), who));
      }
      return result.build();
    };
  }

  /** Listeners that record tool calls and ingest each completed invocation. */
  public List<AiServiceListener<?>> listeners() {
    return List.of(
        listener(ToolExecutedEvent.class, this::onToolExecuted),
        listener(AiServiceCompletedEvent.class, this::onCompleted),
        listener(AiServiceErrorEvent.class, event -> toolRecords.remove(event.invocationContext().invocationId())));
  }

  private void onToolExecuted(ToolExecutedEvent event) {
    InvocationContext context = event.invocationContext();
    Who who = who(context);
    if (who.sessionId() == null) return;
    ToolExecutionRequest request = event.request();
    String turnId = turnId(context);
    Instant now = Instant.now();
    List<AceRecord> records = toolRecords.computeIfAbsent(context.invocationId(), k -> new ArrayList<>());
    synchronized (records) {
      String callId = request.id() != null && !request.id().isEmpty() ? request.id() : turnId + "-t" + records.size() / 2;
      records.add(
          agentRecord(who.sessionId(), turnId, callId, AceRecord.TOOL_CALL, now)
              .category(AceRecord.TRACE)
              .variable(Map.of("Name", request.name(), "InputValueText", request.arguments() == null ? "" : request.arguments()))
              .build());
      records.add(
          agentRecord(who.sessionId(), turnId, callId + "-out", AceRecord.TOOL_RESULT, now)
              .category(AceRecord.TRACE)
              .variable(Map.of("Name", request.name(), "OutputValueText", event.resultText() == null ? "" : event.resultText()))
              .build());
    }
  }

  private void onCompleted(AiServiceCompletedEvent event) {
    InvocationContext context = event.invocationContext();
    List<AceRecord> tools = toolRecords.remove(context.invocationId());
    Who who = who(context);
    if (who.sessionId() == null || who.call().auth() == null) return;
    String turnId = turnId(context);
    runtime.ingestTurn(
        who.sessionId(),
        owner -> {
          List<AceRecord> out = new ArrayList<>();
          String user = userText(context);
          if (!user.isEmpty()) {
            out.add(
                AceRecord.builder()
                    .eventId(turnId + "-user")
                    .sessionId(who.sessionId())
                    .agentId(agentId())
                    .interactionId(turnId)
                    .eventType(AceRecord.USER_MESSAGE)
                    .participantId(owner)
                    .content(user)
                    .timestamp(context.timestamp() == null ? Instant.now() : context.timestamp())
                    .build());
          }
          if (tools != null) {
            synchronized (tools) {
              out.addAll(tools);
            }
          }
          String text = resultText(event.result().orElse(null));
          if (!text.isEmpty()) {
            out.add(agentRecord(who.sessionId(), turnId, turnId + "-response", AceRecord.AGENT_RESPONSE, Instant.now()).content(text).build());
          }
          return out;
        },
        who.call());
  }

  private AceRecord.Builder agentRecord(String sessionId, String turnId, String eventId, String eventType, Instant at) {
    return AceRecord.builder()
        .eventId(eventId)
        .sessionId(sessionId)
        .agentId(agentId())
        .interactionId(turnId)
        .eventType(eventType)
        .participantId(agentId())
        .timestamp(at);
  }

  /** {@code turn-} + 12 hex characters of the invocation id: stable across a turn's events. */
  private static String turnId(InvocationContext context) {
    UUID id = context.invocationId();
    return id == null ? ContextRuntime.newTurnId() : "turn-" + id.toString().replace("-", "").substring(0, 12);
  }

  private static String userText(InvocationContext context) {
    UserMessage message = context.originalUserMessage() != null ? context.originalUserMessage() : context.userMessage();
    return message != null && message.hasSingleText() ? message.singleText() : "";
  }

  /** The final answer as text: a String, a {@code Result}'s content, or anything else as JSON. */
  static String resultText(Object result) {
    Object value = result instanceof Result<?> r ? r.content() : result;
    if (value == null) return "";
    if (value instanceof String s) return s;
    try {
      return Json.write(value);
    } catch (RuntimeException e) {
      return String.valueOf(value);
    }
  }

  record Who(String sessionId, CallOptions call) {}

  static Who who(InvocationContext context) {
    if (context == null) return new Who(null, new CallOptions(null, null));
    InvocationParameters params = context.invocationParameters();
    Map<String, Object> map = params == null ? Map.of() : params.asMap();
    Object auth = map.get(AUTH);
    if (auth != null && !(auth instanceof PerCallAuth)) {
      throw new IllegalArgumentException(
          "LangChain4jAdapter: " + AUTH + " takes a UserContextAuth, ContextAuth or ApiKeyAuth, got " + auth.getClass().getName());
    }
    Object owner = map.get(OWNER_ID);
    Object session = map.get(SESSION_ID);
    if (session == null) {
      Object memoryId = context.chatMemoryId();
      // LangChain4j's placeholder when the method has no @MemoryId.
      if (memoryId != null && !"default".equals(memoryId)) session = memoryId;
    }
    return new Who(session == null ? null : String.valueOf(session), new CallOptions((PerCallAuth) auth, owner == null ? null : String.valueOf(owner)));
  }

  private static <T extends dev.langchain4j.observability.api.event.AiServiceEvent> AiServiceListener<T> listener(
      Class<T> type, java.util.function.Consumer<T> handler) {
    return new AiServiceListener<>() {
      @Override
      public Class<T> getEventClass() {
        return type;
      }

      @Override
      public void onEvent(T event) {
        handler.accept(event);
      }
    };
  }

  /** One memory tool for one invocation's user. Never throws for a bad call. */
  private final class MemoryToolExecutor implements ToolExecutor {
    private final String name;
    private final Who who;

    MemoryToolExecutor(String name, Who who) {
      this.name = name;
      this.who = who;
    }

    @Override
    public String execute(ToolExecutionRequest request, Object memoryId) {
      return Json.write(runtime.callTool(name, request.arguments(), who.sessionId(), who.call(), packs));
    }

    @Override
    public ToolExecutionResult executeWithContext(ToolExecutionRequest request, InvocationContext context) {
      return ToolExecutionResult.builder().resultText(execute(request, context == null ? null : context.chatMemoryId())).build();
    }
  }
}
