// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

package io.github.dsouzaanush.agentmemory;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.time.Duration;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.stream.Stream;
import org.junit.jupiter.api.DynamicTest;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.TestFactory;

/**
 * The golden fixtures generated from the Python reference SDK (shared with the
 * TypeScript SDK): the Java SDK must produce the same wire entries, retry
 * policy, tool contract and pack-version handling.
 */
class SharedFixturesTest {

  @TestFactory
  Stream<DynamicTest> recordToEntry() {
    Map<String, Object> fixture = Fixtures.fixture("record_to_entry.json");
    String owner = (String) fixture.get("owner_id");
    return Fixtures.cases(fixture, "cases").stream()
        .map(c -> DynamicTest.dynamicTest(
            (String) c.get("name"),
            () -> {
              AceRecord record = record(Fixtures.map(c.get("record")));
              Map<String, Object> entry = Json.toMap(Entries.toEntries(List.of(record), owner).get(0));
              assertEquals(c.get("entry"), entry);
            }));
  }

  /** A fixture record (Python's snake_case Record fields) as an {@link AceRecord}. */
  static AceRecord record(Map<String, Object> r) {
    AceRecord.Builder b =
        AceRecord.builder()
            .eventId((String) r.get("event_id"))
            .sessionId((String) r.get("session_id"))
            .agentId((String) r.get("agent_id"))
            .eventType((String) r.get("event_type"))
            .timestamp((String) r.get("timestamp"));
    if (r.containsKey("participant_id")) b.participantId((String) r.get("participant_id"));
    if (r.containsKey("content")) b.content((String) r.get("content"));
    if (r.containsKey("category")) b.category((String) r.get("category"));
    if (r.containsKey("interaction_id")) b.interactionId((String) r.get("interaction_id"));
    if (r.containsKey("variable")) b.variable(Fixtures.map(r.get("variable")));
    return b.build();
  }

  @Test
  @SuppressWarnings("unchecked")
  void retryPolicy() {
    Map<String, Object> fixture = Fixtures.fixture("retry_policy.json");
    assertEquals(((Number) fixture.get("max_retries")).intValue(), Retry.MAX_RETRIES);
    Map<String, Object> codes = Fixtures.map(fixture.get("status_codes"));
    for (Number code : (List<Number>) codes.get("retryable")) {
      assertTrue(Retry.isRetryable(new IngestionError(code.intValue(), "")), "retryable " + code);
    }
    for (Number code : (List<Number>) codes.get("not_retryable")) {
      assertFalse(Retry.isRetryable(new IngestionError(code.intValue(), "")), "not retryable " + code);
    }
    for (Map<String, Object> row : Fixtures.cases(fixture, "backoff_window_seconds")) {
      int attempt = ((Number) row.get("attempt")).intValue();
      assertEquals(((Number) row.get("window")).doubleValue(), Retry.backoffWindowSeconds(attempt), "attempt " + attempt);
    }
  }

  @Test
  void toolContract() {
    Map<String, Object> fixture = Fixtures.fixture("tool_contract.json");
    Map<String, Object> recall = Fixtures.map(fixture.get("recall"));
    Map<String, Object> pack = Fixtures.map(fixture.get("context_pack"));
    assertEquals(recall.get("name"), ToolSpecs.RECALL_TOOL_NAME);
    assertEquals(recall.get("description"), ToolSpecs.RECALL_TOOL_DESCRIPTION);
    assertEquals(recall.get("parameters"), plain(ToolSpecs.RECALL_TOOL_PARAMETERS));
    assertEquals(pack.get("name"), ToolSpecs.CONTEXT_PACK_TOOL_NAME);
    assertEquals(pack.get("description"), ToolSpecs.CONTEXT_PACK_TOOL_DESCRIPTION);
    assertEquals(pack.get("parameters"), plain(ToolSpecs.CONTEXT_PACK_TOOL_PARAMETERS));
    assertEquals(
        Duration.ofMillis(Math.round(((Number) pack.get("timeout_s")).doubleValue() * 1000)), ToolSpecs.CONTEXT_PACK_TIMEOUT);
    assertEquals(fixture.get("context_system_prompt_guidance"), ToolSpecs.memorySystemPromptGuidance(ToolSpecs.RECALL_TOOL_NAME));
    assertEquals(fixture.get("context_pack_instruction"), ToolSpecs.CONTEXT_PACK_INSTRUCTION);
    assertEquals(fixture.get("context_pack_version_guidance"), ToolSpecs.CONTEXT_PACK_VERSION_GUIDANCE);
    assertEquals(fixture.get("context_pack_list_marker"), ToolSpecs.CONTEXT_PACK_LIST_MARKER);
    assertEquals(fixture.get("system_prompt_type_context_pack"), ToolSpecs.SYSTEM_PROMPT_TYPE_CONTEXT_PACK);
    assertEquals(List.of(ToolSpecs.RECALL_TOOL_NAME), ToolSpecs.toolSpecs(false).stream().map(ToolSpecs.ToolSpec::name).toList());
    assertEquals(
        List.of(ToolSpecs.RECALL_TOOL_NAME, ToolSpecs.CONTEXT_PACK_TOOL_NAME),
        ToolSpecs.toolSpecs(true).stream().map(ToolSpecs.ToolSpec::name).toList());
  }

  @TestFactory
  Stream<DynamicTest> retryAfter() {
    return Fixtures.cases(Fixtures.fixture("retry_policy.json"), "retry_after").stream()
        .map(c -> DynamicTest.dynamicTest(
            "Retry-After " + c.get("header"),
            () -> {
              Duration parsed = Retry.parseRetryAfter((String) c.get("header"));
              Object want = c.get("retry_after");
              assertEquals(want == null ? null : seconds((Number) want), parsed);
              double delay = ((Number) c.get("delay_seconds")).doubleValue();
              if (parsed == null) {
                // Without a Retry-After the delay is backoff(0): the fixture pins jitter to the window's top.
                assertEquals(delay, Retry.backoffWindowSeconds(0));
              } else {
                assertEquals(seconds(delay), Retry.delay(0, new IngestionError(503, "x", parsed)));
              }
            }));
  }

  private static Duration seconds(Number s) {
    return Duration.ofMillis(Math.round(s.doubleValue() * 1000));
  }

  @TestFactory
  @SuppressWarnings("unchecked")
  Stream<DynamicTest> contextPackParams() {
    return Fixtures.cases(Fixtures.fixture("tool_contract.json"), "context_pack_params").stream()
        .map(c -> DynamicTest.dynamicTest(
            (String) c.get("name"),
            () ->
                assertEquals(
                    c.get("expected"),
                    ToolSpecs.contextPackParams(c.get("raw_params"), (String) c.get("query"), (Map<String, Object>) c.get("defaults")))));
  }

  @TestFactory
  Stream<DynamicTest> chunkEntries() {
    Map<String, Object> fixture = Fixtures.fixture("chunk_entries.json");
    int maxBytes = ((Number) fixture.get("max_bytes")).intValue();
    assertEquals(((Number) fixture.get("max_payload_bytes")).intValue(), SessionManager.MAX_PAYLOAD_BYTES);
    return Fixtures.cases(fixture, "cases").stream()
        .map(c -> DynamicTest.dynamicTest(
            (String) c.get("name"),
            () -> {
              List<Map<String, Object>> entries = Fixtures.cases(c, "entries");
              assertEquals(
                  c.get("entry_sizes"),
                  entries.stream().map(e -> (int) SessionManager.payloadSize(e)).toList());
              assertEquals(c.get("chunk_sizes"), SessionManager.chunk(entries, maxBytes).stream().map(List::size).toList());
            }));
  }

  /** Round-trip through JSON so the constant compares as plain maps and lists. */
  private static Object plain(Object value) {
    return Json.read(Json.write(value), Object.class);
  }

  @TestFactory
  Stream<DynamicTest> versionMismatchEntry() {
    return Fixtures.cases(Fixtures.fixture("pack_versions.json"), "version_mismatch_entry").stream()
        .map(c -> DynamicTest.dynamicTest(
            (String) c.get("name"),
            () -> {
              ToolSpecs.VersionMismatch got = ToolSpecs.versionMismatchEntry(c.get("payload"));
              Object expected = c.get("expected");
              if (expected == null) {
                assertEquals(null, got);
              } else {
                Map<String, Object> want = Fixtures.map(expected);
                assertEquals(want.get("entry"), got.entry());
                assertEquals(want.get("version"), got.version());
              }
            }));
  }

  @TestFactory
  Stream<DynamicTest> patchPackVersionInCatalog() {
    return Fixtures.cases(Fixtures.fixture("pack_versions.json"), "patch_pack_version_in_catalog").stream()
        .map(c -> DynamicTest.dynamicTest(
            (String) c.get("name"),
            () ->
                assertEquals(
                    c.get("expected"),
                    ToolSpecs.patchPackVersionInCatalog((String) c.get("catalog"), (String) c.get("pack_id"), c.get("new_version")))));
  }

  @Test
  void fixturesAreNotEmpty() {
    // Guards the fixture reader itself: an empty case list would pass every factory above.
    List<String> sizes = new ArrayList<>();
    for (String name : List.of("record_to_entry.json", "pack_versions.json", "chunk_entries.json")) {
      Map<String, Object> f = new LinkedHashMap<>(Fixtures.fixture(name));
      f.remove("description");
      f.values().forEach(v -> { if (v instanceof List<?> l) sizes.add(name + ":" + l.size()); });
    }
    assertFalse(sizes.isEmpty());
    sizes.forEach(s -> assertFalse(s.endsWith(":0"), s));
  }
}
