// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

package io.github.dsouzaanush.agentmemory;

import static org.junit.jupiter.api.Assertions.assertEquals;

import com.fasterxml.jackson.databind.JavaType;
import com.fasterxml.jackson.databind.introspect.BeanPropertyDefinition;
import io.github.dsouzaanush.agentmemory.api.AddEntriesRequest;
import io.github.dsouzaanush.agentmemory.api.AddParticipantsRequest;
import io.github.dsouzaanush.agentmemory.api.Channel;
import io.github.dsouzaanush.agentmemory.api.ContextEntry;
import io.github.dsouzaanush.agentmemory.api.ContextPackPage;
import io.github.dsouzaanush.agentmemory.api.ContextPackRequest;
import io.github.dsouzaanush.agentmemory.api.ContextResponse;
import io.github.dsouzaanush.agentmemory.api.CreateConversationRequest;
import io.github.dsouzaanush.agentmemory.api.CreateSessionRequest;
import io.github.dsouzaanush.agentmemory.api.Entry;
import io.github.dsouzaanush.agentmemory.api.LifecycleResult;
import io.github.dsouzaanush.agentmemory.api.MemoryEntry;
import io.github.dsouzaanush.agentmemory.api.MemoryPage;
import io.github.dsouzaanush.agentmemory.api.MemoryWrite;
import io.github.dsouzaanush.agentmemory.api.MemoryWriteRequest;
import io.github.dsouzaanush.agentmemory.api.MemoryWriteResponse;
import io.github.dsouzaanush.agentmemory.api.OwnerType;
import io.github.dsouzaanush.agentmemory.api.SessionList;
import io.github.dsouzaanush.agentmemory.api.SessionParticipant;
import io.github.dsouzaanush.agentmemory.api.SessionSummary;
import java.nio.file.Files;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.TreeSet;
import java.util.function.Consumer;
import org.junit.jupiter.api.Test;

/**
 * Drift check against the OpenAPI spec the TypeScript client is generated
 * from (typescript/spec/openapi.yaml). The Java client is handwritten (no
 * generator has a Java target that fits; see java/README.md), so this test is
 * what keeps it in step: every operation is either called the way the spec
 * says or listed with the reason it isn't, and every wire model carries
 * exactly the spec's fields, plus the documented extensions below.
 */
class SpecConformanceTest {
  private static final Caller CALLER = new Caller("owner-1", "support-bot");

  private static final String CLI_ONLY = "called by the sf ace CLI, not by the Python SDK";
  private static final String AGENT_SETUP = "agent registration is a setup task (sf CLI / Setup), not in the Python SDK";
  private static final String MEMORY_SETUP = "memory category and prompt configuration is a setup task (sf CLI / Setup), not in the Python SDK";

  /** Operations the Java client sends differently from the spec, or not at all, and why. */
  private static final Map<String, String> NOT_AS_SPECIFIED =
      Map.ofEntries(
          Map.entry(
              "getContext",
              "the published GET form; the Java client reads context with POST and no context_pack (getContextPack's base read), as the Python reference SDK does"),
          Map.entry("updateConversation", CLI_ONLY),
          Map.entry("deleteConversation", CLI_ONLY),
          Map.entry("getMemory", CLI_ONLY),
          Map.entry("listAgents", AGENT_SETUP),
          Map.entry("createAgent", AGENT_SETUP),
          Map.entry("getAgent", AGENT_SETUP),
          Map.entry("deleteAgent", AGENT_SETUP),
          Map.entry("listMemoryCategories", MEMORY_SETUP),
          Map.entry("createMemoryCategory", MEMORY_SETUP),
          Map.entry("getMemoryCategory", MEMORY_SETUP),
          Map.entry("updateMemoryCategory", MEMORY_SETUP),
          Map.entry("deleteMemoryCategory", MEMORY_SETUP),
          Map.entry("listMemoryPrompts", MEMORY_SETUP),
          Map.entry("createMemoryPrompt", MEMORY_SETUP),
          Map.entry("getMemoryPrompt", MEMORY_SETUP),
          Map.entry("updateMemoryPrompt", MEMORY_SETUP),
          Map.entry("deleteMemoryPrompt", MEMORY_SETUP));

  /** Fields a Java model carries beyond its spec schema ({@code Schema.field}), and why. */
  private static final Map<String, String> EXTENSIONS =
      Map.of(
          "Entry.contentType", "sent by every SDK (Python's Record.content_type); the service accepts it but the spec doesn't publish it",
          "SessionParticipant.variable", "the agent participant's AiAgent* label; accepted live, published only on create-session");

  @Test
  @SuppressWarnings("unchecked")
  void everyOperationIsCalledAsSpecifiedOrListed() throws Exception {
    Map<String, Object> spec = yaml();
    Map<String, String> expected = new LinkedHashMap<>();
    Map<String, Object> paths = Fixtures.map(spec.get("paths"));
    for (Map.Entry<String, Object> path : paths.entrySet()) {
      for (Map.Entry<String, Object> op : Fixtures.map(path.getValue()).entrySet()) {
        if (!Set.of("get", "post", "put", "patch", "delete").contains(op.getKey())) continue;
        String id = (String) Fixtures.map(op.getValue()).get("operationId");
        expected.put(id, op.getKey().toUpperCase() + " " + path.getKey());
      }
    }
    Map<String, Consumer<ContextClient>> calls = new LinkedHashMap<>();
    CreateConversationRequest conversation = new CreateConversationRequest("c1", "owner-1", OwnerType.INDIVIDUAL, null, null, null);
    calls.put("createConversation", c -> c.createConversation(CALLER, conversation));
    calls.put("listConversations", c -> c.listConversations(CALLER, ListFilters.none()));
    calls.put("getConversation", c -> c.getConversation("c1", CALLER, "all", null, null, null, null));
    calls.put("listSessions", c -> c.listSessions("c1", CALLER, ListFilters.none()));
    calls.put("createSession", c -> c.createSession(CALLER, "c1", new CreateSessionRequest("c1", "owner-1", OwnerType.INDIVIDUAL, List.of(), null)));
    calls.put("addParticipants", c -> c.addParticipants(CALLER, "c1", "s1", List.of()));
    calls.put("addEntries", c -> c.addEntries(CALLER, "c1", new AddEntriesRequest("c1", "owner-1", List.of())));
    calls.put("closeSession", c -> c.closeSession(CALLER, "c1", "s1"));
    calls.put("closeConversation", c -> c.closeConversation(CALLER, "c1"));
    calls.put("getContextPack", c -> c.getContextPack(new ContextPackRequest("c1", "owner-1", null, "support-bot", "orders", Map.of(), null), null));
    calls.put("getSystemPrompt", c -> c.getSystemPrompt("context_pack_instruction"));
    calls.put("listContextPacks", c -> c.getContextPackList("support-bot"));
    calls.put("listMemory", c -> c.listMemory(CALLER, MemoryOptions.defaults()));
    calls.put("writeMemories", c -> c.createMemories(CALLER, List.of("likes tea"), MemoryOptions.defaults()));
    calls.put("deleteMemory", c -> c.deleteMemory(CALLER, List.of("m1"), MemoryOptions.defaults()));

    List<String> gaps = new ArrayList<>();
    for (Map.Entry<String, String> op : expected.entrySet()) {
      String id = op.getKey();
      if (NOT_AS_SPECIFIED.containsKey(id)) continue;
      Consumer<ContextClient> call = calls.get(id);
      if (call == null) {
        gaps.add(id + ": not called by the Java client and not listed in NOT_AS_SPECIFIED");
        continue;
      }
      FakeContextService beacon = new FakeContextService();
      call.accept(ContextClient.builder().token("t").baseUrl(FakeContextService.BASE_URL).transport(beacon).build());
      FakeContextService.Call sent = beacon.beaconCalls().get(0);
      String got = sent.method() + " " + sent.path();
      String[] want = op.getValue().split(" ", 2);
      String pattern = want[1].replaceAll("\\{[^}]+}", "[^/]+");
      if (!sent.method().equals(want[0]) || !sent.path().matches(pattern)) gaps.add(id + ": sent " + got + ", spec " + op.getValue());
    }
    for (String id : calls.keySet()) {
      if (!expected.containsKey(id)) gaps.add(id + ": stale (no such operation in the spec)");
    }
    for (String id : NOT_AS_SPECIFIED.keySet()) {
      if (!expected.containsKey(id)) gaps.add(id + ": stale NOT_AS_SPECIFIED entry");
    }
    assertEquals(List.of(), gaps);
  }

  @Test
  void everyWireModelCarriesTheSpecFields() throws Exception {
    Map<String, Object> schemas = Fixtures.map(Fixtures.map(yaml().get("components")).get("schemas"));
    Map<String, Class<?>> models = new LinkedHashMap<>();
    models.put("Channel", Channel.class);
    models.put("CreateConversationRequest", CreateConversationRequest.class);
    models.put("SessionParticipant", SessionParticipant.class);
    models.put("CreateSessionRequest", CreateSessionRequest.class);
    models.put("AddEntriesRequest", AddEntriesRequest.class);
    models.put("Entry", Entry.class);
    models.put("LifecycleResult", LifecycleResult.class);
    models.put("ContextEntry", ContextEntry.class);
    models.put("ContextResponse", ContextResponse.class);
    models.put("ContextPackRequest", ContextPackRequest.class);
    models.put("ContextPackPage", ContextPackPage.class);
    models.put("MemoryEntry", MemoryEntry.class);
    models.put("MemoryPage", MemoryPage.class);
    models.put("MemoryWrite", MemoryWrite.class);
    models.put("MemoryWriteRequest", MemoryWriteRequest.class);
    models.put("MemoryWriteResponse", MemoryWriteResponse.class);
    models.put("SessionSummary", SessionSummary.class);
    models.put("SessionList", SessionList.class);

    List<String> gaps = new ArrayList<>();
    for (Map.Entry<String, Class<?>> model : models.entrySet()) {
      Map<String, Object> schema = Fixtures.map(schemas.get(model.getKey()));
      if (schema == null) {
        gaps.add(model.getKey() + ": no such schema");
        continue;
      }
      Set<String> want = new TreeSet<>(Fixtures.map(schema.getOrDefault("properties", Map.of())).keySet());
      Set<String> got = properties(model.getValue());
      Set<String> missing = new TreeSet<>(want);
      missing.removeAll(got);
      Set<String> extra = new TreeSet<>(got);
      extra.removeAll(want);
      extra.removeIf(field -> EXTENSIONS.containsKey(model.getKey() + "." + field));
      if (!missing.isEmpty()) gaps.add(model.getKey() + ": missing " + missing);
      if (!extra.isEmpty()) gaps.add(model.getKey() + ": not in the spec " + extra);
    }
    // The add-participants body is inline in the spec.
    Set<String> participantsBody = properties(AddParticipantsRequest.class);
    if (!participantsBody.equals(Set.of("participants"))) gaps.add("AddParticipantsRequest: " + participantsBody);
    assertEquals(List.of(), gaps);
  }

  /** The JSON property names Jackson writes for {@code type}. */
  private static Set<String> properties(Class<?> type) {
    JavaType javaType = Json.MAPPER.constructType(type);
    Set<String> names = new TreeSet<>();
    var description = Json.MAPPER.getSerializationConfig().introspect(javaType);
    // An any-getter (unknown fields kept for a round trip) writes its entries, not its own name.
    var anyGetter = description.findAnyGetter();
    for (BeanPropertyDefinition property : description.findProperties()) {
      if (anyGetter != null && property.hasGetter() && property.getGetter().getName().equals(anyGetter.getName())) continue;
      if (property.hasGetter() || property.hasField()) names.add(property.getName());
    }
    return names;
  }

  private static Map<String, Object> yaml() throws Exception {
    com.fasterxml.jackson.databind.ObjectMapper yaml = new com.fasterxml.jackson.databind.ObjectMapper(new com.fasterxml.jackson.dataformat.yaml.YAMLFactory());
    return Fixtures.map(yaml.readValue(Files.readString(Fixtures.repoRoot().resolve("typescript/spec/openapi.yaml")), Map.class));
  }
}
