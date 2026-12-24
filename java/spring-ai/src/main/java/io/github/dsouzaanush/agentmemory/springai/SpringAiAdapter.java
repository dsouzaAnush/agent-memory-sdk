// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

package io.github.dsouzaanush.agentmemory.springai;

import io.github.dsouzaanush.agentmemory.AceRecord;
import io.github.dsouzaanush.agentmemory.AdapterOptions;
import io.github.dsouzaanush.agentmemory.CallOptions;
import io.github.dsouzaanush.agentmemory.ContextFormatter;
import io.github.dsouzaanush.agentmemory.ContextRuntime;
import io.github.dsouzaanush.agentmemory.ContextRuntime.PackToolOptions;
import io.github.dsouzaanush.agentmemory.ContextRuntime.Resolved;
import io.github.dsouzaanush.agentmemory.PerCallAuth;
import io.github.dsouzaanush.agentmemory.RuntimeAdapter;
import io.github.dsouzaanush.agentmemory.ToolSpecs;
import java.time.Instant;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import org.springframework.ai.chat.client.ChatClientMessageAggregator;
import org.springframework.ai.chat.client.ChatClientRequest;
import org.springframework.ai.chat.client.ChatClientResponse;
import org.springframework.ai.chat.client.advisor.api.AdvisorChain;
import org.springframework.ai.chat.client.advisor.api.BaseAdvisor;
import org.springframework.ai.chat.client.advisor.api.MemoryAdvisor;
import org.springframework.ai.chat.client.advisor.api.StreamAdvisorChain;
import org.springframework.ai.chat.messages.AssistantMessage;
import org.springframework.ai.chat.messages.part.ReasoningPart;
import org.springframework.ai.chat.model.ChatResponse;
import org.springframework.ai.chat.model.Generation;
import org.springframework.ai.tool.ToolCallback;
import org.springframework.core.Ordered;
import reactor.core.publisher.Flux;

/**
 * Agent Memory for Spring AI's {@code ChatClient} (2.x): an advisor that adds
 * the conversation's context and the context-pack catalog to the system
 * message and ingests each finished turn, plus the recall and context-pack
 * tools. Java only: the Python SDK has no counterpart.
 *
 * <p>Holds no credentials: each request passes the end user's auth as an
 * advisor param, next to the conversation id Spring AI's memory advisors use.
 *
 * <pre>{@code
 * SpringAiAdapter memory = new SpringAiAdapter(AdapterOptions.builder("support-bot").build());
 * ChatClient chat = ChatClient.builder(model).defaultAdvisors(memory).defaultToolCallbacks(memory.toolCallbacks()).build();
 *
 * String reply = chat.prompt(question)
 *     .advisors(a -> a.param(SpringAiAdapter.SESSION_ID, sessionId).param(SpringAiAdapter.AUTH, auth))
 *     .toolContext(SpringAiAdapter.toolContext(sessionId, auth))
 *     .call().content();
 * memory.release(auth); // when that user is done
 * memory.close();       // on shutdown
 * }</pre>
 *
 * <p>One ingest per turn: the user message, the model's reasoning and its final
 * text. The advisor runs outside Spring AI's tool-calling loop, so tool calls
 * made inside that loop are not recorded.
 */
public final class SpringAiAdapter extends RuntimeAdapter implements BaseAdvisor {
  /** Advisor param: the conversation id (Spring AI's own {@link MemoryAdvisor#CONVERSATION_ID}). */
  public static final String SESSION_ID = MemoryAdvisor.CONVERSATION_ID;

  /** Advisor and tool-context param: the end user's {@link PerCallAuth}. */
  public static final String AUTH = "agent_memory_auth";

  /** Advisor and tool-context param: the owner id, checked against a UserContextAuth's user. Optional. */
  public static final String OWNER_ID = "agent_memory_owner_id";

  /** Before Spring AI's tool-calling advisor ({@code HIGHEST_PRECEDENCE + 300}), so a turn is seen once. */
  public static final int DEFAULT_ORDER = Ordered.HIGHEST_PRECEDENCE + 200;

  private static final String TURN = "agent_memory_turn";

  private record Turn(String sessionId, CallOptions call, String userMessage, String turnId, Instant startedAt) {}

  private final ContextFormatter formatter;
  private final boolean contextPackTool;
  private final int order;

  public SpringAiAdapter(AdapterOptions opts) {
    this(opts, ContextFormatter.standard(), true, DEFAULT_ORDER);
  }

  /**
   * @param formatter renders the seeded context
   * @param contextPackTool add the pack instruction and catalog to the system
   *     message, as the official adapters do; pair it with {@link #toolCallbacks()}
   * @param order the advisor's order
   */
  public SpringAiAdapter(AdapterOptions opts, ContextFormatter formatter, boolean contextPackTool, int order) {
    super("SpringAiAdapter", "SpringAI", opts);
    this.formatter = formatter;
    this.contextPackTool = contextPackTool;
    this.order = order;
  }

  /** The tool context that carries the user for {@link #toolCallbacks()}: {@code .toolContext(toolContext(sessionId, auth))}. */
  public static Map<String, Object> toolContext(String sessionId, PerCallAuth auth) {
    return Map.of(SESSION_ID, sessionId, AUTH, auth);
  }

  @Override
  public String getName() {
    return "SpringAiAdapter";
  }

  @Override
  public int getOrder() {
    return order;
  }

  /**
   * Adds the FAST context (AUTO mode) and the context-pack instruction and
   * {@code [Available context packs]} catalog to the system message. The
   * conversation's one context read is cached; the catalog refreshes as the
   * official adapters' does. A request without a session id or memory auth passes through.
   */
  @Override
  public ChatClientRequest before(ChatClientRequest request, AdvisorChain chain) {
    Map<String, Object> context = request.context();
    Object sid = context.get(SESSION_ID);
    if (sid == null) return request;
    String sessionId = String.valueOf(sid);
    CallOptions call = callOptions(context);
    // A call without memory auth runs unchanged (as the LangChain4j adapter does), so adding the advisor never fails it.
    if (call.auth() == null) return request;
    Resolved resolved = runtime.resolve(sessionId, call, false);
    List<String> parts = new ArrayList<>(2);
    String seeded = runtime.seededContext(resolved, formatter);
    if (!seeded.isEmpty()) parts.add(seeded);
    if (contextPackTool) parts.add(runtime.contextPackBlock(resolved));
    String userText = request.prompt().getUserMessage().getText();
    Turn turn = new Turn(sessionId, call, userText == null ? "" : userText, ContextRuntime.newTurnId(), Instant.now());
    ChatClientRequest.Builder next = request.mutate().context(TURN, turn);
    if (!parts.isEmpty()) {
      String extra = String.join("\n\n", parts);
      next.prompt(
          request.prompt().augmentSystemMessage(system -> {
            String base = system.getText();
            return system.mutate().text(base == null || base.isEmpty() ? extra : base + "\n\n" + extra).build();
          }));
    }
    return next.build();
  }

  /** Ingests the finished turn. Best-effort: a mapping or delivery problem never fails it. */
  @Override
  public ChatClientResponse after(ChatClientResponse response, AdvisorChain chain) {
    if (response.context().get(TURN) instanceof Turn turn) {
      runtime.ingestTurn(turn.sessionId(), owner -> records(turn, owner, response.chatResponse()), turn.call());
    }
    return response;
  }

  /** Streams through unchanged, ingesting the aggregated turn once the stream completes. */
  @Override
  public Flux<ChatClientResponse> adviseStream(ChatClientRequest request, StreamAdvisorChain chain) {
    ChatClientRequest advised = before(request, chain);
    return new ChatClientMessageAggregator()
        .aggregateChatClientResponse(chain.nextStream(advised), aggregated -> after(withTurn(aggregated, advised), chain));
  }

  private static ChatClientResponse withTurn(ChatClientResponse response, ChatClientRequest request) {
    Object turn = request.context().get(TURN);
    return turn == null ? response : response.mutate().context(TURN, turn).build();
  }

  private List<AceRecord> records(Turn turn, String owner, ChatResponse chatResponse) {
    String agentId = runtime.agentId();
    List<AceRecord> out = new ArrayList<>();
    if (!turn.userMessage().isEmpty()) {
      out.add(
          AceRecord.builder()
              .eventId(turn.turnId() + "-user")
              .sessionId(turn.sessionId())
              .agentId(agentId)
              .interactionId(turn.turnId())
              .eventType(AceRecord.USER_MESSAGE)
              .participantId(owner)
              .content(turn.userMessage())
              .timestamp(turn.startedAt())
              .build());
    }
    if (chatResponse == null) return out;
    Instant now = Instant.now();
    List<Generation> generations = chatResponse.getResults();
    for (int i = 0; i < generations.size(); i++) {
      AssistantMessage message = generations.get(i).getOutput();
      String id = turn.turnId() + (generations.size() == 1 ? "" : "-g" + i);
      StringBuilder reasoning = new StringBuilder();
      for (ReasoningPart part : message.getReasoning()) {
        String text = part.text() != null ? part.text() : part.summary();
        if (text != null && !text.isEmpty()) reasoning.append(reasoning.length() == 0 ? "" : "\n").append(text);
      }
      if (reasoning.length() > 0) {
        out.add(agentRecord(turn, id + "-reasoning", AceRecord.AGENT_REASONING, now)
            .category(AceRecord.TRACE)
            .variable(Map.of("OutputValueText", reasoning.toString()))
            .build());
      }
      String text = message.getText();
      if (text != null && !text.isEmpty()) {
        out.add(agentRecord(turn, id + "-response", AceRecord.AGENT_RESPONSE, now).content(text).build());
      }
    }
    return out;
  }

  private AceRecord.Builder agentRecord(Turn turn, String eventId, String eventType, Instant at) {
    return AceRecord.builder()
        .eventId(eventId)
        .sessionId(turn.sessionId())
        .agentId(runtime.agentId())
        .interactionId(turn.turnId())
        .eventType(eventType)
        .participantId(runtime.agentId())
        .timestamp(at);
  }

  /**
   * The recall tool and the context-pack tool. They take the user from the
   * tool context ({@link #toolContext}), so one set serves every user; a call
   * without it answers {@code not_ready} (pack) or an empty context (recall).
   */
  public List<ToolCallback> toolCallbacks() {
    return toolCallbacks(null, null, PackToolOptions.none(), true);
  }

  /**
   * The recall tool and (unless {@code contextPackTool} is false) the
   * context-pack tool, bound to one conversation and its end user, so the
   * model never supplies an owner. {@code packs.validPackIds} stand in for the
   * catalog until the server's loads.
   */
  public List<ToolCallback> toolCallbacks(String sessionId, CallOptions call, PackToolOptions packs, boolean contextPackTool) {
    PackToolOptions p = packs == null ? PackToolOptions.none() : packs;
    // Pinned so the system message's catalog lists the same fallback ids the tool accepts.
    if (contextPackTool && !p.validPackIds().isEmpty()) runtime.pinPacks(p.validPackIds(), "SpringAiAdapter");
    if (call != null && call.auth() != null) runtime.bindAuth(call.auth(), sessionId, call.ownerId());
    List<ToolCallback> tools = new ArrayList<>(2);
    for (ToolSpecs.ToolSpec spec : ToolSpecs.toolSpecs(contextPackTool)) {
      tools.add(new MemoryToolCallback(runtime, spec, sessionId, call, p));
    }
    return tools;
  }

  static CallOptions callOptions(Map<String, ?> context) {
    Object auth = context.get(AUTH);
    Object owner = context.get(OWNER_ID);
    if (auth != null && !(auth instanceof PerCallAuth)) {
      throw new IllegalArgumentException(
          "SpringAiAdapter: " + AUTH + " takes a UserContextAuth, ContextAuth or ApiKeyAuth, got " + auth.getClass().getName());
    }
    return new CallOptions((PerCallAuth) auth, owner == null ? null : String.valueOf(owner));
  }
}
