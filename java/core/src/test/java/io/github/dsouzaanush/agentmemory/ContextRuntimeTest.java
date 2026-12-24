// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

package io.github.dsouzaanush.agentmemory;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

import io.github.dsouzaanush.agentmemory.ContextRuntime.OnMiss;
import io.github.dsouzaanush.agentmemory.ContextRuntime.Resolved;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;

class ContextRuntimeTest {
  private final FakeContextService beacon = new FakeContextService();
  private final ContextRuntime runtime = new ContextRuntime("TestAdapter", "Test", AdapterOptions.builder("support-bot").transport(beacon).build());
  private final ContextAuth alice = beacon.contextAuth("alice");
  private final ContextAuth bob = beacon.contextAuth("bob");

  @AfterEach
  void close() {
    runtime.close();
  }

  private static AceRecord user(String id, String text) {
    return AceRecord.builder().eventId(id).sessionId("ses-1").agentId("support-bot").eventType(AceRecord.USER_MESSAGE).content(text).build();
  }

  @Test
  void aSessionServesOneOwner() {
    runtime.ingest("ses-1", List.of(user("u1", "Hi")), CallOptions.of(alice));
    IllegalArgumentException error =
        assertThrows(IllegalArgumentException.class, () -> runtime.ingest("ses-1", List.of(user("u2", "Hi")), CallOptions.of(bob)));
    assertTrue(error.getMessage().contains("belongs to another owner"));
    // The recall tool never throws: another owner's session is not_ready.
    assertEquals("not_ready", runtime.recall("ses-1", CallOptions.of(bob), "orders", OnMiss.NOT_READY).get("status"));
    runtime.endSession("ses-1");
    runtime.ingest("ses-1", List.of(user("u3", "Hi")), CallOptions.of(bob));
  }

  @Test
  void aFormatterThrowingAnErrorDoesNotWedgeTheSeed() {
    Resolved resolved = runtime.resolve("ses-1", CallOptions.of(alice));
    assertThrows(StackOverflowError.class, () -> runtime.seededContext(resolved, context -> { throw new StackOverflowError(); }));
    // Not cached and not left open: the next turn reads again instead of waiting forever.
    assertEquals("formatted", runtime.seededContext(resolved, context -> "formatted"));
  }

  @Test
  void twoOwnersRacingOnANewSessionCannotBothWrite() {
    // Both resolve before either has written: the owner check is repeated where the owner is recorded.
    Resolved forAlice = runtime.resolve("ses-1", CallOptions.of(alice));
    Resolved forBob = runtime.resolve("ses-1", CallOptions.of(bob));
    runtime.deliver("ses-1", List.of(user("u1", "Hi")), forAlice);
    assertThrows(IllegalArgumentException.class, () -> runtime.deliver("ses-1", List.of(user("u2", "Hi")), forBob));
  }

  @Test
  void concurrentReSendsDeliverEachRecordOnce() throws Exception {
    List<AceRecord> turn = List.of(user("u1", "Hi"), user("u2", "Again"));
    ExecutorService pool = Executors.newFixedThreadPool(8);
    try {
      List<Future<Integer>> sends = new java.util.ArrayList<>();
      for (int i = 0; i < 32; i++) sends.add(pool.submit(() -> runtime.ingest("ses-1", turn, CallOptions.of(alice)).size()));
      int total = 0;
      for (Future<Integer> send : sends) total += send.get();
      assertEquals(2, total);
    } finally {
      pool.shutdown();
    }
    runtime.endSession("ses-1"); // drains
    assertEquals(2, beacon.entries().size());
  }

  @Test
  void aCallWithoutASessionGoesToTheOwnersLastSession() {
    runtime.ingest("ses-1", List.of(user("u1", "Hi")), CallOptions.of(alice));
    assertEquals("ses-1", runtime.resolve(null, CallOptions.of(alice)).sessionId());
    assertEquals(null, runtime.resolve(null, CallOptions.of(bob)).sessionId());
    assertEquals("not_ready", runtime.recall(null, CallOptions.of(bob), "", OnMiss.NOT_READY).get("status"));
    assertEquals(Map.of("userContext", List.of()), runtime.recall(null, CallOptions.of(bob), "", OnMiss.EMPTY));
  }

  @Test
  void reSentRecordsAreDeliveredOnceAndUserMessagesBelongToTheOwner() {
    List<AceRecord> turn = List.of(user("u1", "Hi"));
    assertEquals(1, runtime.ingest("ses-1", turn, CallOptions.of(alice)).size());
    assertEquals(0, runtime.ingest("ses-1", turn, CallOptions.of(alice)).size());
    runtime.endSession("ses-1"); // drains
    List<Map<String, Object>> entries = beacon.entries();
    assertEquals(1, entries.size());
    assertEquals("alice", entries.get(0).get("participantId"));
    assertEquals("owner", entries.get(0).get("role"));
  }

  @Test
  void aMissingOrReleasedAuthFailsTheCallButNotATool() {
    assertThrows(IllegalArgumentException.class, () -> runtime.resolve("ses-1", new CallOptions(null, null)));
    runtime.release(alice);
    assertThrows(IllegalStateException.class, () -> runtime.resolve("ses-1", CallOptions.of(alice)));
    assertEquals("not_ready", runtime.getContextPack("ses-1", CallOptions.of(alice), "orders", null).get("status"));
  }

  @Test
  void seededContextReadsOncePerSessionAcrossConcurrentTurns() throws Exception {
    beacon.context(Map.of("userContext", List.of(Map.of("sourceType", "memory", "entry", "Prefers email"))));
    Resolved resolved = runtime.resolve("ses-1", CallOptions.of(alice));
    ExecutorService pool = Executors.newFixedThreadPool(8);
    try {
      List<Future<String>> turns = pool.invokeAll(java.util.Collections.nCopies(16, () -> runtime.seededContext(resolved, null)));
      for (Future<String> turn : turns) assertEquals("[Context from prior conversations]\n- [memory] Prefers email", turn.get());
    } finally {
      pool.shutdown();
    }
    assertEquals(1, beacon.calls("POST", "/api/v1/agentic/context").size());
    runtime.setContextMode(ContextMode.MANUAL);
    assertEquals("", runtime.seededContext(resolved, null));
  }

  @Test
  void aFailingFormatterDoesNotWedgeTheSeed() {
    Resolved resolved = runtime.resolve("ses-1", CallOptions.of(alice));
    assertEquals("", runtime.seededContext(resolved, context -> { throw new IllegalStateException("bad formatter"); }));
    // The failure isn't cached: the next turn reads and formats again.
    assertEquals("formatted", runtime.seededContext(resolved, context -> "formatted"));
  }

  @Test
  void theFirstRecallServesWhatTheSeedRead() {
    beacon.context(Map.of("userContext", List.of(Map.of("sourceType", "memory", "entry", "Prefers email"))));
    Resolved resolved = runtime.resolve("ses-1", CallOptions.of(alice));
    runtime.seedForRecall(resolved);
    runtime.seedForRecall(resolved); // the slot is claimed once
    Map<String, Object> first = runtime.recall("ses-1", CallOptions.of(alice), "email", OnMiss.NOT_READY);
    assertEquals("Prefers email", Fixtures.map(((List<?>) first.get("userContext")).get(0)).get("entry"));
    assertEquals(1, beacon.calls("POST", "/api/v1/agentic/context").size());
    runtime.recall("ses-1", CallOptions.of(alice), "email", OnMiss.NOT_READY);
    assertEquals(2, beacon.calls("POST", "/api/v1/agentic/context").size());
  }

  @Test
  void theBlockHasTheInstructionOnlyWhenAPackIsListed() {
    Resolved resolved = runtime.resolve("ses-1", CallOptions.of(alice));
    assertEquals(ContextRuntime.EMPTY_PACK_LIST, runtime.contextPackBlock(resolved));
    runtime.endSession("ses-1");
    beacon.packs(List.of(Map.of("contextPackId", "Orders", "description", "Order history")));
    String block = runtime.contextPackBlock(runtime.resolve("ses-1", CallOptions.of(alice)));
    assertTrue(block.startsWith(ToolSpecs.CONTEXT_PACK_INSTRUCTION), block);
    assertTrue(block.contains(ToolSpecs.CONTEXT_PACK_LIST_MARKER + "\n{"), block);
    assertTrue(block.contains("\"Orders\""), block);
  }

  @Test
  void aSecondPinnedSetIsRefused() {
    runtime.pinPacks(List.of("A"), "TestAdapter");
    runtime.pinPacks(List.of(), "TestAdapter");
    runtime.pinPacks(List.of("A"), "TestAdapter");
    assertThrows(IllegalStateException.class, () -> runtime.pinPacks(List.of("B"), "TestAdapter"));
  }

  @Test
  void ingestTurnNeverThrows() {
    List<Throwable> errors = new java.util.ArrayList<>();
    ContextRuntime withHook =
        new ContextRuntime(
            "TestAdapter",
            "Test",
            AdapterOptions.builder("support-bot")
                .transport(beacon)
                .callbacks(new IngestionCallbacks() {
                  @Override
                  public void onError(List<AceRecord> records, Throwable error, int attempts) {
                    errors.add(error);
                  }
                })
                .build());
    try {
      assertEquals(List.of(), withHook.ingestTurn("ses-1", owner -> { throw new IllegalStateException("mapping bug"); }, CallOptions.of(alice)));
      assertEquals(1, errors.size());
    } finally {
      withHook.close();
    }
  }

  @Test
  void turnIdsAreStableShape() {
    assertTrue(ContextRuntime.newTurnId().matches("turn-[0-9a-f]{12}"));
    assertTrue(SessionIds.allocate().matches("ses-[0-9a-f]{12}"));
  }
}
