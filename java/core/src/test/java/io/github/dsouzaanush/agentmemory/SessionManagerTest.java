// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

package io.github.dsouzaanush.agentmemory;

import static org.junit.jupiter.api.Assertions.assertEquals;

import io.github.dsouzaanush.agentmemory.FakeContextService.Reply;
import io.github.dsouzaanush.agentmemory.api.OwnerType;
import java.time.Duration;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import org.junit.jupiter.api.Test;

class SessionManagerTest {
  private final FakeContextService beacon = new FakeContextService();

  private SessionManager manager(IngestionCallbacks callbacks) {
    ContextClient client = ContextClient.builder().token("t").baseUrl(FakeContextService.BASE_URL).transport(beacon).build();
    return SessionManager.builder()
        .client(client)
        .agentId("support-bot")
        .ownerId("owner-1")
        .ownerType(OwnerType.INDIVIDUAL)
        .sessionId("ses-1")
        .callbacks(callbacks)
        .build();
  }

  private static AceRecord message(String id, String type, String content) {
    return AceRecord.builder().eventId(id).sessionId("ses-1").agentId("support-bot").eventType(type).content(content).build();
  }

  @Test
  void createsTheLifecycleOnceThenDeliversInOrder() {
    try (SessionManager manager = manager(null)) {
      manager.ingest(List.of(message("u1", AceRecord.USER_MESSAGE, "Hi").toBuilder().participantId("owner-1").build()));
      manager.ingest(List.of(message("a1", AceRecord.AGENT_RESPONSE, "Hello")));
      manager.flush();
    }
    List<String> paths = beacon.beaconCalls().stream().map(c -> c.method() + " " + c.path()).toList();
    assertEquals(
        List.of(
            "POST /api/v1/agentic/conversations",
            "POST /api/v1/agentic/conversations/ses-1/sessions",
            "POST /api/v1/agentic/conversations/ses-1/sessions/ses-1/participants",
            "POST /api/v1/agentic/conversations/ses-1/entries",
            "POST /api/v1/agentic/conversations/ses-1/entries"),
        paths);
    List<Map<String, Object>> entries = beacon.entries();
    assertEquals(List.of("Hi", "Hello"), entries.stream().map(e -> e.get("content")).toList());
    assertEquals("owner", entries.get(0).get("role"));
    Map<String, Object> agent = Fixtures.map(((List<?>) beacon.calls("POST", "/api/v1/agentic/conversations/ses-1/sessions/ses-1/participants").get(0).json().get("participants")).get(0));
    assertEquals("support-bot", agent.get("id"));
    assertEquals("Custom", Fixtures.map(agent.get("variable")).get("AiAgentType"));
  }

  @Test
  void anExistingConversationIsSuccess() {
    beacon.on("POST", "/api/v1/agentic/conversations", 1, call -> Reply.json(409, Map.of("message", "exists")));
    List<Integer> ok = new ArrayList<>();
    try (SessionManager manager = manager(new IngestionCallbacks() {
          @Override
          public void onSuccess(List<AceRecord> records, int statusCode) {
            ok.add(statusCode);
          }
        })) {
      manager.ingest(List.of(message("u1", AceRecord.USER_MESSAGE, "Hi")));
      manager.flush();
    }
    assertEquals(1, beacon.entries().size());
    assertEquals(1, ok.size());
  }

  @Test
  void aRejectedBatchIsReportedNotThrown() {
    beacon.on("POST", "/api/v1/agentic/conversations/ses-1/entries", call -> Reply.json(400, Map.of("message", "bad")));
    List<Throwable> errors = new ArrayList<>();
    try (SessionManager manager = manager(new IngestionCallbacks() {
          @Override
          public void onError(List<AceRecord> records, Throwable error, int attempts) {
            errors.add(error);
          }

          @Override
          public void onRetry(List<AceRecord> records, Throwable error, int attempt, Duration delay) {
            errors.add(new AssertionError("400 must not retry"));
          }
        })) {
      manager.ingest(List.of(message("u1", AceRecord.USER_MESSAGE, "Hi")));
      manager.flush();
    }
    assertEquals(1, errors.size());
    assertEquals(400, ((IngestionError) errors.get(0)).statusCode());
  }
}
