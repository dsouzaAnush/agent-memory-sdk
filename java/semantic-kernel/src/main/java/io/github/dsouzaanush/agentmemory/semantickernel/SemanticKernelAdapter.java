// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

package io.github.dsouzaanush.agentmemory.semantickernel;

import com.microsoft.semantickernel.Kernel;
import com.microsoft.semantickernel.agents.Agent;
import com.microsoft.semantickernel.agents.AgentInvokeOptions;
import com.microsoft.semantickernel.agents.AgentResponseItem;
import com.microsoft.semantickernel.agents.AgentThread;
import com.microsoft.semantickernel.agents.KernelAgent;
import com.microsoft.semantickernel.contents.FunctionCallContent;
import com.microsoft.semantickernel.contextvariables.ContextVariable;
import com.microsoft.semantickernel.hooks.FunctionInvokedEvent;
import com.microsoft.semantickernel.orchestration.FunctionResultMetadata;
import com.microsoft.semantickernel.plugin.KernelPlugin;
import com.microsoft.semantickernel.semanticfunctions.InputVariable;
import com.microsoft.semantickernel.semanticfunctions.KernelArguments;
import com.microsoft.semantickernel.semanticfunctions.KernelFunction;
import com.microsoft.semantickernel.services.KernelContent;
import com.microsoft.semantickernel.services.chatcompletion.AuthorRole;
import com.microsoft.semantickernel.services.chatcompletion.ChatMessageContent;
import com.microsoft.semantickernel.services.chatcompletion.message.ChatMessageImageContent;
import io.github.dsouzaanush.agentmemory.AceRecord;
import io.github.dsouzaanush.agentmemory.AdapterOptions;
import io.github.dsouzaanush.agentmemory.CallOptions;
import io.github.dsouzaanush.agentmemory.ContextFormatter;
import io.github.dsouzaanush.agentmemory.ContextRuntime.PackToolOptions;
import io.github.dsouzaanush.agentmemory.ContextRuntime.Resolved;
import io.github.dsouzaanush.agentmemory.Json;
import io.github.dsouzaanush.agentmemory.PyJson;
import io.github.dsouzaanush.agentmemory.ResponsesItems;
import io.github.dsouzaanush.agentmemory.RuntimeAdapter;
import io.github.dsouzaanush.agentmemory.ToolSpecs;
import java.time.Duration;
import java.util.ArrayList;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.function.Consumer;
import reactor.core.publisher.Mono;

/**
 * Microsoft Semantic Kernel for Java adapter: the memory tools as a kernel
 * plugin, agent wiring and chat-history ingestion. One instance per process,
 * serving every user and session. Port of {@code agentic_context_semantic_kernel}.
 *
 * <p>One call per turn for SK agents ({@code ChatCompletionAgent}, ...):
 *
 * <pre>{@code
 * SemanticKernelAdapter memory = new SemanticKernelAdapter(AdapterOptions.builder("support-bot").build());
 * AgentResponseItem<ChatMessageContent<?>> reply = memory.run(agent, "Where is my order?", "conv-123", CallOptions.of(auth), thread);
 * thread = reply.getThread();
 * memory.release(auth); // when that user is done
 * memory.close();       // on shutdown
 * }</pre>
 *
 * <p>{@link #run} invokes the agent with a clone of its kernel carrying the
 * {@value #PLUGIN_NAME} plugin ({@code recall_customer_context} and
 * {@code get_context_pack}) and with the conversation's context and the
 * context-pack catalog as additional instructions, collects the turn (your
 * message, each function call and result through the kernel's function hooks,
 * the answer) and ingests it: one POST per turn.
 *
 * <p>Kernel-only apps (a chat service with auto function calling, no agent) add
 * {@link #plugin} to their kernel and push the turn from the {@code ChatHistory}
 * with {@link #pushChatHistory}.
 */
public final class SemanticKernelAdapter extends RuntimeAdapter {
  /** The plugin the memory tools live in. */
  public static final String PLUGIN_NAME = "agent_context";

  static final String RECALL_TOPIC_DESCRIPTION = "Optional hint for what you are reaching for (logged for audit only).";
  static final String CONTEXT_PACK_ID_DESCRIPTION = "The pack's id from the [Available context packs] block.";
  static final String CONTEXT_PACK_PARAMS_DESCRIPTION =
      "JSON object of parameter values, keyed by the parameter names in the pack's data needs.";
  static final String CONTEXT_PACK_VERSION_DESCRIPTION = "The pack's `version` from the catalog, when it lists one.";

  private static final String NAME = "SemanticKernelAdapter";

  /** Call id → tool name, so a result pushed after its call still has a Name (Python's transformer keeps the same). */
  private final Map<String, String> toolNames = ResponsesItems.toolNameCache();

  public SemanticKernelAdapter(AdapterOptions opts) {
    super(NAME, "SemanticKernel", opts);
  }

  // ── One-call wiring ──

  /** {@link #run(KernelAgent, List, String, CallOptions, AgentThread, AgentInvokeOptions, boolean, List)} for one user message, both tools. */
  public AgentResponseItem<ChatMessageContent<?>> run(KernelAgent agent, String message, String sessionId, CallOptions call, AgentThread thread) {
    return run(agent, List.of(new ChatMessageContent<>(AuthorRole.USER, message)), sessionId, call, thread, null, true, List.of());
  }

  /**
   * Invoke the agent for one turn (blocking) and ingest it. Returns the last
   * response item ({@code getMessage()}, {@code getThread()}), or null when the
   * agent answered nothing. {@code options} pass through (their kernel, if
   * any, is the one cloned); {@code validPackIds} pins the pack ids this agent
   * advertises (see {@link #makeGetContextPackTool}).
   */
  public AgentResponseItem<ChatMessageContent<?>> run(
      KernelAgent agent,
      List<? extends ChatMessageContent<?>> messages,
      String sessionId,
      CallOptions call,
      AgentThread thread,
      AgentInvokeOptions options,
      boolean contextPackTool,
      List<String> validPackIds) {
    String turnId = UUID.randomUUID().toString().replace("-", "");
    List<Map<String, Object>> tools = Collections.synchronizedList(new ArrayList<>());
    AtomicInteger calls = new AtomicInteger();
    Consumer<FunctionInvokedEvent<?>> collect =
        event -> {
          String callId = turnId + "-call-" + calls.getAndIncrement();
          tools.add(ResponsesItems.functionCall(callId, functionName(event.getFunction().getPluginName(), event.getFunction().getName()), PyJson.toText(arguments(event.getArguments()))));
          Object result = event.getResult() == null ? null : event.getResult().getResult();
          tools.add(ResponsesItems.functionCallOutput(callId, result == null ? "" : PyJson.toText(result)));
        };
    Agent wired = wrap(agent, sessionId, call, null, contextPackTool, validPackIds, collect);
    List<ChatMessageContent<?>> input = new ArrayList<>(messages);
    List<AgentResponseItem<ChatMessageContent<?>>> replies = wired.invokeAsync(input, thread, options).block();
    List<ChatMessageContent<?>> answers = new ArrayList<>();
    AgentResponseItem<ChatMessageContent<?>> last = null;
    for (AgentResponseItem<ChatMessageContent<?>> reply : replies == null ? List.<AgentResponseItem<ChatMessageContent<?>>>of() : replies) {
      // Tool calls and results come from the hook above; an agent that returns its
      // intermediate messages would otherwise record each one twice.
      ChatMessageContent<?> answer = withoutToolTraffic(reply.getMessage());
      if (answer != null) answers.add(answer);
      last = reply;
    }
    List<Map<String, Object>> items = new ArrayList<>(itemsFromMessages(input, turnId, 0));
    synchronized (tools) {
      items.addAll(tools);
    }
    items.addAll(itemsFromMessages(answers, turnId, input.size()));
    runtime.ingestTurn(sessionId, owner -> ResponsesItems.toRecords(items, sessionId, agentId(), owner, turnId, toolNames), call);
    return last;
  }

  /** {@link #wrapAgent(KernelAgent, String, CallOptions, ContextFormatter, boolean, List)} with both tools. */
  public Agent wrapAgent(KernelAgent agent, String sessionId, CallOptions call) {
    return wrapAgent(agent, sessionId, call, null, true, List.of());
  }

  /**
   * An agent that invokes {@code agent} with a clone of its kernel carrying the
   * plugin, and with the context and the context-pack catalog as additional
   * instructions. The original agent and kernel are unchanged. Java SK agents
   * can't be copied with new settings (Python's {@code model_copy}), so the
   * wrapper passes them as {@link AgentInvokeOptions} on every invoke: it works
   * with agents that honor the options' kernel and additional instructions, as
   * {@code ChatCompletionAgent} does. The context is read when wrapping.
   */
  public Agent wrapAgent(KernelAgent agent, String sessionId, CallOptions call, ContextFormatter formatter, boolean contextPackTool, List<String> validPackIds) {
    return wrap(agent, sessionId, call, formatter, contextPackTool, validPackIds, null);
  }

  private Agent wrap(
      KernelAgent agent,
      String sessionId,
      CallOptions call,
      ContextFormatter formatter,
      boolean contextPackTool,
      List<String> validPackIds,
      Consumer<FunctionInvokedEvent<?>> collect) {
    runtime.bindAuth(call.auth(), sessionId, call.ownerId());
    KernelPlugin plugin = plugin(sessionId, call, PLUGIN_NAME, contextPackTool, validPackIds);
    Resolved resolved = runtime.resolve(sessionId, call, false);
    String seeded = runtime.seededContext(resolved, formatter);
    if (contextPackTool) {
      String packs = runtime.contextPackBlock(resolved);
      seeded = seeded.isEmpty() ? packs : packs.isEmpty() ? seeded : seeded + "\n\n" + packs;
    }
    return new MemoryAgent(agent, plugin, seeded.isEmpty() ? null : seeded, collect);
  }

  /** {@code message} without function calls and results (null if nothing else is left). */
  static ChatMessageContent<?> withoutToolTraffic(ChatMessageContent<?> message) {
    if (message.getAuthorRole() == AuthorRole.TOOL) return null;
    List<? extends KernelContent<?>> parts = message.getItems();
    if (parts == null || parts.stream().noneMatch(FunctionCallContent.class::isInstance)) return message;
    String text = message.getContent();
    return text == null || text.isBlank() ? null : new ChatMessageContent<>(message.getAuthorRole(), text);
  }

  /** The kernel {@code base} plus {@code plugin}, keeping its global hooks. */
  static Kernel withPlugin(Kernel base, KernelPlugin plugin) {
    Kernel kernel = (base == null ? Kernel.builder() : base.toBuilder()).withPlugin(plugin).build();
    if (base != null) kernel.getGlobalKernelHooks().addHooks(base.getGlobalKernelHooks());
    return kernel;
  }

  /** Delegates to the agent, adding the plugin kernel and the memory instructions to every invoke. */
  private static final class MemoryAgent implements Agent {
    private final KernelAgent agent;
    private final KernelPlugin plugin;
    private final String instructions;
    private final Consumer<FunctionInvokedEvent<?>> collect;

    MemoryAgent(KernelAgent agent, KernelPlugin plugin, String instructions, Consumer<FunctionInvokedEvent<?>> collect) {
      this.agent = agent;
      this.plugin = plugin;
      this.instructions = instructions;
      this.collect = collect;
    }

    @Override
    public String getId() {
      return agent.getId();
    }

    @Override
    public String getName() {
      return agent.getName();
    }

    @Override
    public String getDescription() {
      return agent.getDescription();
    }

    @Override
    public Mono<List<AgentResponseItem<ChatMessageContent<?>>>> invokeAsync(ChatMessageContent<?> message) {
      return invokeAsync(message, null, null);
    }

    @Override
    public Mono<List<AgentResponseItem<ChatMessageContent<?>>>> invokeAsync(ChatMessageContent<?> message, AgentThread thread) {
      return invokeAsync(message, thread, null);
    }

    @Override
    public Mono<List<AgentResponseItem<ChatMessageContent<?>>>> invokeAsync(ChatMessageContent<?> message, AgentThread thread, AgentInvokeOptions options) {
      List<ChatMessageContent<?>> messages = new ArrayList<>();
      if (message != null) messages.add(message);
      return invokeAsync(messages, thread, options);
    }

    @Override
    public Mono<List<AgentResponseItem<ChatMessageContent<?>>>> invokeAsync(
        List<ChatMessageContent<?>> messages, AgentThread thread, AgentInvokeOptions options) {
      Kernel kernel = withPlugin(options != null && options.getKernel() != null ? options.getKernel() : agent.getKernel(), plugin);
      if (collect != null) {
        kernel.getGlobalKernelHooks().addFunctionInvokedHook(event -> {
          collect.accept(event);
          return event;
        });
      }
      String extra = options == null ? null : options.getAdditionalInstructions();
      String additional = instructions == null ? extra : extra == null || extra.isEmpty() ? instructions : extra + "\n\n" + instructions;
      AgentInvokeOptions merged =
          new AgentInvokeOptions(
              options == null ? null : options.getKernelArguments(), kernel, additional, options == null ? null : options.getInvocationContext());
      return agent.invokeAsync(messages, thread, merged);
    }

    @Override
    public Mono<Void> notifyThreadOfNewMessageAsync(AgentThread thread, ChatMessageContent<?> message) {
      return agent.notifyThreadOfNewMessageAsync(thread, message);
    }
  }

  // ── Primitives ──

  /** {@link #plugin(String, CallOptions, String, boolean, List)} named {@value #PLUGIN_NAME}, with both tools. */
  public KernelPlugin plugin(String sessionId, CallOptions call) {
    return plugin(sessionId, call, PLUGIN_NAME, true, List.of());
  }

  /**
   * A {@code KernelPlugin} with {@link #defaultTools} (or only
   * {@code recall_customer_context} without {@code contextPackTool}), bound to
   * one conversation and user so the model never supplies a customer id.
   */
  public KernelPlugin plugin(String sessionId, CallOptions call, String name, boolean contextPackTool, List<String> validPackIds) {
    List<KernelFunction<?>> tools = contextPackTool ? defaultTools(sessionId, call, validPackIds) : List.of(makeContextRetrievalTool(sessionId, call));
    Map<String, KernelFunction<?>> functions = new LinkedHashMap<>();
    for (KernelFunction<?> tool : tools) {
      KernelFunction<?> f = tool instanceof MemoryFunction memory ? memory.inPlugin(name) : tool;
      functions.put(f.getName(), f);
    }
    return new KernelPlugin(name, null, functions);
  }

  /** Both memory tools as kernel functions, as on every official adapter: {@code recall_customer_context} and {@code get_context_pack}. */
  public List<KernelFunction<?>> defaultTools(String sessionId, CallOptions call, List<String> validPackIds) {
    return List.of(makeContextRetrievalTool(sessionId, call), makeGetContextPackTool(validPackIds, sessionId, call));
  }

  /** {@code recall_customer_context} as a kernel function. */
  public KernelFunction<String> makeContextRetrievalTool(String sessionId, CallOptions call) {
    runtime.bindAuth(call.auth(), sessionId, call.ownerId());
    return new MemoryFunction(
        PLUGIN_NAME,
        ToolSpecs.RECALL_TOOL_NAME,
        ToolSpecs.RECALL_TOOL_DESCRIPTION,
        List.of(InputVariable.build("topic", String.class, RECALL_TOPIC_DESCRIPTION, "", null, false)),
        args -> Json.write(runtime.callTool(ToolSpecs.RECALL_TOOL_NAME, args, sessionId, call, PackToolOptions.none())));
  }

  /** {@link #makeGetContextPackTool(List, String, CallOptions, Map, Duration)} without fixed params, with the default timeout. */
  public KernelFunction<String> makeGetContextPackTool(List<String> validPackIds, String sessionId, CallOptions call) {
    return makeGetContextPackTool(validPackIds, sessionId, call, Map.of(), ToolSpecs.CONTEXT_PACK_TIMEOUT);
  }

  /**
   * {@code get_context_pack} as a kernel function (the official adapters' pack
   * read). {@code validPackIds} are the catalog until a server catalog loads.
   * Never throws: every outcome is a status the model can read.
   */
  public KernelFunction<String> makeGetContextPackTool(
      List<String> validPackIds, String sessionId, CallOptions call, Map<String, Object> paramDefaults, Duration timeout) {
    runtime.bindAuth(call.auth(), sessionId, call.ownerId());
    List<String> ids = validPackIds == null ? List.of() : validPackIds;
    if (!ids.isEmpty()) runtime.pinPacks(ids, NAME);
    PackToolOptions packs = new PackToolOptions(ids, paramDefaults, timeout);
    return new MemoryFunction(
        PLUGIN_NAME,
        ToolSpecs.CONTEXT_PACK_TOOL_NAME,
        ToolSpecs.CONTEXT_PACK_TOOL_DESCRIPTION,
        List.of(
            InputVariable.build("context_pack_id", String.class, CONTEXT_PACK_ID_DESCRIPTION, null, null, true),
            InputVariable.build("params", String.class, CONTEXT_PACK_PARAMS_DESCRIPTION, "", null, false),
            InputVariable.build("context_pack_version", Integer.class, CONTEXT_PACK_VERSION_DESCRIPTION, null, null, false)),
        args -> {
          Map<String, Object> input = new LinkedHashMap<>(args);
          if (input.containsKey("context_pack_version")) input.put("context_pack_version", ToolSpecs.coercePackVersion(input.get("context_pack_version")));
          return Json.write(runtime.callTool(ToolSpecs.CONTEXT_PACK_TOOL_NAME, input, sessionId, call, packs));
        });
  }

  // ── Ingestion ──

  /** Records for {@code history} from {@code start} on (a {@code ChatHistory} or a message list). Pure. */
  public List<AceRecord> snapshot(String sessionId, Iterable<? extends ChatMessageContent<?>> history, String ownerId, int start) {
    return ResponsesItems.toRecords(itemsFromMessages(from(history, start), sessionId, start), sessionId, agentId(), ownerId, null, toolNames);
  }

  /** Post {@code history} from {@code start} on, as one turn (non-blocking delivery); returns the records scheduled. Never throws. */
  public List<AceRecord> pushChatHistory(String sessionId, Iterable<? extends ChatMessageContent<?>> history, int start, CallOptions call) {
    List<Map<String, Object>> items = itemsFromMessages(from(history, start), sessionId, start);
    String turnId = UUID.randomUUID().toString().replace("-", "");
    return runtime.ingestTurn(sessionId, owner -> ResponsesItems.toRecords(items, sessionId, agentId(), owner, turnId, toolNames), call);
  }

  private static List<ChatMessageContent<?>> from(Iterable<? extends ChatMessageContent<?>> history, int start) {
    List<ChatMessageContent<?>> all = new ArrayList<>();
    if (history != null) history.forEach(all::add);
    return all.subList(Math.min(Math.max(start, 0), all.size()), all.size());
  }

  /**
   * SK {@code ChatMessageContent}s → Responses items, in order: text, function
   * calls ({@code FunctionCallContent} items) and function results ({@code tool}
   * messages, keyed by their metadata id) are kept; system messages are
   * skipped. Items without a call id get {@code {idPrefix}-{offset + index}}.
   * Java SK messages carry no reasoning content.
   */
  public static List<Map<String, Object>> itemsFromMessages(List<? extends ChatMessageContent<?>> messages, String idPrefix, int offset) {
    List<Map<String, Object>> items = new ArrayList<>();
    for (int index = 0; index < messages.size(); index++) {
      ChatMessageContent<?> message = messages.get(index);
      String messageId = idPrefix + "-" + (offset + index);
      AuthorRole role = message.getAuthorRole();
      if (role == null || role == AuthorRole.SYSTEM) continue;
      if (role == AuthorRole.TOOL) {
        FunctionResultMetadata<?> metadata = message.getMetadata();
        String id = metadata == null ? null : metadata.getId();
        items.add(ResponsesItems.functionCallOutput(id == null || id.isEmpty() ? messageId + "-call" : id, message.getContent() == null ? "" : message.getContent()));
        continue;
      }
      List<String> texts = new ArrayList<>();
      addText(message, role, texts);
      List<? extends KernelContent<?>> parts = message.getItems();
      for (KernelContent<?> part : parts == null ? List.<KernelContent<?>>of() : parts) {
        if (part instanceof FunctionCallContent fc) {
          String id = fc.getId() == null || fc.getId().isEmpty() ? messageId + "-call" : fc.getId();
          items.add(ResponsesItems.functionCall(id, functionName(fc.getPluginName(), fc.getFunctionName()), PyJson.toText(arguments(fc.getArguments()))));
        } else if (part instanceof ChatMessageContent<?> nested) {
          addText(nested, role, texts);
        }
      }
      String text = role == AuthorRole.USER ? String.join("\n", texts.stream().filter(t -> !t.isEmpty()).toList()) : String.join("", texts);
      if (!text.isBlank() && (role == AuthorRole.USER || role == AuthorRole.ASSISTANT)) {
        items.add(map("type", "message", "role", role.toString(), "content", text, "id", messageId));
      }
    }
    return items;
  }

  private static void addText(ChatMessageContent<?> message, AuthorRole role, List<String> texts) {
    String content = message.getContent();
    if (message instanceof ChatMessageImageContent<?>) {
      if (role == AuthorRole.USER) texts.add(content == null || content.isEmpty() ? "[image]" : "[image: " + content + "]");
    } else if (content != null) {
      texts.add(content);
    }
  }

  /** SK's fully qualified function name, {@code plugin-function}, as Python's {@code FunctionCallContent.name}. */
  private static String functionName(String plugin, String function) {
    String name = function == null ? "" : function;
    return plugin == null || plugin.isEmpty() ? name : plugin + "-" + name;
  }

  private static Map<String, Object> arguments(KernelArguments arguments) {
    Map<String, Object> out = new LinkedHashMap<>();
    if (arguments == null) return out;
    for (Map.Entry<String, ContextVariable<?>> e : arguments.entrySet()) out.put(e.getKey(), e.getValue() == null ? null : e.getValue().getValue());
    return out;
  }

  private static Map<String, Object> map(Object... kv) {
    Map<String, Object> out = new LinkedHashMap<>();
    for (int i = 0; i < kv.length; i += 2) out.put((String) kv[i], kv[i + 1]);
    return out;
  }
}
