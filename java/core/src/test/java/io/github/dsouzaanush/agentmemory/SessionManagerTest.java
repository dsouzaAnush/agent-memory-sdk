// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

package io.github.dsouzaanush.agentmemory;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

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

  @Test
  void anOversizedBatchIsSplitAndDeliveredInOrder() {
    String big = "x".repeat(70 * 1024);
    List<AceRecord> batch = new ArrayList<>();
    for (int i = 0; i < 5; i++) batch.add(message("a" + i, AceRecord.AGENT_RESPONSE, i + big));
    List<Integer> ok = new ArrayList<>();
    try (SessionManager manager = manager(new IngestionCallbacks() {
          @Override
          public void onSuccess(List<AceRecord> records, int statusCode) {
            ok.add(records.size());
          }
        })) {
      manager.ingest(batch);
      manager.flush();
    }
    List<FakeContextService.Call> posts = beacon.calls("POST", "/api/v1/agentic/conversations/ses-1/entries");
    assertEquals(3, posts.size()); // 2 + 2 + 1 entries of ~70 KB under the 180 KB ceiling
    for (FakeContextService.Call post : posts) assertTrue(post.rawBody().length() < 200 * 1024);
    assertEquals(List.of("0", "1", "2", "3", "4"), beacon.entries().stream().map(e -> ((String) e.get("content")).substring(0, 1)).toList());
    assertEquals(List.of(5), ok); // one success for the whole batch, as Python
  }

  @Test
  void nonAsciiTextCountsAsPythonMeasuresIt() {
    // 40 000 "é" are 80 KB of UTF-8 but 240 KB as Python's ensure_ascii JSON: one entry per request.
    List<AceRecord> batch = List.of(message("a1", AceRecord.AGENT_RESPONSE, "é".repeat(40_000)), message("a2", AceRecord.AGENT_RESPONSE, "Hi"));
    List<List<io.github.dsouzaanush.agentmemory.api.Entry>> chunks =
        SessionManager.chunk(Entries.toEntries(batch, "owner-1"), SessionManager.MAX_PAYLOAD_BYTES);
    assertEquals(2, chunks.size());
  }

  @Test
  void aRecordFromAnotherSessionIsRejected() {
    try (SessionManager manager = manager(null)) {
      AceRecord other = AceRecord.builder().eventId("x1").sessionId("ses-2").agentId("support-bot").eventType(AceRecord.USER_MESSAGE).content("Hi").build();
      IllegalArgumentException error = assertThrows(IllegalArgumentException.class, () -> manager.ingest(List.of(other)));
      assertTrue(error.getMessage().contains("bound to a single session"));
    }
    assertEquals(0, beacon.entries().size());
  }

  @Test
  void aClosedManagerRefusesRecords() {
    SessionManager manager = manager(null);
    manager.close();
    assertThrows(IllegalStateException.class, () -> manager.ingest(List.of(message("u1", AceRecord.USER_MESSAGE, "Hi"))));
  }
}
