// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

package io.github.dsouzaanush.agentmemory.bedrock;

import static org.junit.jupiter.api.Assertions.assertArrayEquals;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

import io.github.dsouzaanush.agentmemory.AceRecord;
import io.github.dsouzaanush.agentmemory.AdapterOptions;
import io.github.dsouzaanush.agentmemory.CallOptions;
import io.github.dsouzaanush.agentmemory.ContextAuth;
import io.github.dsouzaanush.agentmemory.FakeContextService;
import io.github.dsouzaanush.agentmemory.Fixtures;
import io.github.dsouzaanush.agentmemory.ParityTest;
import io.github.dsouzaanush.agentmemory.PyJson;
import io.github.dsouzaanush.agentmemory.ToolSpecs;
import io.github.dsouzaanush.agentmemory.bedrock.BedrockAgentsAdapter.InvokeOptions;
import java.nio.charset.StandardCharsets;
import java.time.Instant;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.stream.Stream;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.MethodSource;
import software.amazon.awssdk.core.SdkBytes;
import software.amazon.awssdk.services.bedrockagentruntime.model.ContentBody;
import software.amazon.awssdk.services.bedrockagentruntime.model.FunctionInvocationInput;
import software.amazon.awssdk.services.bedrockagentruntime.model.FunctionParameter;
import software.amazon.awssdk.services.bedrockagentruntime.model.FunctionResult;
import software.amazon.awssdk.services.bedrockagentruntime.model.InvocationInputMember;
import software.amazon.awssdk.services.bedrockagentruntime.model.InvocationResultMember;
import software.amazon.awssdk.services.bedrockagentruntime.model.ResponseStream;
import software.amazon.awssdk.services.bedrockagentruntime.model.SessionState;

class BedrockAgentsAdapterTest {
  private final FakeContextService beacon =
      new FakeContextService().context(Map.of("userContext", List.of(Map.of("sourceType", "memory", "entry", "Prefers email"))));
  private final AdapterOptions options = AdapterOptions.builder("support-bot").transport(beacon).build();
  private BedrockAgentsAdapter adapter;

  @AfterEach
  void close() {
    if (adapter != null) adapter.close();
  }

  @Test
  void parity() {
    assertEquals(List.of(), ParityTest.check("agentic_context_bedrock_agents"));
  }

  // ── Golden fixture (generated from the Python adapter) ──

  static Stream<Map<String, Object>> fixtureCases() {
    return Fixtures.cases(Fixtures.fixture("frameworks/bedrock_agents_turns.json"), "cases").stream();
  }

  @ParameterizedTest
  @MethodSource("fixtureCases")
  @SuppressWarnings("unchecked")
  void matchesThePythonMapping(Map<String, Object> c) {
    List<BedrockInvocation> invocations = new ArrayList<>();
    for (Object raw : (List<Object>) decode(c.get("invocations"))) {
      Map<String, Object> inv = (Map<String, Object>) raw;
      invocations.add(new BedrockInvocation((String) inv.get("inputText"), (Map<String, Object>) inv.get("sessionState"), (List<Map<String, Object>>) inv.get("events")));
    }
    String sessionId = (String) c.get("session_id");
    assertEquals(c.get("turn_key"), BedrockAgentsAdapter.turnKey(sessionId, invocations));

    adapter = new BedrockAgentsAdapter(options, null, "", "", (Boolean) c.get("include_collaborator_traces"));
    List<AceRecord> records = adapter.snapshot(sessionId, invocations, "alice", null);
    assertEquals(c.get("records"), records.stream().map(BedrockAgentsAdapterTest::comparable).toList());
    for (int i = 1; i < records.size(); i++) assertTrue(records.get(i).timestamp().isAfter(records.get(i - 1).timestamp()));
  }

  /** {"$bytes"} / {"$datetime"} back to what the SDK shape holds: byte[] and Instant. */
  private static Object decode(Object value) {
    if (value instanceof List<?> list) return new ArrayList<>(list.stream().map(BedrockAgentsAdapterTest::decode).toList());
    if (value instanceof Map<?, ?> map) {
      if (map.size() == 1 && map.containsKey("$bytes")) return ((String) map.get("$bytes")).getBytes(StandardCharsets.UTF_8);
      if (map.size() == 1 && map.containsKey("$datetime")) return Instant.parse((String) map.get("$datetime"));
      Map<String, Object> out = new LinkedHashMap<>();
      map.forEach((k, v) -> out.put((String) k, decode(v)));
      return out;
    }
    return value;
  }

  /** As build_fixtures.py dumps a record: model_dump(exclude_none), without metadata, attachments, content_type or timestamp. */
  private static Map<String, Object> comparable(AceRecord r) {
    Map<String, Object> out = new LinkedHashMap<>();
    out.put("event_id", r.eventId());
    out.put("session_id", r.sessionId());
    out.put("agent_id", r.agentId());
    out.put("event_type", r.eventType());
    if (r.participantId() != null) out.put("participant_id", r.participantId());
    if (r.content() != null) out.put("content", r.content());
    out.put("category", r.category());
    if (r.interactionId() != null) out.put("interaction_id", r.interactionId());
    if (r.variable() != null) out.put("variable", r.variable());
    return out;
  }

  @Test
  void sdkEventsTakeTheBoto3Shape() {
    BedrockInvocation invocation = BedrockInvocation.of("hi", SessionState.builder().build(), List.of(chunk("hello")));
    assertEquals(Map.of(), invocation.sessionState());
    Map<?, ?> chunk = (Map<?, ?>) invocation.events().get(0).get("chunk");
    assertArrayEquals("hello".getBytes(StandardCharsets.UTF_8), (byte[]) chunk.get("bytes"));
    Map<String, Object> control = BedrockInvocation.of(null, null, List.of(control("inv-1", memoryCall("orders")))).events().get(0);
    Map<?, ?> input = (Map<?, ?>) ((List<?>) ((Map<?, ?>) control.get("returnControl")).get("invocationInputs")).get(0);
    Map<?, ?> function = (Map<?, ?>) input.get("functionInvocationInput");
    assertEquals(BedrockAgentsAdapter.ACTION_GROUP, function.get("actionGroup"));
    assertEquals(List.of(Map.of("name", "topic", "type", "string", "value", "orders")), function.get("parameters"));
  }

  // ── invoke ──

  @Test
  void seedsContextAnswersMemoryCallsInProcessAndIngestsOneTurn() {
    FakeBedrock bedrock = new FakeBedrock(List.of(List.of(control("inv-1", memoryCall("orders"))), List.of(chunk("It is "), chunk("late."))));
    adapter = new BedrockAgentsAdapter(options, bedrock, "AG", "AL");
    ContextAuth alice = beacon.contextAuth("alice");

    BedrockAgentTurn turn = adapter.invoke("Where is 1042?", "s1", CallOptions.of(alice));
    adapter.endSession("s1");

    assertEquals("It is late.", turn.text());
    assertNull(turn.returnControl());
    var first = bedrock.requests.get(0);
    assertEquals(List.of("AG", "AL", "s1", true, "Where is 1042?"), List.of(first.agentId(), first.agentAliasId(), first.sessionId(), first.enableTrace(), first.inputText()));
    String attribute = first.sessionState().promptSessionAttributes().get(BedrockAgentsAdapter.CONTEXT_ATTRIBUTE);
    assertTrue(attribute.contains("Prefers email"), attribute);
    assertTrue(attribute.contains(ToolSpecs.CONTEXT_PACK_LIST_MARKER), attribute);

    var second = bedrock.requests.get(1);
    assertNull(second.inputText());
    assertEquals("inv-1", second.sessionState().invocationId());
    FunctionResult result = second.sessionState().returnControlInvocationResults().get(0).functionResult();
    assertEquals(BedrockAgentsAdapter.ACTION_GROUP, result.actionGroup());
    assertEquals(ToolSpecs.RECALL_TOOL_NAME, result.function());
    assertTrue(result.responseBody().get("TEXT").body().contains("Prefers email"));
    assertNull(result.responseState());

    List<Map<String, Object>> entries = beacon.entries();
    assertEquals(List.of("user_message", "tool_call", "tool_result", "agent_response"), entries.stream().map(e -> e.get("type")).toList());
    assertEquals("alice", entries.get(0).get("participantId"));
    assertEquals(ToolSpecs.RECALL_TOOL_NAME, ((Map<?, ?>) entries.get(2).get("variable")).get("Name"));
    assertEquals(1, entries.stream().map(e -> e.get("interactionId")).distinct().count());
  }

  @Test
  void holdsMemoryResultsWhileTheCallerAnswersItsOwnActionGroups() {
    InvocationInputMember own = function("orders", "refund");
    FakeBedrock bedrock = new FakeBedrock(List.of(List.of(control("inv-2", memoryCall("refunds"), own)), List.of(chunk("Refunded."))));
    adapter = new BedrockAgentsAdapter(options, bedrock, "AG", "AL");
    ContextAuth bob = beacon.contextAuth("bob");

    BedrockAgentTurn first = adapter.invoke("Refund 1042", "s1", CallOptions.of(bob));
    assertEquals("inv-2", first.returnControl().invocationId());
    assertEquals(1, bedrock.requests.size());

    InvocationResultMember mine = result("orders", "refund", "done");
    BedrockAgentTurn second =
        adapter.invoke(null, InvokeOptions.builder("s1", CallOptions.of(bob)).returnControlResults(List.of(mine)).build());
    adapter.endSession("s1");

    assertEquals("Refunded.", second.text());
    SessionState state = bedrock.requests.get(1).sessionState();
    assertEquals("inv-2", state.invocationId());
    assertEquals(List.of(ToolSpecs.RECALL_TOOL_NAME, "refund"), state.returnControlInvocationResults().stream().map(r -> r.functionResult().function()).toList());
    // Each result carries its call's name, though the calls were posted with the first turn.
    List<Map<String, Object>> results = beacon.entries().stream().filter(e -> "tool_result".equals(e.get("type"))).toList();
    assertEquals(List.of(ToolSpecs.RECALL_TOOL_NAME, "refund"), results.stream().map(e -> ((Map<?, ?>) e.get("variable")).get("Name")).toList());
  }

  @Test
  void runningOutOfRoundTripsHandsTheRoundBack() {
    FakeBedrock bedrock = new FakeBedrock(List.of(List.of(control("inv-9", memoryCall("tier"))), List.of(chunk("You're Gold tier."))));
    adapter = new BedrockAgentsAdapter(options, bedrock, "AG", "AL");
    ContextAuth dana = beacon.contextAuth("dana");

    BedrockAgentTurn turn = adapter.invoke("What tier am I?", InvokeOptions.builder("s9", CallOptions.of(dana)).maxRoundTrips(1).build());
    assertEquals(1, bedrock.requests.size());
    assertEquals("inv-9", turn.returnControl().invocationId());
    BedrockAgentTurn last = adapter.invoke(null, InvokeOptions.builder("s9", CallOptions.of(dana)).invocationId("inv-9").build());
    adapter.endSession("s9");

    assertEquals("You're Gold tier.", last.text());
    SessionState resumed = bedrock.requests.get(1).sessionState();
    assertEquals("inv-9", resumed.invocationId());
    List<InvocationResultMember> results = resumed.returnControlInvocationResults();
    assertEquals(1, results.size());
    assertTrue(results.get(0).functionResult().responseBody().get("TEXT").body().contains("Prefers email"));
  }

  @Test
  void resumingIgnoresCallerAnswersToOurCalls() {
    FakeBedrock bedrock = new FakeBedrock(List.of(List.of(control("inv-10", memoryCall("tier"))), List.of(chunk("Gold."))));
    adapter = new BedrockAgentsAdapter(options, bedrock, "AG", "AL");
    ContextAuth erin = beacon.contextAuth("erin");

    BedrockAgentTurn turn = adapter.invoke("Tier?", InvokeOptions.builder("s10", CallOptions.of(erin)).maxRoundTrips(1).build());
    InvocationResultMember theirs = result(BedrockAgentsAdapter.ACTION_GROUP, ToolSpecs.RECALL_TOOL_NAME, "?");
    adapter.invoke(
        null,
        InvokeOptions.builder("s10", CallOptions.of(erin)).returnControlResults(List.of(theirs)).invocationId(turn.returnControl().invocationId()).build());
    adapter.endSession("s10");

    List<InvocationResultMember> results = bedrock.requests.get(1).sessionState().returnControlInvocationResults();
    assertEquals(1, results.size());
    assertTrue(results.get(0).functionResult().responseBody().get("TEXT").body().contains("Prefers email"));
  }

  @Test
  void resumingWithNothingToSendIsAClearError() {
    adapter = new BedrockAgentsAdapter(options, new FakeBedrock(List.of()), "AG", "AL");
    IllegalArgumentException e =
        assertThrows(
            IllegalArgumentException.class,
            () -> adapter.invoke(null, InvokeOptions.builder("s11", CallOptions.of(beacon.contextAuth("f"))).invocationId("nope").build()));
    assertTrue(e.getMessage().contains("needs returnControlResults"));
  }

  @Test
  void endingTheSessionDropsAHeldRound() {
    FakeBedrock bedrock = new FakeBedrock(List.of(List.of(control("inv-12", memoryCall("tier")))));
    adapter = new BedrockAgentsAdapter(options, bedrock, "AG", "AL");
    ContextAuth gil = beacon.contextAuth("gil");

    adapter.invoke("Tier?", InvokeOptions.builder("s12", CallOptions.of(gil)).maxRoundTrips(1).build());
    adapter.endSession("s12");
    IllegalArgumentException e =
        assertThrows(
            IllegalArgumentException.class,
            () -> adapter.invoke(null, InvokeOptions.builder("s12", CallOptions.of(gil)).invocationId("inv-12").build()));
    assertTrue(e.getMessage().contains("needs returnControlResults"));
  }

  @Test
  void heldResultsArePerAuthObject() {
    FakeBedrock bedrock = new FakeBedrock(List.of(List.of(control("inv-8", memoryCall("r"), function("orders", "refund"))), List.of(chunk("x"))));
    adapter = new BedrockAgentsAdapter(options, bedrock, "AG", "AL");
    adapter.invoke("Refund", "s1", CallOptions.of(beacon.contextAuth("bob")));
    adapter.invoke(
        null, InvokeOptions.builder("s1", CallOptions.of(beacon.contextAuth("bob"))).returnControlResults(List.of(result("orders", "refund", "done"))).build());
    assertEquals(
        List.of("refund"), bedrock.requests.get(1).sessionState().returnControlInvocationResults().stream().map(r -> r.functionResult().function()).toList());
  }

  @Test
  void answersGetContextPackWithTheStringVersionBedrockSends() {
    InvocationInputMember packCall =
        InvocationInputMember.builder()
            .functionInvocationInput(
                FunctionInvocationInput.builder()
                    .actionGroup(BedrockAgentsAdapter.ACTION_GROUP)
                    .function(ToolSpecs.CONTEXT_PACK_TOOL_NAME)
                    .parameters(param("context_pack_id", "Orders"), param("context_pack_version", "7"))
                    .build())
            .build();
    FakeBedrock bedrock = new FakeBedrock(List.of(List.of(control("inv-5", packCall)), List.of(chunk("ok"))));
    List<FakeContextService.Call> reads = new ArrayList<>();
    beacon.pack(call -> {
      reads.add(call);
      return FakeContextService.Reply.json(200, Map.of("userContext", List.of(Map.of("sourceType", "orders", "entry", "order 1042: late"))));
    });
    adapter = new BedrockAgentsAdapter(options, bedrock, "AG", "AL");

    adapter.invoke("orders?", InvokeOptions.builder("s1", CallOptions.of(beacon.contextAuth("alice"))).validPackIds(List.of("Orders")).build());

    assertTrue(bedrock.requests.get(0).sessionState().promptSessionAttributes().get(BedrockAgentsAdapter.CONTEXT_ATTRIBUTE).contains("\"Orders\""));
    String body = bedrock.requests.get(1).sessionState().returnControlInvocationResults().get(0).functionResult().responseBody().get("TEXT").body();
    assertTrue(body.contains("\"status\":\"ok\""), body);
    assertEquals(7, reads.get(0).json().get("context_pack_version"));
  }

  @Test
  void anUnknownToolInTheMemoryGroupAnswersFailure() {
    FakeBedrock bedrock = new FakeBedrock(List.of(List.of(control("inv-6", function(BedrockAgentsAdapter.ACTION_GROUP, "nope"))), List.of(chunk("ok"))));
    adapter = new BedrockAgentsAdapter(options, bedrock, "AG", "AL");
    adapter.invoke("hi", InvokeOptions.builder("s1", CallOptions.of(beacon.contextAuth("alice"))).contextPackTool(false).build());
    assertFalse(bedrock.requests.get(0).sessionState().promptSessionAttributes().get(BedrockAgentsAdapter.CONTEXT_ATTRIBUTE).contains(ToolSpecs.CONTEXT_PACK_LIST_MARKER));
    FunctionResult result = bedrock.requests.get(1).sessionState().returnControlInvocationResults().get(0).functionResult();
    assertEquals("FAILURE", result.responseStateAsString());
    assertEquals("{\"status\":\"unknown_tool\",\"name\":\"nope\"}", result.responseBody().get("TEXT").body());
  }

  @Test
  void actionGroupMatchesPython() {
    Map<String, Object> group = BedrockAgentsAdapter.actionGroup();
    assertEquals("agent_context", group.get("actionGroupName"));
    assertEquals(Map.of("customControl", "RETURN_CONTROL"), group.get("actionGroupExecutor"));
    List<?> functions = (List<?>) ((Map<?, ?>) group.get("functionSchema")).get("functions");
    assertEquals(List.of(ToolSpecs.RECALL_TOOL_NAME, ToolSpecs.CONTEXT_PACK_TOOL_NAME), functions.stream().map(f -> ((Map<?, ?>) f).get("name")).toList());
    Map<?, ?> pack = (Map<?, ?>) functions.get(1);
    Map<?, ?> params = (Map<?, ?>) pack.get("parameters");
    assertEquals(List.of("context_pack_id", "params", "context_pack_version"), List.copyOf(params.keySet()));
    assertEquals("integer", ((Map<?, ?>) params.get("context_pack_version")).get("type"));
    String description = (String) pack.get("description");
    assertTrue(description.length() <= 1200, "length " + description.length());
    assertTrue(description.endsWith("Versioning rules are in the context-pack instruction."));
    assertEquals(1, ((List<?>) ((Map<?, ?>) BedrockAgentsAdapter.actionGroup("x", false).get("functionSchema")).get("functions")).size());
  }

  @Test
  void snapshotIsPurePushInvocationsPostsCallsYouRanYourself() {
    adapter = new BedrockAgentsAdapter(options, null, "", "");
    BedrockInvocation invocation = BedrockInvocation.of("hi", null, List.of(chunk("hello")));
    List<AceRecord> records = adapter.snapshot("s9", List.of(invocation), "alice", "turn-x");
    assertEquals(List.of("user_message", "agent_response"), records.stream().map(AceRecord::eventType).toList());
    assertEquals(List.of("turn-x-0-input", "turn-x-answer"), records.stream().map(AceRecord::eventId).toList());
    assertTrue(beacon.calls().isEmpty());

    adapter.pushInvocations("s9", List.of(invocation), CallOptions.of(beacon.contextAuth("alice")), null);
    adapter.endSession("s9");
    assertEquals(List.of("user_message", "agent_response"), beacon.entries().stream().map(e -> e.get("type")).toList());
  }

  @Test
  void pythonTextForms() {
    assertEquals("b\"it's\\n\\\\\\xc3\\xa9\"", PyJson.bytesRepr("it's\n\\é".getBytes(StandardCharsets.UTF_8)));
    assertEquals("b'a\\'b\"c'", PyJson.bytesRepr("a'b\"c".getBytes(StandardCharsets.UTF_8)));
    assertEquals("2026-11-04 12:00:00+00:00", PyJson.str(Instant.parse("2026-11-04T12:00:00Z")));
    assertEquals("2026-11-04 12:00:00.500000+00:00", PyJson.str(Instant.parse("2026-11-04T12:00:00.5Z")));
    Map<String, Object> value = new LinkedHashMap<>();
    value.put("b", null);
    value.put("a", List.of(1, 2.5, "é"));
    assertEquals("{\"a\": [1, 2.5, \"\\u00e9\"], \"b\": null}", PyJson.dumps(value, true));
    assertEquals("{\"b\":null,\"a\":[1,2.5,\"é\"]}", PyJson.toText(value));
    assertEquals(7, ToolSpecs.coercePackVersion(" 7 "));
    assertEquals("x", ToolSpecs.coercePackVersion("x"));
    assertNull(ToolSpecs.coercePackVersion(""));
  }

  // ── SDK event builders ──

  private static ResponseStream chunk(String text) {
    return ResponseStream.chunkBuilder().bytes(SdkBytes.fromUtf8String(text)).build();
  }

  private static ResponseStream control(String invocationId, InvocationInputMember... inputs) {
    return ResponseStream.returnControlBuilder().invocationId(invocationId).invocationInputs(inputs).build();
  }

  private static InvocationInputMember memoryCall(String topic) {
    return InvocationInputMember.builder()
        .functionInvocationInput(
            FunctionInvocationInput.builder()
                .actionGroup(BedrockAgentsAdapter.ACTION_GROUP)
                .function(ToolSpecs.RECALL_TOOL_NAME)
                .parameters(FunctionParameter.builder().name("topic").type("string").value(topic).build())
                .build())
        .build();
  }

  private static InvocationInputMember function(String group, String name) {
    return InvocationInputMember.builder().functionInvocationInput(FunctionInvocationInput.builder().actionGroup(group).function(name).build()).build();
  }

  private static FunctionParameter param(String name, String value) {
    return FunctionParameter.builder().name(name).type("string").value(value).build();
  }

  private static InvocationResultMember result(String group, String name, String body) {
    return InvocationResultMember.fromFunctionResult(
        FunctionResult.builder().actionGroup(group).function(name).responseBody(Map.of("TEXT", ContentBody.builder().body(body).build())).build());
  }
}
