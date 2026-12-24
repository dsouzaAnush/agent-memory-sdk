// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

package io.github.dsouzaanush.agentmemory.bedrock;

import io.github.dsouzaanush.agentmemory.AceRecord;
import io.github.dsouzaanush.agentmemory.AdapterOptions;
import io.github.dsouzaanush.agentmemory.CallOptions;
import io.github.dsouzaanush.agentmemory.ContextFormatter;
import io.github.dsouzaanush.agentmemory.ContextRuntime.PackToolOptions;
import io.github.dsouzaanush.agentmemory.ContextRuntime.Resolved;
import io.github.dsouzaanush.agentmemory.Json;
import io.github.dsouzaanush.agentmemory.PerCallAuth;
import io.github.dsouzaanush.agentmemory.PyJson;
import io.github.dsouzaanush.agentmemory.ResponsesItems;
import io.github.dsouzaanush.agentmemory.RuntimeAdapter;
import io.github.dsouzaanush.agentmemory.ToolSpecs;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashMap;
import java.util.HexFormat;
import java.util.IdentityHashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.Set;
import java.util.concurrent.CompletionException;
import java.util.function.Consumer;
import software.amazon.awssdk.services.bedrockagentruntime.BedrockAgentRuntimeAsyncClient;
import software.amazon.awssdk.services.bedrockagentruntime.model.ApiInvocationInput;
import software.amazon.awssdk.services.bedrockagentruntime.model.ApiParameter;
import software.amazon.awssdk.services.bedrockagentruntime.model.ContentBody;
import software.amazon.awssdk.services.bedrockagentruntime.model.FunctionInvocationInput;
import software.amazon.awssdk.services.bedrockagentruntime.model.FunctionParameter;
import software.amazon.awssdk.services.bedrockagentruntime.model.FunctionResult;
import software.amazon.awssdk.services.bedrockagentruntime.model.InvocationInputMember;
import software.amazon.awssdk.services.bedrockagentruntime.model.InvocationResultMember;
import software.amazon.awssdk.services.bedrockagentruntime.model.InvokeAgentRequest;
import software.amazon.awssdk.services.bedrockagentruntime.model.InvokeAgentResponseHandler;
import software.amazon.awssdk.services.bedrockagentruntime.model.PayloadPart;
import software.amazon.awssdk.services.bedrockagentruntime.model.ResponseState;
import software.amazon.awssdk.services.bedrockagentruntime.model.ResponseStream;
import software.amazon.awssdk.services.bedrockagentruntime.model.ReturnControlPayload;
import software.amazon.awssdk.services.bedrockagentruntime.model.SessionState;

/**
 * Amazon Bedrock Agents ({@code InvokeAgent}) adapter: one instance per Bedrock
 * agent alias, serving every user and session. Port of
 * {@code agentic_context_bedrock_agents}.
 *
 * <p>Add the memory tools ({@code recall_customer_context} and
 * {@code get_context_pack}) to your agent once, as a {@code RETURN_CONTROL}
 * action group described by {@link #actionGroup()} (no Lambda: the adapter
 * answers them in your process). Then run each turn through {@link #invoke}:
 *
 * <pre>{@code
 * BedrockAgentsAdapter memory = new BedrockAgentsAdapter(
 *     AdapterOptions.builder("support-bot").build(), BedrockAgentRuntimeAsyncClient.create(), AGENT_ID, ALIAS_ID);
 * BedrockAgentTurn turn = memory.invoke("Where is my order?", "conv-123", CallOptions.of(auth));
 * memory.release(auth); // when that user is done
 * memory.close();       // on shutdown
 * }</pre>
 *
 * <p>{@code invoke} passes the conversation's context and the context-pack
 * catalog as the {@value #CONTEXT_ATTRIBUTE} prompt session attribute (the
 * default orchestration template includes {@code $prompt_session_attributes$}),
 * answers the memory tools and re-invokes, and ingests the turn with traces:
 * rationale, model reasoning, action group, knowledge base, code interpreter and
 * collaborator calls with their results, then the answer. A
 * {@code returnControl} for your own action groups ends the turn with
 * {@link BedrockAgentTurn#returnControl()} set; send your results back with
 * {@code invoke(null, ...)} and {@link InvokeOptions.Builder#returnControlResults}.
 * The Bedrock session id is the Agent Memory session id.
 */
public final class BedrockAgentsAdapter extends RuntimeAdapter {
  /** The {@code RETURN_CONTROL} action group the memory tools live in. */
  public static final String ACTION_GROUP = "agent_context";

  /** The prompt session attribute that carries the context and the pack catalog. */
  public static final String CONTEXT_ATTRIBUTE = "agent_context";

  static final String RECALL_TOPIC_DESCRIPTION = "Optional hint for what you are reaching for (logged for audit only).";
  static final String CONTEXT_PACK_ID_DESCRIPTION = "The pack's id from the [Available context packs] block.";
  static final String CONTEXT_PACK_PARAMS_DESCRIPTION =
      "JSON object of parameter values, keyed by the parameter names in the pack's data needs.";
  static final String CONTEXT_PACK_VERSION_DESCRIPTION = "The pack's `version` from the catalog, when it lists one.";

  // Bedrock caps a function description at 1200 characters. The versioning rules the full description
  // ends with also reach the model through the context-pack instruction in CONTEXT_ATTRIBUTE.
  static final String PACK_DESCRIPTION = packDescription();

  private static final String NAME = "BedrockAgentsAdapter";
  private static final Set<String> NOT_TOOLS = Set.of("FINISH", "ASK_USER");

  private final BedrockAgentRuntimeAsyncClient client;
  private final String bedrockAgentId;
  private final String bedrockAgentAliasId;
  private final boolean includeCollaboratorTraces;
  /** Call id → tool name, so a result posted in a later invoke still carries its tool's name. */
  private final Map<String, String> toolNames = ResponsesItems.toolNameCache();
  /** Session → auth (by identity, as Python's id(auth)) → memory results held while the caller answers its own action groups. */
  private final Map<String, Map<PerCallAuth, Held>> held = new HashMap<>();

  private record Held(String invocationId, List<InvocationResultMember> results) {}

  /**
   * @param client the Bedrock Agent Runtime client {@link #invoke} uses (null if you only push)
   * @param bedrockAgentId default agent id for {@link #invoke}
   * @param bedrockAgentAliasId default alias id for {@link #invoke}
   */
  public BedrockAgentsAdapter(AdapterOptions opts, BedrockAgentRuntimeAsyncClient client, String bedrockAgentId, String bedrockAgentAliasId) {
    this(opts, client, bedrockAgentId, bedrockAgentAliasId, false);
  }

  /**
   * @param includeCollaboratorTraces also post sub-agents' own traces in a
   *     multi-agent collaboration (the collaborator call and its answer are always posted)
   */
  public BedrockAgentsAdapter(
      AdapterOptions opts, BedrockAgentRuntimeAsyncClient client, String bedrockAgentId, String bedrockAgentAliasId, boolean includeCollaboratorTraces) {
    super(NAME, "BedrockAgents", opts);
    this.client = client;
    this.bedrockAgentId = bedrockAgentId == null ? "" : bedrockAgentId;
    this.bedrockAgentAliasId = bedrockAgentAliasId == null ? "" : bedrockAgentAliasId;
    this.includeCollaboratorTraces = includeCollaboratorTraces;
  }

  // ── Agent setup ──

  /** {@link #actionGroup(String, boolean)} with {@link #ACTION_GROUP} and both tools. */
  public static Map<String, Object> actionGroup() {
    return actionGroup(ACTION_GROUP, true);
  }

  /**
   * The {@code CreateAgentActionGroup} request fields (add {@code agentId} and
   * {@code agentVersion}), in the API's JSON shape: {@code recall_customer_context}
   * and, with {@code contextPackTool}, {@code get_context_pack} as a
   * {@code RETURN_CONTROL} function schema. Pass the same {@code contextPackTool}
   * to {@link #invoke}.
   */
  public static Map<String, Object> actionGroup(String name, boolean contextPackTool) {
    List<Map<String, Object>> functions = new ArrayList<>();
    functions.add(
        map(
            "name", ToolSpecs.RECALL_TOOL_NAME,
            "description", ToolSpecs.RECALL_TOOL_DESCRIPTION.substring(0, Math.min(1200, ToolSpecs.RECALL_TOOL_DESCRIPTION.length())),
            "parameters", map("topic", param("string", RECALL_TOPIC_DESCRIPTION, false))));
    if (contextPackTool) {
      functions.add(
          map(
              "name", ToolSpecs.CONTEXT_PACK_TOOL_NAME,
              "description", PACK_DESCRIPTION,
              "parameters",
                  map(
                      "context_pack_id", param("string", CONTEXT_PACK_ID_DESCRIPTION, true),
                      "params", param("string", CONTEXT_PACK_PARAMS_DESCRIPTION, false),
                      "context_pack_version", param("integer", CONTEXT_PACK_VERSION_DESCRIPTION, false))));
    }
    return map(
        "actionGroupName", name,
        "actionGroupExecutor", map("customControl", "RETURN_CONTROL"),
        "functionSchema", map("functions", functions),
        "actionGroupState", "ENABLED");
  }

  private static Map<String, Object> param(String type, String description, boolean required) {
    return map("type", type, "description", description, "required", required);
  }

  private static String packDescription() {
    String full = ToolSpecs.CONTEXT_PACK_TOOL_DESCRIPTION;
    String guidance = ToolSpecs.CONTEXT_PACK_VERSION_GUIDANCE;
    String base = full.endsWith(guidance) ? full.substring(0, full.length() - guidance.length()) : full;
    return base.strip() + "\n\nVersioning rules are in the context-pack instruction.";
  }

  // ── One-call wiring ──

  /** {@link #invoke(String, InvokeOptions)} with the defaults. */
  public BedrockAgentTurn invoke(String inputText, String sessionId, CallOptions call) {
    return invoke(inputText, InvokeOptions.builder(sessionId, call).build());
  }

  /**
   * Run one turn: add the context, {@code InvokeAgent} with traces, answer the
   * memory tools (up to {@code maxRoundTrips}), ingest the turn. Blocks until
   * the stream ends. To continue after {@link BedrockAgentTurn#returnControl()},
   * pass a null {@code inputText} with your {@code returnControlResults} and
   * {@code invocationId}; memory results from the same round are added for you.
   * If {@code maxRoundTrips} runs out while Bedrock waits on memory answers,
   * {@code returnControl()} is set too; resume with a null {@code inputText}
   * and that {@code invocationId} alone.
   */
  public BedrockAgentTurn invoke(String inputText, InvokeOptions opts) {
    if (client == null) throw new IllegalStateException(NAME + ".invoke needs a BedrockAgentRuntimeAsyncClient");
    String sessionId = opts.sessionId;
    CallOptions call = opts.call;
    Resolved resolved = runtime.resolve(sessionId, call, false);
    String seeded = runtime.seededContext(resolved, opts.formatter);
    PackToolOptions packs = PackToolOptions.none();
    if (opts.contextPackTool) {
      if (!opts.validPackIds.isEmpty()) runtime.pinPacks(opts.validPackIds, NAME);
      packs = new PackToolOptions(opts.validPackIds, Map.of(), null);
      seeded = join(seeded, runtime.contextPackBlock(resolved));
    }
    SessionState base = opts.sessionState == null ? SessionState.builder().build() : opts.sessionState;
    if (!seeded.isEmpty()) {
      Map<String, String> attributes = new LinkedHashMap<>(base.hasPromptSessionAttributes() ? base.promptSessionAttributes() : Map.of());
      attributes.put(CONTEXT_ATTRIBUTE, seeded);
      base = base.toBuilder().promptSessionAttributes(attributes).build();
    }

    List<InvocationResultMember> results = new ArrayList<>(opts.returnControlResults);
    String invocationId = opts.invocationId;
    Held kept;
    synchronized (held) {
      Map<PerCallAuth, Held> byAuth = held.get(sessionId);
      kept = byAuth == null ? null : byAuth.get(call.auth());
      // Held results go with the caller's own, or alone when the caller resumes
      // (inputText null) a round that ran out of round trips.
      boolean merge = kept != null && (invocationId == null || invocationId.equals(kept.invocationId())) && (!results.isEmpty() || inputText == null);
      if (!merge && inputText == null && results.isEmpty()) {
        throw new IllegalArgumentException(
            NAME + ".invoke(null, ...) needs returnControlResults, or the invocationId of a round handed back with turn.returnControl");
      }
      if (byAuth != null && byAuth.remove(call.auth()) != null && byAuth.isEmpty()) held.remove(sessionId);
      if (!merge) kept = null;
    }
    if (kept != null) {
      invocationId = kept.invocationId();
      // Our action group's calls are answered already: drop any answer the caller gave them.
      results.removeIf(r -> ACTION_GROUP.equals(resultGroupOf(r)));
      results.addAll(0, kept.results());
    }

    List<BedrockInvocation> invocations = new ArrayList<>();
    List<ResponseStream> allEvents = new ArrayList<>();
    String text = inputText;
    ReturnControlPayload pending = null;
    ReturnControlPayload control = null;
    try {
      for (int round = 0; round < Math.max(1, opts.maxRoundTrips); round++) {
        SessionState.Builder stateBuilder = base.toBuilder();
        if (!results.isEmpty()) stateBuilder.returnControlInvocationResults(results).invocationId(invocationId);
        SessionState state = stateBuilder.build();
        InvokeAgentRequest.Builder request =
            InvokeAgentRequest.builder()
                .agentId(opts.bedrockAgentId != null ? opts.bedrockAgentId : bedrockAgentId)
                .agentAliasId(opts.bedrockAgentAliasId != null ? opts.bedrockAgentAliasId : bedrockAgentAliasId)
                .sessionId(sessionId)
                .enableTrace(true);
        if (opts.request != null) opts.request.accept(request);
        if (text != null && !text.isEmpty()) request.inputText(text);
        Map<String, Object> shapedState = Shapes.pojo(state);
        if (!shapedState.isEmpty()) request.sessionState(state);
        List<ResponseStream> events = stream(request.build());
        allEvents.addAll(events);
        invocations.add(BedrockInvocation.withState(text, shapedState, events));
        text = null;
        results = new ArrayList<>();

        control = null;
        for (ResponseStream event : events) {
          if (event instanceof ReturnControlPayload payload) {
            control = payload;
            break;
          }
        }
        if (control == null) break;
        List<InvocationInputMember> inputs = control.invocationInputs();
        List<InvocationResultMember> ours = new ArrayList<>();
        for (InvocationInputMember input : inputs) {
          if (ACTION_GROUP.equals(actionGroupOf(input))) ours.add(answer(input, sessionId, call, packs));
        }
        invocationId = control.invocationId();
        if (ours.size() < inputs.size()) {
          // Bedrock wants every result of a round together: hold ours until the caller answers its own.
          if (!ours.isEmpty()) putHeld(sessionId, call.auth(), new Held(invocationId, ours));
          pending = control;
          break;
        }
        results = ours;
      }
      if (!results.isEmpty()) {
        // Out of round trips with our answers unsent: Bedrock is still waiting, so hold
        // them and hand the round back (resume with a null inputText and that invocationId).
        putHeld(sessionId, call.auth(), new Held(invocationId, results));
        pending = control;
      }
    } finally {
      if (!invocations.isEmpty()) {
        // Never throws: posting is best-effort and must not fail the turn.
        runtime.ingestTurn(sessionId, owner -> records(sessionId, invocations, owner, null), call);
      }
    }
    StringBuilder answer = new StringBuilder();
    for (ResponseStream event : allEvents) {
      if (event instanceof PayloadPart chunk && chunk.bytes() != null) answer.append(chunk.bytes().asUtf8String());
    }
    return new BedrockAgentTurn(answer.toString(), sessionId, allEvents, pending);
  }

  private List<ResponseStream> stream(InvokeAgentRequest request) {
    List<ResponseStream> events = Collections.synchronizedList(new ArrayList<>());
    InvokeAgentResponseHandler handler = InvokeAgentResponseHandler.builder().subscriber((Consumer<ResponseStream>) events::add).build();
    try {
      client.invokeAgent(request, handler).join();
    } catch (CompletionException e) {
      if (e.getCause() instanceof RuntimeException cause) throw cause;
      throw e;
    }
    synchronized (events) {
      return List.copyOf(events);
    }
  }

  private static String actionGroupOf(InvocationInputMember input) {
    if (input.functionInvocationInput() != null) return input.functionInvocationInput().actionGroup();
    if (input.apiInvocationInput() != null) return input.apiInvocationInput().actionGroup();
    return null;
  }

  private InvocationResultMember answer(InvocationInputMember input, String sessionId, CallOptions call, PackToolOptions packs) {
    String name;
    String group;
    Map<String, Object> args = new LinkedHashMap<>();
    FunctionInvocationInput function = input.functionInvocationInput();
    if (function != null) {
      name = Objects.requireNonNullElse(function.function(), "");
      group = function.actionGroup();
      for (FunctionParameter p : function.parameters()) args.put(Objects.requireNonNullElse(p.name(), ""), p.value());
    } else {
      ApiInvocationInput api = input.apiInvocationInput();
      name = Objects.requireNonNullElse(api.apiPath(), "");
      group = api.actionGroup();
      for (ApiParameter p : api.parameters()) args.put(Objects.requireNonNullElse(p.name(), ""), p.value());
    }
    FunctionResult.Builder result = FunctionResult.builder().actionGroup(group == null ? ACTION_GROUP : group).function(name);
    String body;
    if (ToolSpecs.RECALL_TOOL_NAME.equals(name) || ToolSpecs.CONTEXT_PACK_TOOL_NAME.equals(name)) {
      if (args.containsKey("context_pack_version")) args.put("context_pack_version", ToolSpecs.coercePackVersion(args.get("context_pack_version")));
      body = Json.write(runtime.callTool(name, args, sessionId, call, packs));
    } else {
      body = PyJson.toText(map("status", "unknown_tool", "name", name));
      result.responseState(ResponseState.FAILURE);
    }
    result.responseBody(Map.of("TEXT", ContentBody.builder().body(body).build()));
    return InvocationResultMember.fromFunctionResult(result.build());
  }

  /** The action group a return-control result answers. */
  private static String resultGroupOf(InvocationResultMember result) {
    if (result.functionResult() != null) return result.functionResult().actionGroup();
    if (result.apiResult() != null) return result.apiResult().actionGroup();
    return null;
  }

  /** Also forget that user's held round-trip answers. */
  @Override
  public void release(PerCallAuth auth) {
    synchronized (held) {
      held.values().removeIf(byAuth -> byAuth.remove(auth) != null && byAuth.isEmpty());
    }
    super.release(auth);
  }

  /** Also forget the conversation's held round-trip answers. */
  @Override
  public void endSession(String sessionId) {
    synchronized (held) {
      held.remove(sessionId);
    }
    super.endSession(sessionId);
  }

  /** Also forget every held round-trip answer. */
  @Override
  public void close() {
    synchronized (held) {
      held.clear();
    }
    super.close();
  }

  private void putHeld(String sessionId, PerCallAuth auth, Held value) {
    synchronized (held) {
      held.computeIfAbsent(sessionId, k -> new IdentityHashMap<>()).put(auth, value);
    }
  }

  // ── Ingestion ──

  /** {@link #snapshot(String, List, String, String)} with no owner and the derived turn id. */
  public List<AceRecord> snapshot(String sessionId, List<BedrockInvocation> invocations) {
    return snapshot(sessionId, invocations, null, null);
  }

  /** Records for {@code InvokeAgent} calls (request + events). Pure. A null {@code turnId} is {@link #turnKey}. */
  public List<AceRecord> snapshot(String sessionId, List<BedrockInvocation> invocations, String ownerId, String turnId) {
    return records(sessionId, invocations, ownerId, turnId);
  }

  /**
   * Post {@code InvokeAgent} calls you ran yourself (non-blocking delivery);
   * returns the records scheduled. Never throws: a failure is logged.
   */
  public List<AceRecord> pushInvocations(String sessionId, List<BedrockInvocation> invocations, CallOptions call, String turnId) {
    return runtime.ingestTurn(sessionId, owner -> records(sessionId, invocations, owner, turnId), call);
  }

  private List<AceRecord> records(String sessionId, List<BedrockInvocation> invocations, String ownerId, String turnId) {
    String turn = turnId != null ? turnId : turnKey(sessionId, invocations);
    return ResponsesItems.toRecords(itemsFromInvocations(invocations, turn, includeCollaboratorTraces), sessionId, agentId(), ownerId, turn, toolNames);
  }

  /** A deterministic turn id: the same calls and events give the same id ({@code bedrock-} + 24 hex). */
  public static String turnKey(String sessionId, List<BedrockInvocation> invocations) {
    MessageDigest digest;
    try {
      digest = MessageDigest.getInstance("SHA-256");
    } catch (NoSuchAlgorithmException e) {
      throw new IllegalStateException("SHA-256 is required by every Java platform", e);
    }
    digest.update(sessionId.getBytes(StandardCharsets.UTF_8));
    for (BedrockInvocation invocation : invocations) {
      String input = invocation.inputText() == null ? "" : invocation.inputText();
      digest.update(PyJson.dumps(input, false).getBytes(StandardCharsets.UTF_8));
      for (Map<String, Object> event : invocation.events()) digest.update(PyJson.dumps(event, true).getBytes(StandardCharsets.UTF_8));
    }
    return "bedrock-" + HexFormat.of().formatHex(digest.digest()).substring(0, 24);
  }

  /**
   * {@code InvokeAgent} calls → Responses items ({@code message},
   * {@code reasoning}, {@code function_call}, {@code function_call_output}), in
   * order. Only {@code inputText} and the return-control results in
   * {@code sessionState} are read from each request. Sub-agent traces
   * ({@code callerChain} longer than one) are skipped unless
   * {@code includeCollaboratorTraces}; the collaborator call and its answer are
   * always kept. Timestamps are trace times, kept strictly increasing.
   */
  public static List<Map<String, Object>> itemsFromInvocations(List<BedrockInvocation> invocations, String turnId, boolean includeCollaboratorTraces) {
    ItemList items = new ItemList();
    StringBuilder answer = new StringBuilder();
    Map<String, String> open = new HashMap<>(); // traceId → call id
    for (int number = 0; number < invocations.size(); number++) {
      BedrockInvocation invocation = invocations.get(number);
      String text = invocation.inputText();
      if (text != null && !text.isEmpty()) items.add(map("type", "message", "role", "user", "content", text, "id", turnId + "-" + number + "-input"), null);
      Map<String, Object> state = invocation.sessionState();
      List<Map<String, Object>> results = new ArrayList<>();
      for (Object r : list(state.get("returnControlInvocationResults"))) results.add(unwrap(obj(r)));
      if (!results.isEmpty()) {
        List<String> ids = callIds(str(state.get("invocationId"), turnId), results);
        for (int i = 0; i < results.size(); i++) items.result(ids.get(i), responseBodyText(results.get(i).get("responseBody")), null);
      }
      for (Map<String, Object> event : invocation.events()) {
        if (event.containsKey("chunk")) {
          answer.append(PyJson.utf8(obj(event.get("chunk")).get("bytes")));
        } else if (event.containsKey("returnControl")) {
          Map<String, Object> control = obj(event.get("returnControl"));
          List<Map<String, Object>> inputs = new ArrayList<>();
          for (Object i : list(control.get("invocationInputs"))) inputs.add(unwrap(obj(i)));
          List<String> ids = callIds(str(control.get("invocationId"), turnId), inputs);
          for (int i = 0; i < inputs.size(); i++) {
            Map<String, Object> input = inputs.get(i);
            items.call(ids.get(i), nameOf(input), withBody(params(input.get("parameters")), input.get("requestBody")), null);
          }
        } else if (event.containsKey("trace")) {
          Map<String, Object> envelope = obj(event.get("trace"));
          if (list(envelope.get("callerChain")).size() > 1 && !includeCollaboratorTraces) continue;
          Instant when = envelope.get("eventTime") instanceof Instant at ? at : null;
          Map<String, Object> orchestration = obj(obj(envelope.get("trace")).get("orchestrationTrace"));
          Map<String, Object> rationale = obj(orchestration.get("rationale"));
          if (truthy(rationale.get("text"))) {
            items.add(map("type", "reasoning", "content", rationale.get("text"), "id", str(rationale.get("traceId"), turnId) + "-rationale"), when);
          }
          Map<String, Object> modelOutput = obj(orchestration.get("modelInvocationOutput"));
          Object reasoning = obj(obj(modelOutput.get("reasoningContent")).get("reasoningText")).get("text");
          if (truthy(reasoning)) {
            items.add(map("type", "reasoning", "content", reasoning, "id", str(modelOutput.get("traceId"), turnId) + "-reasoning"), when);
          }
          if (orchestration.containsKey("invocationInput")) traceCall(obj(orchestration.get("invocationInput")), when, items, open);
          if (orchestration.containsKey("observation")) traceResult(obj(orchestration.get("observation")), when, items, open);
        }
        // files, and exception events (the SDK raises those), carry no conversation content.
      }
    }
    if (!answer.toString().isBlank()) items.add(map("type", "message", "role", "assistant", "content", answer.toString(), "id", turnId + "-answer"), null);
    return items.items;
  }

  private static void traceCall(Map<String, Object> input, Instant when, ItemList items, Map<String, String> open) {
    String traceId = str(input.get("traceId"), "");
    if (NOT_TOOLS.contains(str(input.get("invocationType"), ""))) return;
    String name;
    Object arguments;
    if (input.containsKey("actionGroupInvocationInput")) {
      Map<String, Object> group = obj(input.get("actionGroupInvocationInput"));
      if ("RETURN_CONTROL".equals(group.get("executionType"))) return; // the returnControl event that follows is the call
      name = nameOf(group);
      arguments = withBody(params(group.get("parameters")), group.get("requestBody"));
    } else if (input.containsKey("knowledgeBaseLookupInput")) {
      Map<String, Object> lookup = obj(input.get("knowledgeBaseLookupInput"));
      name = "knowledge_base:" + str(lookup.get("knowledgeBaseId"), "");
      arguments = str(lookup.get("text"), "");
    } else if (input.containsKey("codeInterpreterInvocationInput")) {
      name = "code_interpreter";
      arguments = str(obj(input.get("codeInterpreterInvocationInput")).get("code"), "");
    } else if (input.containsKey("agentCollaboratorInvocationInput")) {
      Map<String, Object> collaborator = obj(input.get("agentCollaboratorInvocationInput"));
      name = "agent:" + str(collaborator.get("agentCollaboratorName"), "");
      arguments = str(obj(collaborator.get("input")).get("text"), "");
    } else {
      return;
    }
    String callId = traceId + "-call";
    open.put(traceId, callId);
    items.call(callId, name, arguments, when);
  }

  private static void traceResult(Map<String, Object> observation, Instant when, ItemList items, Map<String, String> open) {
    String traceId = str(observation.get("traceId"), "");
    if (!open.containsKey(traceId)) return; // FINISH / ASK_USER / reprompt, or a call this mapping skipped
    String callId = open.remove(traceId);
    Object output;
    if (observation.containsKey("actionGroupInvocationOutput")) {
      output = str(obj(observation.get("actionGroupInvocationOutput")).get("text"), "");
    } else if (observation.containsKey("knowledgeBaseLookupOutput")) {
      output = referencesText(obj(observation.get("knowledgeBaseLookupOutput")).get("retrievedReferences"));
    } else if (observation.containsKey("codeInterpreterInvocationOutput")) {
      Map<String, Object> code = obj(observation.get("codeInterpreterInvocationOutput"));
      output =
          truthy(code.get("executionError")) ? code.get("executionError")
              : truthy(code.get("executionOutput")) ? code.get("executionOutput")
              : truthy(code.get("executionTimeout")) ? "[timeout]" : "";
    } else if (observation.containsKey("agentCollaboratorInvocationOutput")) {
      output = str(obj(obj(observation.get("agentCollaboratorInvocationOutput")).get("output")).get("text"), "");
    } else {
      return;
    }
    items.result(callId, output, when);
  }

  /** Items with Python's timestamps: the given time, else the last one, else now; strictly increasing. */
  private static final class ItemList {
    final List<Map<String, Object>> items = new ArrayList<>();
    Instant last;

    void add(Map<String, Object> item, Instant when) {
      Instant stamp = when != null ? when : last != null ? last : Instant.now();
      if (last != null && !stamp.isAfter(last)) stamp = last.plusMillis(1);
      last = stamp;
      item.put("timestamp", stamp);
      items.add(item);
    }

    void call(String callId, String name, Object arguments, Instant when) {
      add(map("type", "function_call", "call_id", callId, "name", name, "arguments", PyJson.toText(arguments)), when);
    }

    void result(String callId, Object output, Instant when) {
      add(map("type", "function_call_output", "call_id", callId, "output", PyJson.toText(output)), when);
    }
  }

  /** Stable ids for one return-control round, {@code {invocationId}-{name}-{n}}, so calls and results pair up across invokes. */
  private static List<String> callIds(String invocationId, List<Map<String, Object>> invocations) {
    Map<String, Integer> seen = new HashMap<>();
    List<String> ids = new ArrayList<>();
    for (Map<String, Object> invocation : invocations) {
      String name = nameOf(invocation);
      int n = seen.merge(name, 1, Integer::sum) - 1;
      ids.add(invocationId + "-" + name + "-" + n);
    }
    return ids;
  }

  private static Map<String, Object> unwrap(Map<String, Object> entry) {
    for (String key : List.of("functionInvocationInput", "apiInvocationInput", "functionResult", "apiResult")) {
      if (entry.containsKey(key)) return obj(entry.get(key));
    }
    return entry;
  }

  private static String nameOf(Map<String, Object> invocation) {
    if (truthy(invocation.get("function"))) return String.valueOf(invocation.get("function"));
    if (truthy(invocation.get("apiPath"))) return String.valueOf(invocation.get("apiPath"));
    return "";
  }

  private static Map<String, Object> params(Object parameters) {
    Map<String, Object> out = new LinkedHashMap<>();
    for (Object p : list(parameters)) {
      Map<String, Object> parameter = obj(p);
      out.put(str(parameter.get("name"), ""), parameter.get("value"));
    }
    return out;
  }

  private static Object withBody(Map<String, Object> arguments, Object requestBody) {
    if (truthy(requestBody)) arguments.put("requestBody", requestBody);
    return arguments;
  }

  private static String responseBodyText(Object body) {
    Map<String, Object> parts = obj(body);
    if (parts.isEmpty()) return "";
    List<String> texts = new ArrayList<>();
    boolean any = false;
    for (Object part : parts.values()) {
      if (part instanceof Map<?, ?> p) {
        any = true;
        String text = str(p.get("body"), "");
        if (!text.isEmpty()) texts.add(text);
      }
    }
    return any ? String.join("\n", texts) : PyJson.toText(parts);
  }

  private static String referencesText(Object references) {
    List<Object> out = new ArrayList<>();
    for (Object r : list(references)) {
      Map<String, Object> ref = obj(r);
      Map<String, Object> location = obj(ref.get("location"));
      Map<String, Object> source = Map.of();
      for (Object v : location.values()) {
        if (v instanceof Map<?, ?>) {
          source = obj(v);
          break;
        }
      }
      Object where = truthy(source.get("uri")) ? source.get("uri") : truthy(source.get("url")) ? source.get("url") : str(location.get("type"), "");
      out.add(map("text", str(obj(ref.get("content")).get("text"), ""), "source", where));
    }
    return PyJson.toText(out);
  }

  // ── Python-dict helpers ──

  @SuppressWarnings("unchecked")
  private static Map<String, Object> obj(Object value) {
    return value instanceof Map<?, ?> m ? (Map<String, Object>) m : Map.of();
  }

  private static List<?> list(Object value) {
    return value instanceof List<?> l ? l : List.of();
  }

  /** Python's {@code d.get(key) or default} for text. */
  private static String str(Object value, String fallback) {
    return truthy(value) ? String.valueOf(value) : fallback;
  }

  private static boolean truthy(Object value) {
    if (value == null || Boolean.FALSE.equals(value)) return false;
    if (value instanceof String s) return !s.isEmpty();
    if (value instanceof Map<?, ?> m) return !m.isEmpty();
    if (value instanceof List<?> l) return !l.isEmpty();
    if (value instanceof Number n) return n.doubleValue() != 0;
    return true;
  }

  private static String join(String a, String b) {
    if (a.isEmpty()) return b;
    if (b.isEmpty()) return a;
    return a + "\n\n" + b;
  }

  private static Map<String, Object> map(Object... kv) {
    Map<String, Object> out = new LinkedHashMap<>();
    for (int i = 0; i < kv.length; i += 2) out.put((String) kv[i], kv[i + 1]);
    return out;
  }

  /** Options for one {@link #invoke} call. */
  public static final class InvokeOptions {
    final String sessionId;
    final CallOptions call;
    final String bedrockAgentId;
    final String bedrockAgentAliasId;
    final SessionState sessionState;
    final List<InvocationResultMember> returnControlResults;
    final String invocationId;
    final ContextFormatter formatter;
    final boolean contextPackTool;
    final List<String> validPackIds;
    final int maxRoundTrips;
    final Consumer<InvokeAgentRequest.Builder> request;

    private InvokeOptions(Builder b) {
      sessionId = Objects.requireNonNull(b.sessionId, "sessionId");
      call = Objects.requireNonNull(b.call, "call");
      bedrockAgentId = b.bedrockAgentId;
      bedrockAgentAliasId = b.bedrockAgentAliasId;
      sessionState = b.sessionState;
      returnControlResults = List.copyOf(b.returnControlResults);
      invocationId = b.invocationId;
      formatter = b.formatter;
      contextPackTool = b.contextPackTool;
      validPackIds = List.copyOf(b.validPackIds);
      maxRoundTrips = b.maxRoundTrips;
      request = b.request;
    }

    /** The conversation and the end user's auth (owner id optional). */
    public static Builder builder(String sessionId, CallOptions call) {
      Builder b = new Builder();
      b.sessionId = sessionId;
      b.call = call;
      return b;
    }

    /** Builder for {@link InvokeOptions}. */
    public static final class Builder {
      private String sessionId;
      private CallOptions call;
      private String bedrockAgentId;
      private String bedrockAgentAliasId;
      private SessionState sessionState;
      private List<InvocationResultMember> returnControlResults = List.of();
      private String invocationId;
      private ContextFormatter formatter;
      private boolean contextPackTool = true;
      private List<String> validPackIds = List.of();
      private int maxRoundTrips = 5;
      private Consumer<InvokeAgentRequest.Builder> request;

      private Builder() {}

      /** Overrides the adapter's agent id. */
      public Builder bedrockAgentId(String value) {
        bedrockAgentId = value;
        return this;
      }

      /** Overrides the adapter's alias id. */
      public Builder bedrockAgentAliasId(String value) {
        bedrockAgentAliasId = value;
        return this;
      }

      /** Your session state; the adapter adds {@value BedrockAgentsAdapter#CONTEXT_ATTRIBUTE} to its prompt session attributes. */
      public Builder sessionState(SessionState value) {
        sessionState = value;
        return this;
      }

      /** Your {@code functionResult} / {@code apiResult} answers to the last turn's {@code returnControl}. */
      public Builder returnControlResults(List<InvocationResultMember> value) {
        returnControlResults = value == null ? List.of() : value;
        return this;
      }

      /** The {@code returnControl}'s {@code invocationId} the results answer. */
      public Builder invocationId(String value) {
        invocationId = value;
        return this;
      }

      /** Renders the seeded context. Default {@link ContextFormatter#standard()}. */
      public Builder formatter(ContextFormatter value) {
        formatter = value;
        return this;
      }

      /** Add the pack catalog (default true). Must match the {@link #actionGroup} the agent was created with. */
      public Builder contextPackTool(boolean value) {
        contextPackTool = value;
        return this;
      }

      /** The pack ids this agent advertises: the catalog until the server's loads. */
      public Builder validPackIds(List<String> value) {
        validPackIds = value == null ? List.of() : value;
        return this;
      }

      /** Memory-tool round trips per turn. Default 5. */
      public Builder maxRoundTrips(int value) {
        maxRoundTrips = value;
        return this;
      }

      /** Extra {@code InvokeAgent} fields ({@code memoryId}, {@code endSession}, ...). */
      public Builder request(Consumer<InvokeAgentRequest.Builder> value) {
        request = value;
        return this;
      }

      public InvokeOptions build() {
        return new InvokeOptions(this);
      }
    }
  }
}
