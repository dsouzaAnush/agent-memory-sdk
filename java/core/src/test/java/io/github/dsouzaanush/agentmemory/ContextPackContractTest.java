// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

package io.github.dsouzaanush.agentmemory;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertTrue;

import io.github.dsouzaanush.agentmemory.ContextRuntime.PackToolOptions;
import io.github.dsouzaanush.agentmemory.FakeContextService.Reply;
import java.time.Duration;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;

/**
 * Port of contract_tests/context_pack_contract.py, the get_context_pack
 * contract every Python adapter passes (and the TypeScript SDK's
 * context-pack-contract.test.ts). Run through {@link ContextRuntime#callTool},
 * which every Java adapter's pack tool calls.
 */
class ContextPackContractTest {
  private static final Map<String, Object> PACK = Map.of("plan", Map.of("name", "Gold PPO", "deductible", 500));
  private static final String PARSED_ENTRY = "id:PlanRules\ndescription:Plan rules\nversion:9\ndataNeeds:[{name:plan,description:plan doc}]";
  private static final String UNPARSEABLE_ENTRY = "id:PlanRules\ndescription:no version line here";

  private final FakeContextService beacon = new FakeContextService();
  private volatile Map<String, Object> pack = PACK;
  private volatile int packStatus = 200;
  // TTL 0: every block refetches the catalog, as load_catalog does in Python.
  private final ContextRuntime runtime =
      new ContextRuntime(
          "TestAdapter",
          "Test",
          AdapterOptions.builder("test-agent").transport(beacon).contextPackCatalogTtl(Duration.ZERO).build());
  private final CallOptions call = CallOptions.of(beacon.contextAuth("alice"));

  ContextPackContractTest() {
    beacon.pack(c -> Reply.json(packStatus, pack));
  }

  @AfterEach
  void close() {
    runtime.close();
  }

  private PackToolOptions tool(List<String> ids) {
    runtime.pinPacks(ids, "TestAdapter");
    return new PackToolOptions(ids, null, null);
  }

  private Map<String, Object> invoke(PackToolOptions tool, Map<String, Object> args) {
    Map<String, Object> input = new HashMap<>(Map.of("params", ""));
    input.putAll(args);
    // Through JSON text, as a framework hands the call over.
    return Json.toMap(Json.read(Json.write(runtime.callTool(ToolSpecs.CONTEXT_PACK_TOOL_NAME, Json.write(input), "ses-1", call, tool)), Object.class));
  }

  private Map<String, Object> versioned(Object version) {
    Map<String, Object> args = new HashMap<>();
    args.put("context_pack_id", "PlanRules");
    args.put("context_pack_version", version);
    return args;
  }

  private void loadCatalog(List<Map<String, Object>> list) {
    beacon.packs(list);
    runtime.contextPackBlock(runtime.resolve("ses-1", call));
  }

  private PackCatalog catalog() {
    return runtime.catalogFor(runtime.resolve("ses-1", call).conn());
  }

  private List<FakeContextService.Call> packReads() {
    return beacon.calls("POST", "/api/v1/agentic/context");
  }

  private int listReads() {
    return beacon.calls("GET", "/api/v1/agentic/runtime-context-packs").size();
  }

  @Test
  void theInstructionCarriesTheVersioningRules() {
    assertTrue(ToolSpecs.CONTEXT_PACK_INSTRUCTION.contains("context_pack_version"));
    assertTrue(ToolSpecs.CONTEXT_PACK_INSTRUCTION.contains("version_expired"));
  }

  @Test
  void okBindsTheOwnerServerSideAndReturnsThePayload() {
    Map<String, Object> result = invoke(tool(List.of("PlanRules", "Claims")), Map.of("context_pack_id", "PlanRules"));
    assertEquals("ok", result.get("status"));
    assertEquals(PACK, result.get("context"));
    assertEquals(1, packReads().size());
    Map<String, Object> body = packReads().get(0).json();
    assertEquals("ses-1", body.get("conversation_id"));
    assertEquals("alice", body.get("owner_id"));
    assertEquals("test-agent", body.get("agent_id"));
    assertEquals("PlanRules", body.get("context_pack"));
  }

  @Test
  void anInvalidPackNeverCallsBeacon() {
    PackToolOptions tool = tool(List.of("PlanRules"));
    assertEquals("ok", invoke(tool, Map.of("context_pack_id", "PlanRules")).get("status"));
    Map<String, Object> result = invoke(tool, Map.of("context_pack_id", "Nope"));
    assertEquals("invalid_pack", result.get("status"));
    assertEquals(List.of("PlanRules"), result.get("valid_pack_ids"));
    assertEquals(1, packReads().size());
  }

  @Test
  void aBeaconFailureDegradesToNotReadyNamingOnlyTheErrorType() {
    packStatus = 405;
    pack = Map.of();
    Map<String, Object> result = invoke(tool(List.of("PlanRules")), Map.of("context_pack_id", "PlanRules"));
    assertEquals("not_ready", result.get("status"));
    assertTrue(((String) result.get("detail")).contains("IngestionError"), (String) result.get("detail"));
  }

  @Test
  void theModelsVersionReachesTheClient() {
    PackToolOptions tool = tool(List.of("PlanRules"));
    invoke(tool, versioned(5));
    invoke(tool, versioned(null));
    assertEquals(5, packReads().get(0).json().get("context_pack_version"));
    assertFalse(packReads().get(1).json().containsKey("context_pack_version"));
  }

  @Test
  void aBadVersionIsInvalidVersionNotOmitted() {
    assertEquals("invalid_version", invoke(tool(List.of("PlanRules")), versioned("9")).get("status"));
    assertEquals("invalid_version", invoke(tool(List.of("PlanRules")), versioned(true)).get("status"));
    assertEquals(0, packReads().size());
  }

  @Test
  void aVersionMismatchMapsToVersionExpired() {
    for (Object[] row : new Object[][] {{PARSED_ENTRY, 9}, {UNPARSEABLE_ENTRY, null}}) {
      pack = Map.of("userContext", List.of(Map.of("sourceType", "contextPack", "entry", row[0])));
      PackToolOptions tool = tool(List.of("PlanRules"));
      PackCatalog catalog = catalog();
      catalog.patchVersion("PlanRules", 3);
      Map<String, Object> result = invoke(tool, versioned(3));
      assertEquals("version_expired", result.get("status"));
      assertEquals("PlanRules", result.get("context_pack_id"));
      assertEquals(3, result.get("requested_version"));
      assertEquals(row[1], result.get("latest_version"));
      assertEquals(row[0], result.get("latest"));
      if (row[1] == null) assertFalse(catalog.versions().containsKey("PlanRules"));
      else assertEquals(row[1], catalog.versions().get("PlanRules"));
    }
  }

  @Test
  void theFetchedCatalogIsTheAllowlistAndToolCallsNeverRefetchIt() {
    PackToolOptions tool = tool(List.of("PlanRules"));
    loadCatalog(List.of(Map.of("contextPackId", "Claims", "description", "")));
    int lists = listReads();
    assertEquals("ok", invoke(tool, Map.of("context_pack_id", "Claims")).get("status"));
    Map<String, Object> stale = invoke(tool, Map.of("context_pack_id", "PlanRules"));
    assertTrue(List.of("invalid_pack", "pack_removed").contains(stale.get("status")), String.valueOf(stale));
    assertEquals(List.of("Claims"), stale.get("valid_pack_ids"));
    assertEquals(lists, listReads());
  }

  @Test
  void theCatalogBlockCarriesPackVersions() {
    tool(List.of("PlanRules"));
    loadCatalog(List.of(Map.of("contextPackId", "PlanRules", "description", "plan rules", "version", 7, "dataNeeds", List.of())));
    assertTrue(catalog().block().contains("\"version\": 7"), catalog().block());
  }

  @Test
  void aPackDroppedFromARefreshedCatalogIsPackRemovedUntilRelisted() {
    PackToolOptions tool = tool(List.of("PlanRules"));
    List<Map<String, Object>> both =
        List.of(Map.of("contextPackId", "Claims", "description", ""), Map.of("contextPackId", "PlanRules", "description", ""));
    loadCatalog(both);
    loadCatalog(List.of(Map.of("contextPackId", "Claims", "description", "")));
    Map<String, Object> removed = invoke(tool, Map.of("context_pack_id", "PlanRules"));
    assertEquals("pack_removed", removed.get("status"));
    assertEquals(List.of("Claims"), removed.get("valid_pack_ids"));
    assertEquals(0, packReads().size());
    loadCatalog(both);
    assertEquals("ok", invoke(tool, Map.of("context_pack_id", "PlanRules")).get("status"));
  }

  @ParameterizedTest
  @ValueSource(ints = {404, 410})
  void aGonePackIsPackRemovedAndTheNextCallShortCircuits(int status) {
    PackToolOptions tool = tool(List.of("PlanRules"));
    loadCatalog(List.of(Map.of("contextPackId", "Claims", "description", ""), Map.of("contextPackId", "PlanRules", "description", "")));
    packStatus = status;
    pack = Map.of();
    Map<String, Object> first = invoke(tool, Map.of("context_pack_id", "PlanRules"));
    assertEquals("pack_removed", first.get("status"));
    assertEquals(List.of("Claims"), first.get("valid_pack_ids"));
    assertEquals("pack_removed", invoke(tool, Map.of("context_pack_id", "PlanRules")).get("status"));
    assertEquals(1, packReads().size());
    assertFalse(catalog().block().contains("\"PlanRules\""));
  }

  @Test
  void afterACatalogFetchTheNewestKnownVersionIsSent() {
    Object[][] rows = {{9, 12}, {null, 12}, {15, 15}};
    PackToolOptions tool = tool(List.of("PlanRules"));
    loadCatalog(List.of(Map.of("contextPackId", "PlanRules", "description", "", "version", 12)));
    for (Object[] row : rows) invoke(tool, versioned(row[0]));
    for (int i = 0; i < rows.length; i++) assertEquals(rows[i][1], packReads().get(i).json().get("context_pack_version"));
  }

  @Test
  void anOkResultCarriesTheVersionItWasReadAt() {
    PackToolOptions tool = tool(List.of("PlanRules", "Claims"));
    loadCatalog(
        List.of(Map.of("contextPackId", "PlanRules", "description", "", "version", 12), Map.of("contextPackId", "Claims", "description", "")));
    Map<String, Object> pinned = invoke(tool, versioned(9));
    assertEquals("ok", pinned.get("status"));
    assertEquals(12, pinned.get("context_pack_version"));
    Map<String, Object> unpinned = invoke(tool, Map.of("context_pack_id", "Claims"));
    assertEquals("ok", unpinned.get("status"));
    assertFalse(unpinned.containsKey("context_pack_version"));
  }

  @Test
  void aRefreshFlagsARepublishedPackUntilTheNextRefresh() {
    tool(List.of("PlanRules"));
    List<Map<String, Object>> v9 =
        List.of(Map.of("contextPackId", "PlanRules", "description", "", "version", 9), Map.of("contextPackId", "Claims", "description", "", "version", 3));
    List<Map<String, Object>> v12 =
        List.of(Map.of("contextPackId", "PlanRules", "description", "", "version", 12), Map.of("contextPackId", "Claims", "description", "", "version", 3));
    loadCatalog(v9);
    assertNull(entry("PlanRules").get("notice"));
    loadCatalog(v12);
    assertTrue(String.valueOf(entry("PlanRules").get("notice")).contains("9 -> 12"));
    assertNull(entry("Claims").get("notice"));
    loadCatalog(v12);
    assertNull(entry("PlanRules").get("notice"));
  }

  private Map<String, Object> entry(String id) {
    String block = catalog().block();
    Map<String, Object> entries = Json.toMap(Json.read(block.substring(block.indexOf('\n') + 1), Object.class));
    return Fixtures.map(entries.get(id));
  }
}
