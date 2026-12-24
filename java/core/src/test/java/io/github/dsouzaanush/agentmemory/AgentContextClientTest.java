// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

package io.github.dsouzaanush.agentmemory;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

import io.github.dsouzaanush.agentmemory.AgentContextClient.AuthOptions;
import io.github.dsouzaanush.agentmemory.AgentContextClient.MessageOptions;
import io.github.dsouzaanush.agentmemory.FakeContextService.Call;
import io.github.dsouzaanush.agentmemory.FakeContextService.Reply;
import io.github.dsouzaanush.agentmemory.ToolSpecs.ToolSpec;
import java.time.Duration;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;

/**
 * Port of tests/test_ace_sdk_client.py (and typescript/test/ace-sdk-client.test.ts),
 * checked on the wire against the fake Context Service.
 */
class AgentContextClientTest {
  private static final String PACK_ID = "ActiveHealthPlanCoverageV2";
  private static final Map<String, Object> PACK =
      Map.of(
          "contextPackId", PACK_ID,
          "description", "Coverage",
          "dataNeeds", List.of(Map.of("name", "Plan", "description", "The plan", "parameters", List.of(Map.of("name", "planId")))));
  private static final Map<String, Object> CONTEXT = Map.of("userContext", List.of(Map.of("sourceType", "ProfileFact", "entry", "Gold tier")));

  private final FakeContextService beacon = new FakeContextService().context(CONTEXT).packs(List.of(PACK));
  private AgentContextClient ace = AgentContextClient.builder().transport(beacon).build();

  @AfterEach
  void reset() {
    ace.reset();
  }

  private ContextAuth alice() {
    return beacon.contextAuth("alice");
  }

  private AuthOptions asAlice() {
    return AuthOptions.of(alice());
  }

  private UserContextAuth userAuth() {
    return UserContextAuth.builder()
        .refreshToken("rt")
        .consumerKey("consumer-key")
        .loginUrl(FakeContextService.LOGIN_HOST)
        .aid("support-bot")
        .transport(beacon)
        .build();
  }

  private List<Call> packReads() {
    return beacon.calls("POST", "/api/v1/agentic/context").stream().filter(c -> c.json().containsKey("context_pack")).toList();
  }

  private static Map<String, Object> map(Object value) {
    return Fixtures.map(value);
  }

  @Test
  void methodsRequireAuthenticate() {
    assertTrue(assertThrows(IllegalStateException.class, ace::allocateSessionId).getMessage().contains("authenticate() first"));
    assertThrows(IllegalStateException.class, () -> ace.getContext("c"));
    assertThrows(IllegalStateException.class, () -> ace.ingest("c", "user", "hi"));
    assertTrue(
        assertThrows(IllegalArgumentException.class, () -> ace.authenticate(new AuthOptions())).getMessage().contains("requires either auth"));
  }

  @Test
  void runsTheOrderedHappyPathOnTheWire() {
    Map<String, Object> auth = ace.authenticate(asAlice());
    assertEquals(true, auth.get("ok"));
    assertEquals("support-bot", auth.get("agent_id"));
    assertEquals("alice", auth.get("owner_id"));
    assertEquals("individual", auth.get("owner_type"));
    assertEquals("ContextAuth", auth.get("auth_class"));
    assertEquals(FakeContextService.BASE_URL, auth.get("base_url"));

    Map<String, Object> ids = ace.allocateSessionId();
    String cid = (String) ids.get("conversation_id");
    assertTrue(cid.matches("ses-[0-9a-f]{12}"), cid);
    assertEquals(cid, ids.get("session_id"));

    Map<String, Object> seed = ace.getInitialContext(cid);
    assertEquals(List.of(PACK_ID), seed.get("pack_ids"));
    assertEquals(CONTEXT, seed.get("context"));
    assertEquals(
        "[Available context packs]\n"
            + "{\"ActiveHealthPlanCoverageV2\": {\"description\": \"Coverage\", \"dataNeeds\": [{\"name\": \"Plan\", "
            + "\"dataNeedDescription\": \"The plan\", \"parameters\": [{\"name\": \"planId\"}]}]}}",
        seed.get("pack_catalog_text"));
    String suffix = (String) seed.get("system_prompt_suffix");
    assertTrue(suffix.startsWith(ToolSpecs.CONTEXT_PACK_INSTRUCTION));
    assertTrue(suffix.endsWith(AgentContextClient.CONTEXT_GUIDANCE));

    Map<String, Object> opened = ace.openConversation(cid, "t");
    assertEquals(true, opened.get("bound"));
    Map<String, Object> created = beacon.calls("POST", "/api/v1/agentic/conversations").get(0).json();
    assertEquals(cid, created.get("conversationId"));
    assertEquals("t", created.get("name"));

    Map<String, Object> user = ace.ingest(cid, "user", "hi");
    assertEquals("user_message", user.get("event_type"));
    Map<String, Object> pack = ace.getContextPack(cid, PACK_ID, Map.of("query", "coverage"), null);
    assertEquals("ok", pack.get("status"));
    assertEquals(Map.of("query", "coverage"), pack.get("params"));
    Map<String, Object> agent = ace.ingest(cid, "assistant", "hello");
    assertEquals(user.get("interaction_id"), agent.get("interaction_id"));
    ace.flush();

    List<List<Object>> entries = new ArrayList<>();
    for (Map<String, Object> e : beacon.entries()) entries.add(List.of(e.get("type"), e.get("participantId"), e.get("interactionId")));
    assertEquals(
        List.of(List.of("user_message", "alice", user.get("interaction_id")), List.of("agent_response", "support-bot", user.get("interaction_id"))),
        entries);
  }

  @Test
  void startConversationSeedsOnceAndRebindsWithTheCachedSeed() {
    Map<String, Object> first = ace.startConversation("ses-1", asAlice(), "Support", "ses");
    assertEquals(false, first.get("already_open"));
    assertEquals(CONTEXT, first.get("context"));
    assertEquals(List.of(PACK_ID), first.get("pack_ids"));
    Map<String, Object> again = ace.startConversation("ses-1");
    assertEquals(true, again.get("already_open"));
    assertEquals(CONTEXT, again.get("context"));
    assertEquals(first.get("system_prompt_suffix"), again.get("system_prompt_suffix"));
    assertEquals(1, beacon.calls("POST", "/api/v1/agentic/context").size()); // no re-seed
    assertEquals(1, beacon.calls("POST", "/api/v1/agentic/conversations").stream().filter(c -> c.path().equals("/api/v1/agentic/conversations")).count());
    // Bound: model tools may omit conversation_id.
    Map<String, Object> context = ace.callTool("ace_get_context", Map.of());
    assertEquals("ok", context.get("status"));
    assertEquals("ses-1", context.get("conversation_id"));
  }

  @Test
  void startConversationAllocatesAnIdWithThePrefix() {
    String cid = (String) ace.startConversation(null, asAlice(), "", "conv").get("conversation_id");
    assertTrue(cid.matches("conv-[0-9a-f]{12}"), cid);
  }

  @Test
  void anotherIdentityIsRejectedOnceAuthenticated() {
    ContextAuth alice = alice();
    ace.startConversation("ses-1", AuthOptions.of(alice));
    assertTrue(
        assertThrows(IllegalArgumentException.class, () -> ace.startConversation("ses-2", new AuthOptions().ownerId("bob")))
            .getMessage()
            .contains("ownerId 'bob' does not match the authenticated ownerId 'alice'"));
    assertTrue(
        assertThrows(IllegalArgumentException.class, () -> ace.startConversation("ses-2", AuthOptions.of(beacon.contextAuth("bob"))))
            .getMessage()
            .contains("auth xid 'bob' does not match"));
    assertTrue(
        assertThrows(IllegalArgumentException.class, () -> ace.startConversation("ses-2", AuthOptions.of(userAuth())))
            .getMessage()
            .contains("auth type UserContextAuth does not match the authenticated ContextAuth"));
    // An equal auth object is accepted.
    assertEquals("ses-2", ace.startConversation("ses-2", AuthOptions.of(alice())).get("conversation_id"));
    assertTrue(
        assertThrows(IllegalStateException.class, () -> ace.authenticate(AuthOptions.of(alice))).getMessage().contains("call reset() before authenticate"));
    assertEquals(List.of("ses-1", "ses-2"), ace.reset().get("closed_conversations"));
    assertEquals("bob", ace.authenticate(AuthOptions.of(beacon.contextAuth("bob"))).get("owner_id"));
  }

  @Test
  void aContextAuthOwnsAsItsXidWhateverOwnerIdSays() {
    assertEquals("alice", ace.authenticate(asAlice().ownerId("mallory")).get("owner_id"));
  }

  @Test
  void aUserContextAuthOwnsAsTheSignedInUser() {
    assertTrue(
        assertThrows(IllegalArgumentException.class, () -> ace.authenticate(AuthOptions.of(userAuth()).ownerId("005BOB")))
            .getMessage()
            .contains("doesn't match the signed-in user"));
    Map<String, Object> out = ace.authenticate(AuthOptions.of(userAuth()).ownerId(FakeContextService.USER_ID));
    assertEquals(FakeContextService.USER_ID, out.get("owner_id"));
    assertEquals("employee", out.get("owner_type"));
    assertEquals("UserContextAuth", out.get("auth_class"));
  }

  @Test
  void refreshTokenOptionsBuildAUserContextAuth() {
    Map<String, Object> out =
        ace.authenticate(
            new AuthOptions().agentId("support-bot").consumerKey("consumer-key").loginUrl(FakeContextService.LOGIN_HOST).refreshToken("rt"));
    assertEquals("UserContextAuth", out.get("auth_class"));
    assertEquals(FakeContextService.USER_ID, out.get("owner_id"));
  }

  @ParameterizedTest
  @CsvSource({"user,user_message,alice", "human,user_message,alice", "assistant,agent_response,support-bot", "ai,agent_response,support-bot", "tool,tool_result,support-bot"})
  void mapsRolesToEventTypes(String role, String type, String participant) {
    ace.startConversation("ses-1", asAlice());
    assertEquals(type, ace.ingest(null, role, "x").get("event_type"));
    ace.flush();
    Map<String, Object> entry = beacon.entries().get(0);
    assertEquals(type, entry.get("type"));
    assertEquals(participant, entry.get("participantId"));
    if (type.equals("tool_result")) assertEquals(Map.of("OutputValueText", "x"), entry.get("variable"));
  }

  @Test
  void aTurnGroupsMultiPartAgentRepliesAndAnExplicitIdWins() {
    ace.startConversation("ses-1", asAlice());
    String turn = (String) ace.ingestCustomerMessage("hi").get("interaction_id");
    assertTrue(turn.matches("turn-[0-9a-f]{8}"), turn);
    assertEquals(turn, ace.ingestAgentMessage("one").get("interaction_id"));
    assertEquals(turn, ace.ingestAgentMessage("two").get("interaction_id"));
    Map<String, Object> next = ace.ingestCustomerMessage("again", null, new MessageOptions("e-1", "turn-explicit", Map.of("k", 1)));
    assertEquals("turn-explicit", next.get("interaction_id"));
    assertEquals("e-1", next.get("event_id"));
    assertEquals("turn-explicit", ace.ingestAgentMessage("reply").get("interaction_id"));
  }

  @Test
  void ingestNeedsAnOpenConversation() {
    ace.authenticate(asAlice());
    assertTrue(assertThrows(IllegalStateException.class, () -> ace.ingest("ses-x", "user", "hi")).getMessage().contains("is not open"));
    assertTrue(
        assertThrows(IllegalArgumentException.class, () -> ace.ingest(null, "user", "hi")).getMessage().contains("conversationId is required"));
  }

  @Test
  void openNeedsASeedFirstAndNeitherRunsTwice() {
    ace.authenticate(asAlice());
    assertTrue(
        assertThrows(IllegalStateException.class, () -> ace.openConversation("ses-1"))
            .getMessage()
            .contains("call getInitialContext('ses-1') before openConversation"));
    ace.getInitialContext("ses-1");
    ace.openConversation("ses-1");
    assertThrows(IllegalStateException.class, () -> ace.openConversation("ses-1"));
    assertTrue(assertThrows(IllegalStateException.class, () -> ace.getInitialContext("ses-1")).getMessage().contains("already open; use getContext"));
    assertThrows(IllegalStateException.class, () -> ace.getContextPack("ses-2", PACK_ID));
    assertThrows(IllegalStateException.class, () -> ace.bindConversation("ses-2"));
    assertEquals("ses-1", ace.bindConversation("ses-1").get("conversation_id"));
  }

  @Test
  void aPackOutsideTheCatalogIsRejectedWithoutARequest() {
    ace.startConversation("ses-1", asAlice());
    Map<String, Object> expected = new LinkedHashMap<>();
    expected.put("status", "invalid_pack");
    expected.put("conversation_id", "ses-1");
    expected.put("context_pack_id", "Nope");
    expected.put("valid_pack_ids", List.of(PACK_ID));
    expected.put("message", "'Nope' is not an available context pack. Valid pack ids: " + PACK_ID + ".");
    assertEquals(expected, ace.getContextPack(null, "Nope"));
    assertEquals(0, packReads().size());
  }

  @Test
  void anEmptyCatalogRejectsEveryPack() {
    beacon.packs(List.of());
    ace.startConversation("ses-1", asAlice());
    Map<String, Object> out = ace.getContextPack(null, "Any");
    assertEquals("invalid_pack", out.get("status"));
    assertEquals(List.of(), out.get("valid_pack_ids"));
  }

  @Test
  void aFailedCatalogOrIncludePackListFalseChecksNoIds() {
    beacon.on("GET", "/api/v1/agentic/runtime-context-packs", c -> Reply.status(404));
    Map<String, Object> seeded = ace.startConversation("ses-1", asAlice());
    assertEquals("[Available context packs]\n{}", seeded.get("pack_catalog_text"));
    assertEquals("ok", ace.getContextPack(null, "Any").get("status"));

    Map<String, Object> opted = ace.getInitialContext("ses-2", false);
    assertEquals(List.of(), opted.get("pack_ids"));
    assertEquals(1, beacon.calls("GET", "/api/v1/agentic/runtime-context-packs").size());
  }

  @Test
  void jsonStringParamsAreSentWithBlanksStrippedAndAFailureIsNotReady() {
    beacon.pack(c -> Reply.status(400));
    ace.startConversation("ses-1", asAlice());
    Map<String, Object> out = ace.getContextPack(null, PACK_ID, "{\"planId\": \"P1\", \"blank\": \" \", \"owner_id\": \"mallory\"}", null);
    assertEquals("not_ready", out.get("status"));
    assertEquals("request failed: IngestionError", out.get("detail"));
    assertFalse(out.containsKey("params"));
    // The wire client binds owner_id from the conversation owner, never from params.
    assertEquals(Map.of("planId", "P1", "owner_id", "alice"), packReads().get(0).json().get("params"));
  }

  @Test
  void readsPinToTheCatalogVersionAndStampItOnOk() {
    Map<String, Object> versioned = new HashMap<>(PACK);
    versioned.put("version", 3);
    beacon.packs(List.of(versioned));
    Map<String, Object> seed = ace.startConversation("ses-1", asAlice());
    assertEquals(3, map(map(seed.get("pack_catalog")).get(PACK_ID)).get("version"));
    Map<String, Object> out = ace.getContextPack(null, PACK_ID);
    assertEquals(3, out.get("context_pack_version"));
    assertEquals(3, packReads().get(0).json().get("context_pack_version"));
    // An older model-supplied version loses to the known one; a newer one wins.
    assertEquals(3, ace.getContextPack(null, PACK_ID, null, "1").get("context_pack_version"));
    assertEquals(5, ace.getContextPack(null, PACK_ID, null, 5).get("context_pack_version"));
  }

  @Test
  void aVersionMismatchIsVersionExpiredAndPinsTheNextRead() {
    Map<String, Object> versioned = new HashMap<>(PACK);
    versioned.put("version", 3);
    beacon.packs(List.of(versioned));
    beacon.pack(c -> Reply.json(200, Map.of("userContext", List.of(Map.of("sourceType", "contextPack", "entry", "name: " + PACK_ID + "\nversion: 4")))));
    ace.startConversation("ses-1", asAlice());
    Map<String, Object> out = ace.getContextPack(null, PACK_ID);
    assertEquals("version_expired", out.get("status"));
    assertEquals(3, out.get("requested_version"));
    assertEquals(4, out.get("latest_version"));
    assertTrue(((String) out.get("message")).contains("ace_get_context_pack"));
    // The catalog text and the reconnect seed show the new version.
    Map<String, Object> seed = ace.startConversation("ses-1");
    assertTrue(((String) seed.get("pack_catalog_text")).contains("\"version\": 4"));
    assertEquals(4, map(map(seed.get("pack_catalog")).get(PACK_ID)).get("version"));
    // The model tool forwards context_pack_version; the client already knows 4, so 4 is sent.
    Map<String, Object> retry = ace.callTool("ace_get_context_pack", Map.of("context_pack_id", PACK_ID, "context_pack_version", 2));
    assertEquals(4, retry.get("requested_version"));
  }

  @Test
  void a404IsPackRemovedAndThePackIsNotSentAgain() {
    beacon.pack(c -> Reply.status(404));
    ace.startConversation("ses-1", asAlice());
    Map<String, Object> out = ace.getContextPack(null, PACK_ID);
    assertEquals("pack_removed", out.get("status"));
    assertEquals("ses-1", out.get("conversation_id"));
    assertEquals(List.of(), out.get("valid_pack_ids"));
    assertEquals("pack_removed", ace.getContextPack(null, PACK_ID).get("status"));
    assertEquals(1, packReads().size());
    assertEquals(List.of(), ace.startConversation("ses-1").get("pack_ids"));
  }

  @Test
  void pastTheTtlTheCatalogIsRefetched() {
    ace = AgentContextClient.builder().transport(beacon).contextPackCatalogTtl(Duration.ZERO).build();
    Map<String, Object> v1 = new HashMap<>(PACK);
    v1.put("version", 1);
    beacon.packs(List.of(v1, Map.of("contextPackId", "Other", "description", "o", "version", 1)));
    ace.startConversation("ses-1", asAlice());
    beacon.packs(List.of(Map.of("contextPackId", "Other", "description", "o", "version", 2)));
    Map<String, Object> out = ace.getContextPack(null, PACK_ID);
    assertEquals("pack_removed", out.get("status"));
    assertEquals(List.of("Other"), out.get("valid_pack_ids"));
    Map<String, Object> seed = ace.startConversation("ses-1");
    assertEquals(List.of("Other"), seed.get("pack_ids"));
    assertTrue(((String) seed.get("pack_catalog_text")).contains("Republished (version 1 -> 2)"));
  }

  @Test
  void withoutATtlTheCatalogIsReadOnce() {
    ace.startConversation("ses-1", asAlice());
    ace.getContextPack(null, PACK_ID);
    ace.getContextPack(null, PACK_ID);
    assertEquals(1, beacon.calls("GET", "/api/v1/agentic/runtime-context-packs").size());
  }

  @Test
  void aNegativeTtlIsRejected() {
    assertThrows(IllegalArgumentException.class, () -> AgentContextClient.builder().contextPackCatalogTtl(Duration.ofSeconds(-1)).build());
  }

  @Test
  void getContextAlwaysHitsBeaconAndAnswersNotReadyOnFailure() {
    ace.startConversation("ses-1", asAlice());
    Map<String, Object> ok = ace.getContext();
    assertEquals(Map.of("status", "ok", "conversation_id", "ses-1", "context", CONTEXT), ok);
    beacon.on("POST", "/api/v1/agentic/context", c -> Reply.status(400));
    Map<String, Object> failed = ace.getContext();
    assertEquals("not_ready", failed.get("status"));
    assertEquals("request failed: IngestionError", failed.get("detail"));
    assertEquals(3, beacon.calls("POST", "/api/v1/agentic/context").size());
  }

  @Test
  void hostReadsAreBestEffort() {
    ace.startConversation("ses-1", asAlice());
    assertEquals(1, ace.listConversations().size());
    assertEquals("ses-1", ace.getConversation().orElseThrow().get("conversationId"));
    beacon.on("GET", "/api/v1/agentic/conversations", c -> Reply.status(400));
    assertEquals(List.of(), ace.listConversations());
    assertTrue(ace.getConversation("ses-1").isEmpty());
  }

  @Test
  void toolSpecsAreTheTwoModelToolsAsAFreshCopy() {
    List<ToolSpec> specs = ace.toolSpecs();
    assertEquals(List.of("ace_get_context", "ace_get_context_pack"), specs.stream().map(ToolSpec::name).toList());
    assertEquals(List.of("context_pack_id"), specs.get(1).parameters().get("required"));
    map(specs.get(1).parameters().get("properties")).clear();
    assertNotEquals(Map.of(), map(ace.toolSpecs().get(1).parameters().get("properties")));
    String json = Json.write(specs).toLowerCase(java.util.Locale.ROOT);
    assertFalse(json.contains("owner_id") || json.contains("agent_id"), json);
    assertEquals("ace-mid-turn-tools", AgentContextClient.toolSkillName());
  }

  @Test
  void callToolNormalizesGatewayKeysStripsIdentityKeysAndValidatesRequiredArgs() {
    ace.startConversation("ses-1", asAlice());
    Map<String, Object> out = ace.callTool("ace_get_context_pack", Map.of("packId", PACK_ID, "ownerId", "mallory", "params", Map.of("planId", "P1")));
    assertEquals("ok", out.get("status"));
    assertEquals("ses-1", out.get("conversation_id"));
    assertEquals(PACK_ID, out.get("context_pack_id"));
    Map<String, Object> sent = packReads().get(0).json();
    assertEquals("alice", sent.get("owner_id"));
    assertEquals(Map.of("planId", "P1", "owner_id", "alice"), sent.get("params"));
    assertTrue(
        assertThrows(IllegalArgumentException.class, () -> ace.callTool("ace_get_context_pack", Map.of()))
            .getMessage()
            .contains("missing required argument 'context_pack_id'"));
    assertTrue(assertThrows(IllegalArgumentException.class, () -> ace.callTool("start_conversation", Map.of())).getMessage().contains("unknown model tool"));
  }

  @Test
  void gatewayKeysPreferSnakeCase() {
    assertEquals(
        Map.of("conversation_id", "snake"),
        AgentContextClient.normalizeGatewayKeys(Map.of("conversation_id", "snake", "conversationId", "camel")));
    assertEquals(Map.of("context_pack_id", "p"), AgentContextClient.normalizeGatewayKeys(Map.of("contextPackId", "p")));
  }

  @Test
  void resetDrainsDeliveriesAndForgetsTheIdentity() {
    ace.startConversation("ses-1", asAlice());
    ace.ingestCustomerMessage("hi");
    assertEquals(Map.of("ok", true, "closed_conversations", List.of("ses-1")), ace.reset());
    assertEquals(1, beacon.entries().size());
    assertThrows(IllegalStateException.class, ace::allocateSessionId);
  }
}
