// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

package io.github.dsouzaanush.agentmemory.agentforce;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

import io.github.dsouzaanush.agentmemory.AceRecord;
import io.github.dsouzaanush.agentmemory.AdapterOptions;
import io.github.dsouzaanush.agentmemory.ContextAuth;
import io.github.dsouzaanush.agentmemory.ContextMode;
import io.github.dsouzaanush.agentmemory.FakeContextService;
import io.github.dsouzaanush.agentmemory.FakeContextService.Call;
import io.github.dsouzaanush.agentmemory.FakeContextService.Reply;
import io.github.dsouzaanush.agentmemory.ParityTest;
import io.github.dsouzaanush.agentmemory.agentforce.AgentforceAdapter.TurnOptions;
import java.time.Instant;
import java.util.ArrayDeque;
import java.util.Deque;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import org.junit.jupiter.api.Test;

class AgentforceAdapterTest {
  private static final String SESSION = "01a15da1-e4f4-7734-b4dd-d2da269fad5a";
  private static final String BASE = "/einstein/ai-agent/v1";

  private final FakeContextService beacon = new FakeContextService();

  private static Map<String, Object> inform(String text, String id, boolean safe) {
    Map<String, Object> m = new LinkedHashMap<>();
    m.put("type", "Inform");
    m.put("isContentSafe", safe);
    m.put("message", text);
    m.put("id", id);
    return m;
  }

  private static Map<String, Object> inform(String text, String id) {
    return inform(text, id, true);
  }

  /** A scripted Agent API: start answers with a greeting, each message with the next reply. */
  private static FakeContextService agentApi(List<List<Map<String, Object>>> replies) {
    Deque<List<Map<String, Object>>> queue = new ArrayDeque<>(replies);
    return new FakeContextService()
        .on("POST", BASE + "/agents/", c -> Reply.json(200, Map.of("sessionId", SESSION, "messages", List.of(inform("How can I help?", "g-1")))))
        .on("POST", BASE + "/sessions/", c -> Reply.json(200, Map.of("messages", queue.pop())))
        .on("DELETE", BASE + "/sessions/", c -> Reply.json(200, Map.of("messages", List.of(Map.of("type", "SessionEnded")))));
  }

  private AgentforceAdapter adapter(FakeContextService api, ContextMode mode) {
    return AgentforceAdapter.builder(AdapterOptions.builder("bot").transport(beacon).contextMode(mode).build())
        .agentforceAgentId("0Xxao000000q03xCAA")
        .instanceUrl("https://acme.my.salesforce.com")
        .client(api)
        .build();
  }

  @Test
  void sendOpensTheSessionWithContextAndPostsTheTurn() {
    beacon.context(Map.of("userContext", List.of(Map.of("sourceType", "ProfileFact", "entry", "Prefers jasmine tea"))));
    FakeContextService api = agentApi(List.of(List.of(inform("You prefer jasmine tea.", "m-1")), List.of(inform("Done.", "m-2"))));
    AgentforceAdapter adapter = adapter(api, ContextMode.AUTO);
    ContextAuth auth = beacon.contextAuth("alice");

    AgentforceTurn turn = adapter.send("What do I like?", "conv-1", TurnOptions.of(auth, "tok"));
    AgentforceTurn second = adapter.send("Thanks", "conv-1", TurnOptions.of(auth, "tok"));
    adapter.end("conv-1", auth, "tok");
    adapter.close();

    assertEquals("You prefer jasmine tea.", turn.text());
    assertEquals(SESSION, turn.agentforceSessionId());
    assertEquals("Done.", second.text());
    List<Call> calls = api.calls();
    assertEquals(BASE + "/agents/0Xxao000000q03xCAA/sessions", calls.get(0).path());
    Map<String, Object> start = calls.get(0).json();
    assertEquals(Map.of("endpoint", "https://acme.my.salesforce.com"), start.get("instanceConfig"));
    assertEquals(true, start.get("bypassUser"));
    assertFalse(((String) start.get("externalSessionKey")).isEmpty());
    @SuppressWarnings("unchecked")
    List<Map<String, Object>> variables = (List<Map<String, Object>>) start.get("variables");
    assertEquals(1, variables.size());
    assertEquals(AgentforceAdapter.CONTEXT_VARIABLE, variables.get(0).get("name"));
    assertEquals("Text", variables.get(0).get("type"));
    assertTrue(((String) variables.get(0).get("value")).contains("Prefers jasmine tea"));
    assertEquals(Map.of("sequenceId", 1, "type", "Text", "text", "What do I like?"), calls.get(1).json().get("message"));
    assertEquals(2, ((Map<?, ?>) calls.get(2).json().get("message")).get("sequenceId"));
    assertEquals("Bearer tok", calls.get(1).header("authorization"));
    assertEquals("DELETE", calls.get(3).method());
    assertEquals("UserRequest", calls.get(3).header("x-session-end-reason"));

    List<Map<String, Object>> entries = beacon.entries();
    assertEquals(
        List.of(
            List.of("agent_response", "How can I help?"),
            List.of("user_message", "What do I like?"),
            List.of("agent_response", "You prefer jasmine tea."),
            List.of("user_message", "Thanks"),
            List.of("agent_response", "Done.")),
        entries.stream().map(e -> List.of(e.get("type"), e.get("content"))).toList());
    assertEquals("alice", entries.get(1).get("participantId"));
    assertEquals(SESSION + "-1", entries.get(1).get("interactionId"));
  }

  @Test
  void manualModeSendsNoVariableAndUnsafeTextIsDropped() {
    FakeContextService api = agentApi(List.of(List.of(inform("blocked", "m-1", false), inform("Safe reply.", "m-2"))));
    AgentforceAdapter adapter = adapter(api, ContextMode.MANUAL);
    AgentforceTurn turn = adapter.send("hi", "conv-2", TurnOptions.of(beacon.contextAuth("bob"), "t"));
    adapter.close();
    assertFalse(api.calls().get(0).json().containsKey("variables"));
    assertEquals("Safe reply.", turn.text());
    assertEquals(List.of("How can I help?", "hi", "Safe reply."), beacon.entries().stream().map(e -> e.get("content")).toList());
  }

  @Test
  void usersGetTheirOwnAgentApiSessions() {
    FakeContextService api = agentApi(List.of(List.of(inform("a", "1")), List.of(inform("b", "2"))));
    AgentforceAdapter adapter = adapter(api, ContextMode.MANUAL);
    ContextAuth alice = beacon.contextAuth("alice");
    ContextAuth bob = beacon.contextAuth("bob");
    adapter.send("x", "conv-a", TurnOptions.of(alice, "t"));
    adapter.send("y", "conv-b", TurnOptions.of(bob, "t"));
    assertEquals(2, api.calls("POST", BASE + "/agents/").size());
    adapter.release(alice);
    assertNull(adapter.agentforceSessionId("conv-a", alice));
    assertEquals(SESSION, adapter.agentforceSessionId("conv-b", bob));
    adapter.close();
  }

  @Test
  void sessionEndedForgetsTheSession() {
    FakeContextService api = agentApi(List.of(List.of(inform("Bye.", "m-1"), Map.of("type", "SessionEnded"))));
    AgentforceAdapter adapter = adapter(api, ContextMode.MANUAL);
    ContextAuth auth = beacon.contextAuth("erin");
    AgentforceTurn turn = adapter.send("bye", "conv-e", TurnOptions.of(auth, "t"));
    assertTrue(turn.ended());
    assertNull(adapter.agentforceSessionId("conv-e", auth));
    adapter.close();
  }

  @Test
  void agentApiErrorsThrowAndATurnNeedsAToken() {
    FakeContextService api = new FakeContextService().on("POST", BASE, c -> Reply.status(401));
    AgentforceAdapter adapter =
        AgentforceAdapter.builder(AdapterOptions.builder("bot").transport(beacon).contextMode(ContextMode.MANUAL).build())
            .agentforceAgentId("0Xx")
            .client(api)
            .build();
    ContextAuth auth = beacon.contextAuth("carol");
    assertTrue(assertThrows(IllegalArgumentException.class, () -> adapter.send("hi", "c", TurnOptions.of(auth, ""))).getMessage().contains("agentforceToken"));
    assertTrue(assertThrows(IllegalStateException.class, () -> adapter.send("hi", "c", TurnOptions.of(auth, "t"))).getMessage().contains("HTTP 401"));
    assertTrue(assertThrows(IllegalArgumentException.class, () -> adapter.send("hi", "c", TurnOptions.of(null, "t"))).getMessage().contains("auth"));
    assertThrows(IllegalArgumentException.class, () -> adapter.send(" ", "c", TurnOptions.of(auth, "t")));
    adapter.close();
  }

  @Test
  void pushMessagesPostsAnExchangeYouRan() {
    AgentforceAdapter adapter = adapter(agentApi(List.of()), ContextMode.MANUAL);
    adapter.pushMessages("conv-p", List.of(inform("Hello", "m-9")), "Hi", "turn-1", io.github.dsouzaanush.agentmemory.CallOptions.of(beacon.contextAuth("dave")));
    adapter.close();
    assertEquals(List.of("Hi", "Hello"), beacon.entries().stream().map(e -> e.get("content")).toList());
    assertEquals("dave", beacon.entries().get(0).get("participantId"));
  }

  @Test
  void snapshotMapsMessages() {
    AgentforceAdapter adapter = new AgentforceAdapter(AdapterOptions.builder("bot").transport(beacon).contextMode(ContextMode.MANUAL).build());
    List<AceRecord> records = adapter.snapshot("conv-9", List.of(inform("Hello", "m-9")), "Hi", null, "dave");
    assertEquals(
        List.of(List.of("user_message", "Hi", "dave"), List.of("agent_response", "Hello", "bot")),
        records.stream().map(r -> List.of(r.eventType(), r.content(), r.participantId())).toList());
    adapter.close();
  }

  @Test
  void textTypesFollowTheAgentApiSpec() {
    List<Map<String, Object>> messages =
        List.of(
            Map.of("type", "ProgressIndicator", "id", "p", "message", "Looking that up..."),
            inform("Shipped.", "m-1"),
            Map.of("type", "Inquire", "id", "m-2", "message", "Which order?"),
            Map.of("type", "Confirm", "id", "m-3", "message", "Cancel order A1?"),
            Map.of("type", "Failure", "id", "m-4", "message", "I couldn't do that."),
            Map.of("type", "Escalate", "id", "m-5"),
            Map.of("type", "Inform", "id", "m-6", "message", ""));
    assertEquals("Shipped.\nWhich order?\nCancel order A1?\nI couldn't do that.", AgentforceAdapter.replyText(messages));
    AgentforceAdapter adapter = new AgentforceAdapter(AdapterOptions.builder("bot").transport(beacon).build());
    assertEquals(
        List.of("Shipped.", "Which order?", "Cancel order A1?", "I couldn't do that."),
        adapter.snapshot("conv-9", messages, null, null, "dave").stream().map(AceRecord::content).toList());
    adapter.close();
    assertTrue(new AgentforceTurn("", "c", "a", messages, false).escalated());
    assertFalse(new AgentforceTurn("", "c", "a", messages.subList(0, 5), false).escalated());
  }

  @Test
  void itemsAreStampedInOrderWithFallbackIds() {
    Instant at = Instant.parse("2026-10-21T18:00:00Z");
    List<Map<String, Object>> items =
        AgentforceAdapter.itemsFromMessages(List.of(Map.of("type", "Inform", "message", "Hi there")), "t-1", "Hello", at);
    assertEquals(
        List.of(
            Map.of("type", "message", "role", "user", "content", "Hello", "id", "t-1-user", "timestamp", "2026-10-21T18:00:00+00:00"),
            Map.of("type", "message", "role", "assistant", "content", "Hi there", "id", "t-1-1", "timestamp", "2026-10-21T18:00:00.000001+00:00")),
        items);
  }

  @Test
  void parity() {
    assertEquals(List.of(), ParityTest.check("agentic_context_agentforce"));
  }
}
