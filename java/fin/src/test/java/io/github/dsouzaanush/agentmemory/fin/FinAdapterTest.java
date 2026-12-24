// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

package io.github.dsouzaanush.agentmemory.fin;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

import io.github.dsouzaanush.agentmemory.AceRecord;
import io.github.dsouzaanush.agentmemory.AdapterOptions;
import io.github.dsouzaanush.agentmemory.CallOptions;
import io.github.dsouzaanush.agentmemory.ContextMode;
import io.github.dsouzaanush.agentmemory.Entries;
import io.github.dsouzaanush.agentmemory.FakeContextService;
import io.github.dsouzaanush.agentmemory.FakeContextService.Call;
import io.github.dsouzaanush.agentmemory.FakeContextService.Reply;
import io.github.dsouzaanush.agentmemory.Fixtures;
import io.github.dsouzaanush.agentmemory.Json;
import io.github.dsouzaanush.agentmemory.ParityTest;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import javax.crypto.Mac;
import javax.crypto.spec.SecretKeySpec;
import org.junit.jupiter.api.Test;

class FinAdapterTest {
  private static final Map<String, Object> PY = Fixtures.fixture("fin_adapter.json");
  private static final Map<String, Object> CONVERSATION =
      Fixtures.map(Fixtures.map(Fixtures.map(Fixtures.fixture("frameworks/fin_conversation.json").get("payload")).get("data")).get("item"));

  private final FakeContextService beacon = new FakeContextService();

  private FinAdapter.Builder fin() {
    return FinAdapter.builder(AdapterOptions.builder("bot").transport(beacon).build());
  }

  private static Map<String, Object> part(String id, String author, String body, long at, String type) {
    Map<String, Object> p = new LinkedHashMap<>();
    p.put("type", "conversation_part");
    p.put("id", id);
    p.put("part_type", type);
    p.put("body", body);
    p.put("created_at", at);
    p.put("author", Map.of("type", author, "id", author + "-1"));
    return p;
  }

  private static Map<String, Object> part(String id, String author, String body, long at) {
    return part(id, author, body, at, "comment");
  }

  private static Map<String, Object> conversation(List<Map<String, Object>> parts) {
    Map<String, Object> c = new LinkedHashMap<>();
    c.put("type", "conversation");
    c.put("id", "215467");
    c.put("created_at", 1765360000L);
    c.put("source", Map.of("type", "conversation", "body", "<p>Where is my order?</p>", "author", Map.of("type", "user", "id", "u-1")));
    c.put("contacts", Map.of("contacts", new ArrayList<>(List.of(Map.of("type", "contact", "id", "c-1", "external_id", "cust-42")))));
    c.put("conversation_parts", Map.of("conversation_parts", parts));
    return c;
  }

  private static String sign(byte[] raw, String secret) throws Exception {
    Mac mac = Mac.getInstance("HmacSHA1");
    mac.init(new SecretKeySpec(secret.getBytes(StandardCharsets.UTF_8), "HmacSHA1"));
    return "sha1=" + java.util.HexFormat.of().formatHex(mac.doFinal(raw));
  }

  // ── Golden fixture (generated from the Python adapter) ──

  @Test
  void matchesThePythonAdapter() {
    String owner = (String) PY.get("owner_id");
    for (Map<String, Object> c : Fixtures.cases(PY, "cases")) {
      Map<String, Object> conversation = c.get("conversation") == null ? CONVERSATION : Fixtures.map(c.get("conversation"));
      boolean teammates = (Boolean) c.get("include_teammates");
      assertEquals(c.get("items"), FinAdapter.itemsFromConversation(conversation, teammates), (String) c.get("name"));
      FinAdapter adapter =
          FinAdapter.builder(AdapterOptions.builder((String) PY.get("agent_id")).transport(beacon).build()).includeTeammates(teammates).build();
      List<Map<String, Object>> records = new ArrayList<>();
      for (AceRecord r : adapter.snapshot(conversation, owner)) {
        Map<String, Object> m = new LinkedHashMap<>();
        m.put("event_id", r.eventId());
        m.put("session_id", r.sessionId());
        m.put("agent_id", r.agentId());
        m.put("event_type", r.eventType());
        m.put("participant_id", r.participantId());
        m.put("content", r.content());
        m.put("category", r.category());
        m.put("interaction_id", r.interactionId());
        m.put("variable", r.variable());
        m.put("timestamp", Entries.toAceTimestamp(r.timestamp()));
        m.put("lineage", null);
        records.add(m);
      }
      assertEquals(c.get("records"), records, (String) c.get("name"));
      adapter.close();
    }
  }

  @Test
  void partsWithoutAnAuthorOrTypeAreSkipped() {
    Map<String, Object> conversation = Map.of(
        "source", Map.of("body", "<p>no author</p>"),
        "conversation_parts", Map.of("conversation_parts", List.of(
            Map.of("id", "1", "body", "<p>no type</p>", "author", Map.of("type", "user")),
            Map.of("id", "2", "part_type", "comment", "body", "<p>no author type</p>", "author", Map.of()),
            Map.of("id", "3", "part_type", "comment", "body", "<p>Hi</p>", "author", Map.of("type", "user"), "created_at", 1700000000))));
    List<Map<String, Object>> items = FinAdapter.itemsFromConversation(conversation);
    assertEquals(List.of("3"), items.stream().map(i -> i.get("id")).toList());
  }

  @Test
  void plainTextMatchesPython() {
    for (Map<String, Object> c : Fixtures.cases(PY, "plain_text")) {
      assertEquals(c.get("text"), FinAdapter.plainText((String) c.get("body")), (String) c.get("body"));
    }
  }

  @Test
  void customerIdMatchesPython() {
    for (Map<String, Object> c : Fixtures.cases(PY, "customer_id")) {
      assertEquals(c.get("customer_id"), FinAdapter.customerId(Fixtures.map(c.get("conversation"))));
    }
  }

  @Test
  void lookupTextMatchesPython() {
    for (Map<String, Object> c : Fixtures.cases(PY, "lookups")) {
      assertEquals(c.get("arguments"), FinAdapter.lookupText(c.get("lookup")));
      assertEquals(c.get("output"), FinAdapter.lookupText(c.get("answer")));
    }
  }

  @Test
  void lookupTextWritesFloatsAsPythonDoes() {
    Map<String, Object> lookup = new LinkedHashMap<>();
    lookup.put("big", 1e16);
    lookup.put("small", 0.00001);
    lookup.put("plain", 2.5);
    assertEquals("{\"big\": 1e+16, \"small\": 1e-05, \"plain\": 2.5}", FinAdapter.lookupText(lookup));
  }

  // ── Behavior (Python's tests/test_adapter.py) ──

  @Test
  void contextForTheDataConnector() {
    beacon.context(Map.of("userContext", List.of(Map.of("sourceType", "ProfileFact", "entry", "Orders oat milk weekly"))));
    FinAdapter adapter = fin().build();
    adapter.setContextMode(ContextMode.MANUAL);
    CallOptions call = CallOptions.of(beacon.contextAuth("cust-42"));

    Map<String, Object> answer = adapter.context(215467, call, null, null);
    assertEquals("ok", answer.get("status"));
    assertTrue(((String) answer.get("context")).contains("Orders oat milk weekly"));
    assertTrue(beacon.calls("POST", "/api/v1/agentic/conversations").stream().anyMatch(c -> c.rawBody().contains("intercom-215467")));
    beacon.context(Map.of("userContext", List.of()));
    assertEquals(Map.of("status", "no_context"), adapter.context(215467, call, null, null));
    adapter.close();
  }

  @Test
  void contextPackBindsTheOwnerFromAuth() {
    Map<String, Object> pack = Map.of("contextPackId", "Order_and_Delivery", "entries", List.of(Map.of("order", "A1", "status", "shipped")));
    beacon.pack(c -> Reply.json(200, pack));
    FinAdapter adapter = fin().build();
    Map<String, Object> answer = adapter.context("77", CallOptions.of(beacon.contextAuth("cust-7")), "Order_and_Delivery", Map.of("order_id", "A1"));
    adapter.close();
    assertEquals(Map.of("status", "ok", "context", pack), answer);
    Call read = beacon.calls("POST", "/api/v1/agentic/context").stream().filter(c -> c.json().containsKey("context_pack")).findFirst().orElseThrow();
    Map<String, Object> body = read.json();
    assertEquals("Order_and_Delivery", body.get("context_pack"));
    assertTrue(read.rawBody().contains("intercom-77") && read.rawBody().contains("cust-7"), read.rawBody());
    assertEquals("A1", ((Map<?, ?>) body.get("params")).get("order_id"));
  }

  @Test
  void eachLookupIsSavedAsFinsToolCall() {
    beacon.context(Map.of("userContext", List.of(Map.of("sourceType", "ProfileFact", "entry", "Orders oat milk weekly"))));
    beacon.pack(c -> Reply.json(200, Map.of("contextPackId", "Order_and_Delivery", "entries", List.of(Map.of("order", "A1")))));
    FinAdapter adapter = fin().build();
    CallOptions call = CallOptions.of(beacon.contextAuth("cust-42"));
    adapter.context(215467, call, null, null);
    adapter.context(215467, call, "Order_and_Delivery", Map.of("order_id", "A1"));
    adapter.close();
    List<Map<String, Object>> entries = beacon.entries();
    assertEquals(List.of("tool_call", "tool_result", "tool_call", "tool_result"), entries.stream().map(e -> e.get("type")).toList());
    assertTrue(entries.stream().allMatch(e -> "Trace".equals(e.get("category"))));
    assertTrue(Json.write(entries.get(0).get("variable")).contains(FinAdapter.LOOKUP_TOOL));
    assertTrue(Json.write(entries.get(1).get("variable")).contains("Orders oat milk weekly"));
    assertTrue(Json.write(entries.get(2).get("variable")).contains("Order_and_Delivery"));
    assertTrue(Json.write(entries.get(3).get("variable")).contains("A1"));
    assertEquals(FinAdapter.LOOKUP_TOOL, ((Map<?, ?>) entries.get(1).get("variable")).get("Name"));
  }

  @Test
  void lookupRecordingIsOptionalAndNeverBreaksTheAnswer() {
    beacon.context(Map.of("userContext", List.of(Map.of("sourceType", "ProfileFact", "entry", "Orders oat milk weekly"))));
    FinAdapter quiet = fin().recordLookups(false).build();
    assertEquals("ok", quiet.context(1, CallOptions.of(beacon.contextAuth("cust-42")), null, null).get("status"));
    quiet.close();
    assertEquals(List.of(), beacon.entries());
    beacon.on("POST", "/api/v1/agentic/conversations/intercom-2/entries", c -> Reply.status(500));
    FinAdapter loud = fin().build();
    assertEquals("ok", loud.context(2, CallOptions.of(beacon.contextAuth("cust-42")), null, null).get("status"));
    loud.close();
  }

  @Test
  void repeatedWebhooksPostEachMessageOnce() {
    FinAdapter adapter = fin().build();
    CallOptions call = CallOptions.of(beacon.contextAuth("cust-42"));
    List<Map<String, Object>> firstParts =
        List.of(part("p1", "bot", "<p>It shipped &amp; arrives Friday.</p>", 1765360010), part("p2", "admin", "Customer is VIP", 1765360020, "note"));
    List<Map<String, Object>> laterParts = new ArrayList<>(firstParts);
    laterParts.add(part("p3", "user", "Thanks!", 1765360030));
    laterParts.add(part("p4", "admin", "Happy to help.", 1765360040));
    laterParts.add(part("p5", "bot", "", 1765360050));

    assertEquals(2, adapter.pushConversation(conversation(firstParts), call));
    assertEquals(0, adapter.pushConversation(conversation(firstParts), call));
    assertEquals(2, adapter.pushConversation(conversation(laterParts), call));
    adapter.close();

    List<Map<String, Object>> entries = beacon.entries();
    assertEquals(
        List.of(
            List.of("user_message", "Where is my order?"),
            List.of("agent_response", "It shipped & arrives Friday."),
            List.of("user_message", "Thanks!"),
            List.of("agent_response", "Happy to help.")),
        entries.stream().map(e -> List.of(e.get("type"), e.get("content"))).toList());
    assertEquals("cust-42", entries.get(0).get("participantId"));
    assertFalse(Json.write(entries).contains("Customer is VIP"));
  }

  @Test
  void aSharedStoreAndTeammatesOff() {
    Set<String> saved = new HashSet<>();
    SavedParts store =
        new SavedParts() {
          @Override
          public List<String> unsent(String sessionId, List<String> ids) {
            return ids.stream().filter(i -> !saved.contains(sessionId + "/" + i)).toList();
          }

          @Override
          public void add(String sessionId, List<String> ids) {
            ids.forEach(i -> saved.add(sessionId + "/" + i));
          }
        };
    Map<String, Object> convo = conversation(List.of(part("p1", "admin", "A human here.", 1765360010), part("p2", "bot", "Fin here.", 1765360020)));
    FinAdapter one = fin().store(store).includeTeammates(false).build();
    FinAdapter two = fin().store(store).includeTeammates(false).build();
    assertEquals(2, one.pushConversation(convo, CallOptions.of(beacon.contextAuth("cust-42"))));
    assertEquals(0, two.pushConversation(convo, CallOptions.of(beacon.contextAuth("cust-42"))));
    one.close();
    two.close();
    assertEquals(List.of("Where is my order?", "Fin here."), beacon.entries().stream().map(e -> e.get("content")).toList());
  }

  @Test
  void endSessionForgetsTheStoresRecord() {
    FinAdapter adapter = fin().build();
    CallOptions call = CallOptions.of(beacon.contextAuth("cust-42"));
    Map<String, Object> convo = conversation(List.of());
    assertEquals(1, adapter.pushConversation(convo, call));
    adapter.endSession(adapter.sessionIdFor("215467"));
    assertEquals(List.of("source-215467"), adapter.store().unsent("intercom-215467", List.of("source-215467")));
    adapter.close();
  }

  @Test
  void verifySignatureAndCustomerId() throws Exception {
    byte[] raw = "{\"data\": {\"item\": {\"id\": \"1\"}}}".getBytes(StandardCharsets.UTF_8);
    String good = sign(raw, "secret");
    assertTrue(FinAdapter.verifySignature(raw, good, "secret"));
    assertFalse(FinAdapter.verifySignature(raw, good, "other"));
    assertFalse(FinAdapter.verifySignature("{} ".getBytes(StandardCharsets.UTF_8), good, "secret"));
    assertFalse(FinAdapter.verifySignature(raw, "", "secret"));
    assertFalse(FinAdapter.verifySignature(raw, good, ""));
    assertEquals("cust-42", FinAdapter.customerId(conversation(List.of())));
    Map<String, Object> two = conversation(List.of());
    @SuppressWarnings("unchecked")
    List<Object> contacts = (List<Object>) Fixtures.map(two.get("contacts")).get("contacts");
    contacts.add(Map.of("type", "contact", "id", "c-2", "external_id", "x"));
    assertNull(FinAdapter.customerId(two));
  }

  @Test
  void fetchConversationAsksForPlaintext() {
    FakeContextService intercom = new FakeContextService().on("GET", "/conversations/", c -> Reply.json(200, conversation(List.of())));
    FinAdapter adapter = fin().client(intercom).build();
    assertEquals("215467", adapter.fetchConversation("215467", "ic-token").get("id"));
    Call request = intercom.calls().get(0);
    assertEquals("https://api.intercom.io/conversations/215467?display_as=plaintext", request.uri().toString());
    assertEquals("Bearer ic-token", request.header("authorization"));
    assertEquals("2.14", request.header("intercom-version"));
    assertThrows(IllegalArgumentException.class, () -> adapter.fetchConversation("1", ""));
    FinAdapter failing = fin().client(new FakeContextService().on("GET", "/conversations/", c -> Reply.status(404))).build();
    assertTrue(assertThrows(IllegalStateException.class, () -> failing.fetchConversation("1", "t")).getMessage().contains("HTTP 404"));
    adapter.close();
    failing.close();
  }

  @Test
  void itemsAreOrderedAndTextIsPlain() {
    assertEquals("Hi\nthere <3", FinAdapter.plainText("<p>Hi<br>there &lt;3</p>"));
    List<Map<String, Object>> items = FinAdapter.itemsFromConversation(conversation(List.of(part("p1", "bot", "Same second", 1765360000))));
    assertEquals(List.of("source-215467", "p1"), items.stream().map(i -> i.get("id")).toList());
    assertTrue(((String) items.get(0).get("timestamp")).compareTo((String) items.get(1).get("timestamp")) < 0);
  }

  @Test
  void partsWithoutCreatedAtAreNotDated1970() {
    Map<String, Object> convo = conversation(List.of(part("p1", "bot", "Shipped.", 1765360010)));
    convo.remove("created_at");
    List<Map<String, Object>> items = FinAdapter.itemsFromConversation(convo);
    assertEquals(List.of("Where is my order?", "Shipped."), items.stream().map(i -> i.get("content")).toList());
    assertTrue(((String) items.get(0).get("timestamp")).compareTo((String) items.get(1).get("timestamp")) < 0);
    assertFalse(((String) items.get(0).get("timestamp")).startsWith("1970"));
    Map<String, Object> bare = conversation(List.of());
    bare.remove("created_at");
    assertFalse(((String) FinAdapter.itemsFromConversation(bare).get(0).get("timestamp")).startsWith("1970"));
  }

  @Test
  void aMissingConversationIdOrAuthThrows() {
    FinAdapter adapter = fin().build();
    assertThrows(IllegalArgumentException.class, () -> adapter.sessionIdFor(""));
    assertThrows(IllegalArgumentException.class, () -> adapter.pushConversation(conversation(List.of()), CallOptions.of(null)));
    adapter.close();
  }

  @Test
  void parity() {
    assertEquals(List.of(), ParityTest.check("agentic_context_fin"));
  }
}
