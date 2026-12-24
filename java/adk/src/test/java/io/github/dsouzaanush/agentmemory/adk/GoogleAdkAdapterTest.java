// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

package io.github.dsouzaanush.agentmemory.adk;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

import com.google.adk.agents.CallbackContext;
import com.google.adk.agents.InvocationContext;
import com.google.adk.agents.LlmAgent;
import com.google.adk.models.BaseLlm;
import com.google.adk.models.BaseLlmConnection;
import com.google.adk.models.LlmRequest;
import com.google.adk.models.LlmResponse;
import com.google.adk.runner.InMemoryRunner;
import com.google.adk.sessions.InMemorySessionService;
import com.google.adk.sessions.Session;
import com.google.adk.tools.BaseTool;
import com.google.adk.tools.ToolContext;
import com.google.genai.types.Content;
import com.google.genai.types.GenerateContentConfig;
import com.google.genai.types.GenerateContentResponseUsageMetadata;
import com.google.genai.types.Part;
import io.github.dsouzaanush.agentmemory.AdapterOptions;
import io.github.dsouzaanush.agentmemory.ContextAuth;
import io.github.dsouzaanush.agentmemory.ContextMode;
import io.github.dsouzaanush.agentmemory.FakeContextService;
import io.github.dsouzaanush.agentmemory.ParityTest;
import io.github.dsouzaanush.agentmemory.ToolSpecs;
import io.github.dsouzaanush.agentmemory.adk.GoogleAdkAdapter.SessionConfig;
import io.reactivex.rxjava3.core.Flowable;
import io.reactivex.rxjava3.core.Maybe;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.atomic.AtomicInteger;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;

class GoogleAdkAdapterTest {
  private static final String BASE = "You are a support agent.";

  private final FakeContextService beacon = new FakeContextService();
  private final GoogleAdkAdapter adapter = new GoogleAdkAdapter(AdapterOptions.builder("support-bot").transport(beacon).build());
  private final ContextAuth alice = beacon.contextAuth("alice");
  private final LlmAgent agent = LlmAgent.builder().name("support").model("fake").build();
  private final InMemorySessionService sessions = new InMemorySessionService();

  @AfterEach
  void close() {
    adapter.close();
  }

  // ── Helpers ──

  private CallbackContext ctx(String sessionId, String invocationId) {
    Session session = Session.builder(sessionId).appName("app").userId("adk-user").build();
    InvocationContext invocation =
        InvocationContext.builder().sessionService(sessions).agent(agent).session(session).invocationId(invocationId).build();
    return new CallbackContext(invocation, null);
  }

  private ToolContext toolCtx(String sessionId) {
    return ToolContext.builder(ctx(sessionId, "inv-1").invocationContext()).build();
  }

  private static LlmRequest.Builder request(String userText) {
    LlmRequest.Builder request =
        LlmRequest.builder().contents(new ArrayList<>(List.of(Content.builder().role("user").parts(Part.fromText(userText)).build())));
    GoogleAdkAdapter.setInstruction(request, BASE);
    return request;
  }

  private static LlmResponse reply(Part... parts) {
    return LlmResponse.builder().content(Content.builder().role("model").parts(parts).build()).build();
  }

  private void before(CallbackContext ctx, LlmRequest.Builder request) {
    adapter.wrapBeforeModel(null).call(ctx, request).blockingGet();
  }

  private void after(CallbackContext ctx, LlmResponse response) {
    adapter.wrapAfterModel(null).call(ctx, response).blockingGet();
  }

  private List<Map<String, Object>> entries() {
    adapter.endSession("ses-1"); // drains delivery
    return beacon.entries();
  }

  private static Object variable(Map<String, Object> entry, String key) {
    return ((Map<?, ?>) entry.get("variable")).get(key);
  }

  // ── End to end, through a Runner ──

  /** Calls the recall tool once, then answers. */
  private static final class FakeLlm extends BaseLlm {
    final List<LlmRequest> requests = new CopyOnWriteArrayList<>();

    FakeLlm() {
      super("fake");
    }

    @Override
    public Flowable<LlmResponse> generateContent(LlmRequest request, boolean stream) {
      requests.add(request);
      Content last = request.contents().get(request.contents().size() - 1);
      boolean toolDone = last.parts().orElse(List.of()).stream().anyMatch(p -> p.functionResponse().isPresent());
      if (toolDone) return Flowable.just(reply(Part.fromText("You prefer email.")));
      return Flowable.just(reply(Part.fromText("Let me check."), Part.fromFunctionCall(ToolSpecs.RECALL_TOOL_NAME, Map.of("topic", "contact"))));
    }

    @Override
    public BaseLlmConnection connect(LlmRequest request) {
      throw new UnsupportedOperationException();
    }
  }

  @Test
  void aRunnerTurnGetsContextAndCatalogAndIsIngestedOnce() {
    beacon.context(Map.of("userContext", List.of(Map.of("sourceType", "memory", "entry", "Prefers email"))));
    beacon.packs(List.of(Map.of("contextPackId", "PlanRules", "description", "Plan rules")));
    FakeLlm llm = new FakeLlm();
    LlmAgent support =
        adapter.callbacks().applyTo(LlmAgent.builder().name("support").model(llm).instruction(BASE).tools(adapter.defaultTools())).build();
    InMemoryRunner runner = new InMemoryRunner(support, "app");
    runner.sessionService().createSession("app", "adk-user", (Map<String, Object>) null, "ses-1").blockingGet();
    adapter.bindAuth("ses-1", alice);

    runner.runAsync("adk-user", "ses-1", Content.fromParts(Part.fromText("How should you contact me?"))).blockingForEach(e -> {});

    String system = llm.requests.get(0).getFirstSystemInstruction().orElse("");
    assertTrue(system.startsWith(GoogleAdkAdapter.CONTEXT_HEADER + "\nPrefers email\n\n" + BASE), system);
    assertTrue(system.contains(ToolSpecs.CONTEXT_PACK_LIST_MARKER + "\n"), system);
    assertTrue(system.contains("PlanRules"), system);
    // Re-entry after the tool result: catalog again, context not re-read, nothing duplicated.
    String second = llm.requests.get(1).getFirstSystemInstruction().orElse("");
    assertEquals(1, second.split("\\[Available context packs]\n", -1).length - 1, second);
    assertEquals(java.util.Set.of(ToolSpecs.RECALL_TOOL_NAME, ToolSpecs.CONTEXT_PACK_TOOL_NAME), llm.requests.get(0).tools().keySet());

    List<Map<String, Object>> entries = entries();
    assertEquals(
        List.of("user_message", "agent_reasoning", "tool_call", "tool_result", "agent_response"), entries.stream().map(e -> e.get("type")).toList());
    assertEquals("alice", entries.get(0).get("participantId"));
    assertEquals("How should you contact me?", entries.get(0).get("content"));
    assertTrue(String.valueOf(variable(entries.get(3), "OutputValueText")).contains("Prefers email"));
    assertEquals("You prefer email.", entries.get(4).get("content"));
    assertEquals(1, entries.stream().map(e -> e.get("interactionId")).distinct().count());
  }

  @Test
  void thePluginDoesTheSameForEveryAgentOfARunner() {
    FakeLlm llm = new FakeLlm();
    LlmAgent support = LlmAgent.builder().name("support").model(llm).instruction(BASE).tools(adapter.defaultTools()).build();
    InMemoryRunner runner = new InMemoryRunner(support, "app", List.of(adapter.plugin()));
    runner.sessionService().createSession("app", "adk-user", (Map<String, Object>) null, "ses-1").blockingGet();
    adapter.bindAuth("ses-1", alice);

    runner.runAsync("adk-user", "ses-1", Content.fromParts(Part.fromText("Hi"))).blockingForEach(e -> {});

    assertTrue(llm.requests.get(0).getFirstSystemInstruction().orElse("").contains(ToolSpecs.CONTEXT_PACK_LIST_MARKER + "\n"));
    assertEquals(
        List.of("user_message", "agent_reasoning", "tool_call", "tool_result", "agent_response"), entries().stream().map(e -> e.get("type")).toList());
  }

  // ── Callbacks ──

  @Test
  void anUnboundSessionRecordsAndReadsNothing() {
    CallbackContext ctx = ctx("ses-1", "inv-1");
    LlmRequest.Builder request = request("hi");
    before(ctx, request);
    after(ctx, reply(Part.fromText("hello")));
    assertEquals(List.of(), entries());
    assertNull(adapter.ownerId("ses-1"));
    assertNull(adapter.getContext("ses-1"));
    // The catalog block is still there (empty), for the model's benefit.
    assertEquals(BASE + "\n\n" + ToolSpecs.CONTEXT_PACK_LIST_MARKER + "\n{}", GoogleAdkAdapter.instructionText(request));
  }

  @Test
  void thoughtsAndToolCallTextAreReasoningAndPartialChunksAreSkipped() {
    adapter.bindAuth("ses-1", alice);
    CallbackContext ctx = ctx("ses-1", "inv-1");
    before(ctx, request("hi"));
    LlmResponse first =
        LlmResponse.builder()
            .content(Content.builder().role("model").parts(Part.builder().text("thinking").thought(true).build(), Part.fromText("Looking"), Part.fromFunctionCall("lookup", Map.of())).build())
            .usageMetadata(GenerateContentResponseUsageMetadata.builder().promptTokenCount(10).candidatesTokenCount(3).build())
            .build();
    after(ctx, first);
    after(ctx, reply(Part.fromText("partial")).toBuilder().partial(true).build());
    after(ctx, reply(Part.builder().text("done thinking").thought(true).build()));
    List<Map<String, Object>> entries = entries();
    assertEquals(List.of("user_message", "agent_reasoning", "agent_reasoning", "agent_reasoning"), entries.stream().map(e -> e.get("type")).toList());
    assertEquals("thinking", variable(entries.get(1), "OutputValueText"));
    assertEquals("Looking", variable(entries.get(2), "OutputValueText"));
  }

  @Test
  void reEntryKeepsTheTurnAndANewInvocationDeliversAnAbortedOne() {
    adapter.bindAuth("ses-1", alice);
    before(ctx("ses-1", "inv-1"), request("first"));
    // Re-entry with the same invocation: no second user message.
    before(ctx("ses-1", "inv-1"), request("first"));
    BaseTool tool = adapter.makeContextRetrievalTool();
    adapter.wrapBeforeTool(null).call(null, tool, Map.of("topic", "x"), toolCtx("ses-1")).blockingGet();
    // Aborted: no final response. The next invocation delivers it under its own interaction id.
    before(ctx("ses-1", "inv-2"), request("second"));
    after(ctx("ses-1", "inv-2"), reply(Part.fromText("ok")));
    List<Map<String, Object>> entries = entries();
    assertEquals(List.of("user_message", "tool_call", "user_message", "agent_response"), entries.stream().map(e -> e.get("type")).toList());
    assertEquals(entries.get(0).get("interactionId"), entries.get(1).get("interactionId"));
    assertFalse(entries.get(1).get("interactionId").equals(entries.get(2).get("interactionId")));
  }

  @Test
  void aToolResultTurnDoesNotResendTheEarlierPrompt() {
    LlmRequest.Builder request =
        LlmRequest.builder()
            .contents(
                List.of(
                    Content.builder().role("user").parts(Part.fromText("old prompt")).build(),
                    Content.builder().role("user").parts(Part.fromFunctionResponse("t", Map.of("ok", true))).build()));
    assertEquals("", GoogleAdkAdapter.userText(request.build()));
  }

  @Test
  void toolResultsAreCutAndTimed() {
    adapter.bindAuth("ses-1", alice);
    before(ctx("ses-1", "inv-1"), request("hi"));
    BaseTool tool = adapter.makeContextRetrievalTool();
    adapter.wrapAfterTool(null).call(null, tool, Map.of(), toolCtx("ses-1"), Map.of("big", "x".repeat(5000))).blockingGet();
    after(ctx("ses-1", "inv-1"), reply(Part.fromText("ok")));
    Map<String, Object> result = entries().get(1);
    assertEquals(GoogleAdkAdapter.TOOL_OUTPUT_CAP, String.valueOf(variable(result, "OutputValueText")).length());
  }

  @Test
  void manualModeDoesNotInjectContext() {
    beacon.context(Map.of("userContext", List.of(Map.of("entry", "Prefers email"))));
    adapter.setContextMode(ContextMode.MANUAL);
    adapter.bindAuth("ses-1", alice);
    LlmRequest.Builder request = request("hi");
    before(ctx("ses-1", "inv-1"), request);
    assertFalse(GoogleAdkAdapter.instructionText(request).contains("Prefers email"));
  }

  @Test
  void aPerConversationModeOverridesTheAdapters() {
    beacon.context(Map.of("userContext", List.of(Map.of("entry", "Prefers email"))));
    adapter.setContextMode(ContextMode.MANUAL);
    adapter.bindAuth("ses-1", alice);
    adapter.apply("ses-1", SessionConfig.contextMode(ContextMode.AUTO));
    LlmRequest.Builder request = request("hi");
    before(ctx("ses-1", "inv-1"), request);
    assertTrue(GoogleAdkAdapter.instructionText(request).startsWith(GoogleAdkAdapter.CONTEXT_HEADER + "\nPrefers email"));
  }

  @Test
  void theHookRunsOncePerConversationAndItsOverrideIsTheBase() {
    beacon.context(Map.of("userContext", List.of(Map.of("entry", "Prefers email"))));
    AtomicInteger calls = new AtomicInteger();
    List<GoogleAdkAdapter.ConversationStart> seen = new CopyOnWriteArrayList<>();
    adapter.hooks((sid, start) -> {
      calls.incrementAndGet();
      seen.add(start);
      return new SessionConfig("mallory", null, "You are a pirate.", null);
    });
    adapter.bindAuth("ses-1", alice);
    LlmRequest.Builder request = request("hi");
    before(ctx("ses-1", "inv-1"), request);
    String system = GoogleAdkAdapter.instructionText(request);
    assertTrue(system.startsWith(GoogleAdkAdapter.CONTEXT_HEADER + "\nPrefers email\n\nYou are a pirate.\n\n"), system);
    assertFalse(system.contains(BASE));
    // Re-entry: the override is already there, the memory block stays.
    before(ctx("ses-1", "inv-1"), request);
    assertEquals(system, GoogleAdkAdapter.instructionText(request));
    before(ctx("ses-1", "inv-2"), request("again"));
    assertEquals(1, calls.get());
    assertEquals(new GoogleAdkAdapter.ConversationStart("ses-1", "adk-user", "alice"), seen.get(0));
    assertEquals("alice", adapter.ownerId("ses-1"));
  }

  @Test
  void aHookThatThrowsIsIgnored() {
    adapter.hooks((sid, start) -> {
      throw new IllegalStateException("boom");
    });
    adapter.bindAuth("ses-1", alice);
    before(ctx("ses-1", "inv-1"), request("hi"));
    after(ctx("ses-1", "inv-1"), reply(Part.fromText("ok")));
    assertEquals(2, entries().size());
  }

  @Test
  void anExistingCallbackIsComposed() {
    List<String> order = new CopyOnWriteArrayList<>();
    adapter.bindAuth("ses-1", alice);
    LlmResponse canned = reply(Part.fromText("cached"));
    var callback = adapter.wrapBeforeModel((ctx, req) -> {
      order.add("theirs");
      return Maybe.just(canned);
    });
    assertEquals(canned, callback.call(ctx("ses-1", "inv-1"), request("hi")).blockingGet());
    assertEquals(List.of("theirs"), order);
  }

  @Test
  void bindingAnotherOwnerToASessionThrows() {
    adapter.bindAuth("ses-1", alice);
    assertThrows(RuntimeException.class, () -> adapter.bindAuth("ses-1", beacon.contextAuth("bob")));
    assertThrows(IllegalArgumentException.class, () -> adapter.bindAuth("", alice));
    // A new auth for the same owner (a re-sign-in) is fine.
    adapter.bindAuth("ses-1", beacon.contextAuth("alice"));
    assertEquals("alice", adapter.ownerId("ses-1"));
  }

  @Test
  void aReleasedAuthUnbindsItsSessions() {
    adapter.bindAuth("ses-1", alice);
    before(ctx("ses-1", "inv-1"), request("hi"));
    adapter.release(alice);
    assertNull(adapter.ownerId("ses-1"));
    assertEquals(List.of("user_message"), beacon.entries().stream().map(e -> e.get("type")).toList());
  }

  @Test
  void addParticipantWaitsForTheConversation() {
    adapter.addParticipant("ses-1", "billing-agent"); // unbound: logged no-op
    adapter.bindAuth("ses-1", alice);
    adapter.addParticipant("ses-1", "billing-agent"); // not opened yet: no-op
    assertEquals(List.of(), beacon.calls("POST", "/api/v1/agentic/conversations"));
    before(ctx("ses-1", "inv-1"), request("hi"));
    adapter.addParticipant("ses-1", "dana@company.com", "human", "participant", null);
    assertTrue(beacon.beaconCalls().stream().anyMatch(c -> c.rawBody() != null && c.rawBody().contains("dana@company.com")));
  }

  // ── Tools ──

  private Map<String, Object> run(BaseTool tool, Map<String, Object> args, String sessionId) {
    return tool.runAsync(args, toolCtx(sessionId)).blockingGet();
  }

  @Test
  void recallReadsTheBoundOwnerAndAnUnboundSessionGetsNothing() {
    beacon.context(Map.of("userContext", List.of(Map.of("entry", "Prefers email"))));
    BaseTool recall = adapter.makeContextRetrievalTool();
    assertEquals(Map.of("userContext", List.of()), run(recall, Map.of(), "ses-1"));
    adapter.bindAuth("ses-1", alice);
    assertTrue(String.valueOf(run(recall, Map.of("topic", "contact"), "ses-1")).contains("Prefers email"));
    assertEquals(List.of("topic"), new ArrayList<>(recall.declaration().orElseThrow().parameters().orElseThrow().properties().orElseThrow().keySet()));
  }

  @Test
  void thePackToolKeepsItsFallbackIdsUntilTheCatalogLoadsAndNeverThrows() {
    BaseTool pack = adapter.makeGetContextPackTool(List.of("PlanRules"), Map.of("region", "EU"), null);
    assertEquals("not_ready", run(pack, Map.of("context_pack_id", "PlanRules"), "ses-1").get("status"));
    adapter.bindAuth("ses-1", alice);
    before(ctx("ses-1", "inv-1"), request("hi")); // opens the conversation; empty catalog
    assertEquals("invalid_pack", run(pack, Map.of("context_pack_id", "Other"), "ses-1").get("status"));
    Map<String, Object> ok = run(pack, Map.of("context_pack_id", "PlanRules", "query", "deductible"), "ses-1");
    assertEquals("ok", ok.get("status"), String.valueOf(ok));
    Map<String, Object> sent = beacon.calls("POST", "/api/v1/agentic/context").stream().reduce((a, b) -> b).orElseThrow().json();
    assertTrue(String.valueOf(sent).contains("EU") && String.valueOf(sent).contains("deductible"), String.valueOf(sent));
    Map<String, Object> args = new HashMap<>(Map.of("context_pack_id", "PlanRules"));
    args.put("context_pack_version", 2.5);
    assertEquals("invalid_version", run(pack, args, "ses-1").get("status"));
    args.put("context_pack_version", 2.0);
    assertEquals("ok", run(pack, args, "ses-1").get("status"));
  }

  @Test
  void theInstructionIsAddedOnlyWhenTheCatalogListsAPack() {
    beacon.packs(List.of(Map.of("contextPackId", "PlanRules", "description", "Plan rules")));
    adapter.bindAuth("ses-1", alice);
    LlmRequest.Builder request = request("hi");
    before(ctx("ses-1", "inv-1"), request);
    String system = GoogleAdkAdapter.instructionText(request);
    int instruction = system.indexOf(adapter.getContextPackInstruction("ses-1"));
    assertTrue(instruction > BASE.length() && instruction < system.indexOf(ToolSpecs.CONTEXT_PACK_LIST_MARKER + "\n"), system);
    assertEquals(ToolSpecs.CONTEXT_PACK_INSTRUCTION, adapter.getContextPackInstruction("unbound"));
  }

  @Test
  void anInstructionWithTheMarkerIsNotDuplicated() {
    LlmRequest.Builder request = LlmRequest.builder().contents(List.of()).config(GenerateContentConfig.builder().build());
    GoogleAdkAdapter.setInstruction(request, BASE + "\n\n" + ToolSpecs.CONTEXT_PACK_LIST_MARKER + "\n{}");
    before(ctx("ses-1", "inv-1"), request);
    assertEquals(BASE + "\n\n" + ToolSpecs.CONTEXT_PACK_LIST_MARKER + "\n{}", GoogleAdkAdapter.instructionText(request));
  }

  @Test
  void parity() {
    assertEquals(List.of(), ParityTest.check("agentic_context_adk"));
  }
}
