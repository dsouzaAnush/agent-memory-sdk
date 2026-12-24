// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

package io.github.dsouzaanush.agentmemory;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

import io.github.dsouzaanush.agentmemory.FakeContextService.Reply;
import io.github.dsouzaanush.agentmemory.api.ContextPackRequest;
import io.github.dsouzaanush.agentmemory.api.ContextResponse;
import io.github.dsouzaanush.agentmemory.api.CreateConversationRequest;
import io.github.dsouzaanush.agentmemory.api.OwnerType;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import org.junit.jupiter.api.Test;

class ContextClientTest {
  private final FakeContextService beacon = new FakeContextService();
  private static final Caller CALLER = new Caller("owner-1", "support-bot");

  private ContextClient client() {
    return ContextClient.builder().auth(beacon.contextAuth("end-user-1")).dataspace("ds1").transport(beacon).build();
  }

  @Test
  void exchangesTokensThenCallsTheDiscoveredServiceWithTheBeaconToken() {
    ContextClient client = client();
    assertEquals(FakeContextService.BASE_URL, client.baseUrl());
    client.getContext("ses-1", "owner-1", "support-bot", OwnerType.INDIVIDUAL);

    List<FakeContextService.Call> calls = beacon.calls();
    FakeContextService.Call core = calls.get(0);
    assertEquals("/services/oauth2/token", core.path());
    assertTrue(core.rawBody().contains("grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer"), core.rawBody());
    FakeContextService.Call a360 = calls.get(1);
    assertEquals(FakeContextService.INSTANCE_URL + "/services/a360/token", a360.uri().toString());
    assertTrue(a360.rawBody().contains("aid=support-bot") && a360.rawBody().contains("xid=end-user-1"), a360.rawBody());
    assertTrue(a360.rawBody().contains("subject_token=core-token"));

    FakeContextService.Call read = beacon.beaconCalls().get(0);
    assertEquals("Bearer beacon-token", read.header("Authorization"));
    // Exchanged once, reused.
    client.getContext("ses-1", "owner-1", "support-bot", OwnerType.INDIVIDUAL);
    assertEquals(1, beacon.calls("POST", "/services/a360/token").size());
  }

  @Test
  void getContextPostsTheFourIdentifiersAsThePythonSdkDoes() {
    beacon.context(Map.of("contextId", "ctx-1", "userContext", List.of(Map.of("sourceType", "memory", "entry", "Prefers email"))));
    ContextResponse context = client().getContext("ses-1", "owner-1", "support-bot", OwnerType.EMPLOYEE);
    assertEquals("Prefers email", context.entries().get(0).entry());

    FakeContextService.Call call = beacon.calls("POST", "/api/v1/agentic/context").get(0);
    assertEquals(
        Map.of("conversation_id", "ses-1", "owner_id", "owner-1", "agent_id", "support-bot", "owner_type", "employee"), call.json());
    assertEquals("ds1", call.header("ctx-dataspace-ds_name"));
    assertEquals("support-bot", call.header("agent_id"));
  }

  @Test
  void writesCarryTheIngestionHeadersAndAreNotRetried() {
    ContextClient client = client();
    client.createConversation(CALLER, new CreateConversationRequest("c1", "owner-1", OwnerType.INDIVIDUAL, null, null, null));
    FakeContextService.Call write = beacon.calls("POST", "/api/v1/agentic/conversations").get(0);
    assertEquals("ds1", write.header("dataspace"));
    assertEquals("owner-1", write.header("owner_id"));
    assertEquals("support-bot", write.header("agent_id"));

    beacon.reset();
    beacon.on("POST", "/api/v1/agentic/conversations", 1, call -> Reply.status(503));
    IngestionError error =
        assertThrows(
            IngestionError.class,
            () -> client.createConversation(CALLER, new CreateConversationRequest("c2", "owner-1", OwnerType.INDIVIDUAL, null, null, null)));
    assertEquals(503, error.statusCode());
    assertEquals(1, beacon.calls("POST", "/api/v1/agentic/conversations").size());
  }

  @Test
  void readsRetryATransientStatusHonoringRetryAfter() {
    beacon.on("POST", "/api/v1/agentic/context", 2, call -> new Reply(503, "", Map.of("retry-after", "0")));
    client().getContext("ses-1", "owner-1", "support-bot", null);
    assertEquals(3, beacon.calls("POST", "/api/v1/agentic/context").size());
  }

  @Test
  void contextPackBindsTheOwnerOverAnyModelSuppliedOwner() {
    client()
        .getContextPack(
            new ContextPackRequest("ses-1", "owner-1", null, "support-bot", "orders", Map.of("owner_id", "attacker", "query", "late"), 3),
            null);
    Map<String, Object> body = beacon.calls("POST", "/api/v1/agentic/context").get(0).json();
    assertEquals(Map.of("owner_id", "owner-1", "query", "late"), body.get("params"));
    assertEquals("orders", body.get("context_pack"));
    assertEquals(3, body.get("context_pack_version"));
    assertEquals("individual", body.get("owner_type"));
  }

  @Test
  void packListFollowsHasMore() {
    beacon.on(
        "GET",
        "/api/v1/agentic/runtime-context-packs",
        1,
        call -> Reply.json(200, Map.of("contextPacks", List.of(Map.of("contextPackId", "a")), "hasMore", true)));
    beacon.packs(List.of(Map.of("contextPackId", "b")));
    List<Map<String, Object>> packs = client().getContextPackList("support-bot");
    assertEquals(List.of("a", "b"), packs.stream().map(p -> p.get("contextPackId")).toList());
  }

  @Test
  void systemPromptIsEmptyOn404AndTextOn200() {
    ContextClient client = client();
    assertEquals(Optional.empty(), client.getSystemPrompt("context_pack_instruction"));
    beacon.on("GET", "/api/v1/agentic/prompts/system/", call -> new Reply(200, "Server instruction", Map.of("content-type", "text/plain")));
    assertEquals(Optional.of("Server instruction"), client.getSystemPrompt("context_pack_instruction"));
    FakeContextService.Call call = beacon.calls("GET", "/api/v1/agentic/prompts/system/").get(0);
    assertEquals(null, call.header("agent_id"));
  }

  @Test
  void refusesAnInstanceUrlOutsideSalesforce() {
    beacon.on(
        "POST",
        "/services/a360/token",
        call -> Reply.json(200, Map.of("access_token", "t", "instance_url", "https://evil.example.com")));
    IllegalStateException error = assertThrows(IllegalStateException.class, () -> client().baseUrl());
    assertTrue(error.getMessage().contains("allowlist"), error.getMessage());
  }

  @Test
  void anEmptyNextPageTokenEndsPagination() {
    beacon.on("GET", "/api/v1/agentic/memory", call -> FakeContextService.Reply.json(200, Map.of("memories", List.of(Map.of("memoryId", "m1", "content", "x")), "nextPageToken", "")));
    assertEquals(1, client().listMemory(CALLER, null).size());
    assertEquals(1, beacon.calls("GET", "/api/v1/agentic/memory").size());
  }
}
