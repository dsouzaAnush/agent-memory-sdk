// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

package io.github.dsouzaanush.agentmemory.springai;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertTrue;

import io.github.dsouzaanush.agentmemory.AdapterOptions;
import io.github.dsouzaanush.agentmemory.CallOptions;
import io.github.dsouzaanush.agentmemory.ContextAuth;
import io.github.dsouzaanush.agentmemory.ContextRuntime.PackToolOptions;
import io.github.dsouzaanush.agentmemory.FakeContextService;
import io.github.dsouzaanush.agentmemory.Json;
import io.github.dsouzaanush.agentmemory.ToolSpecs;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CopyOnWriteArrayList;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;
import org.springframework.ai.chat.client.ChatClient;
import org.springframework.ai.chat.messages.AssistantMessage;
import org.springframework.ai.chat.model.ChatModel;
import org.springframework.ai.chat.model.ChatResponse;
import org.springframework.ai.chat.model.Generation;
import org.springframework.ai.chat.model.ToolContext;
import org.springframework.ai.chat.prompt.Prompt;
import org.springframework.ai.tool.ToolCallback;
import reactor.core.publisher.Flux;

class SpringAiAdapterTest {
  private final FakeContextService beacon = new FakeContextService();
  private final SpringAiAdapter adapter = new SpringAiAdapter(AdapterOptions.builder("support-bot").transport(beacon).build());
  private final ContextAuth alice = beacon.contextAuth("alice");
  private final List<Prompt> prompts = new CopyOnWriteArrayList<>();

  /** Answers every prompt with one fixed reply, keeping the prompts it was sent. */
  private final ChatModel model =
      new ChatModel() {
        @Override
        public ChatResponse call(Prompt prompt) {
          prompts.add(prompt);
          return new ChatResponse(List.of(new Generation(new AssistantMessage("Your order ships today."))));
        }

        @Override
        public Flux<ChatResponse> stream(Prompt prompt) {
          prompts.add(prompt);
          return Flux.just("Your order ", "ships today.")
              .map(text -> new ChatResponse(List.of(new Generation(new AssistantMessage(text)))));
        }
      };

  @AfterEach
  void close() {
    adapter.close();
  }

  @Test
  void addsContextAndCatalogToTheSystemMessageAndIngestsTheTurn() {
    beacon.context(Map.of("userContext", List.of(Map.of("sourceType", "memory", "entry", "Prefers email"))));
    ChatClient chat = ChatClient.builder(model).defaultAdvisors(adapter).build();

    String reply =
        chat.prompt()
            .system("You are a support agent.")
            .user("Where is my order?")
            .advisors(a -> a.param(SpringAiAdapter.SESSION_ID, "ses-1").param(SpringAiAdapter.AUTH, alice))
            .call()
            .content();
    adapter.endSession("ses-1"); // drains delivery

    assertEquals("Your order ships today.", reply);
    String system = prompts.get(0).getSystemMessage().getText();
    assertTrue(system.startsWith("You are a support agent.\n\n[Context from prior conversations]\n- [memory] Prefers email"), system);
    assertTrue(system.endsWith(ToolSpecs.CONTEXT_PACK_LIST_MARKER + "\n{}"), system);
    List<Map<String, Object>> entries = beacon.entries();
    assertEquals(List.of("Where is my order?", "Your order ships today."), entries.stream().map(e -> e.get("content")).toList());
    assertEquals("alice", entries.get(0).get("participantId"));
    assertEquals("support-bot", entries.get(1).get("participantId"));
  }

  @Test
  void aStreamedTurnIsIngestedOnceWhole() {
    ChatClient chat = ChatClient.builder(model).defaultAdvisors(adapter).build();
    String streamed =
        String.join(
            "",
            chat.prompt("Where is my order?")
                .advisors(a -> a.param(SpringAiAdapter.SESSION_ID, "ses-2").param(SpringAiAdapter.AUTH, alice))
                .stream()
                .content()
                .collectList()
                .block());
    adapter.endSession("ses-2");
    assertEquals("Your order ships today.", streamed);
    assertEquals(List.of("Where is my order?", "Your order ships today."), beacon.entries().stream().map(e -> e.get("content")).toList());
  }

  @Test
  void aRequestWithoutASessionPassesThrough() {
    ChatClient.builder(model).defaultAdvisors(adapter).build().prompt("hi").call().content();
    assertEquals(List.of(), beacon.beaconCalls());
  }

  @Test
  void aRequestWithASessionButNoMemoryAuthPassesThrough() {
    ChatClient.builder(model).defaultAdvisors(adapter).build().prompt("hi").advisors(a -> a.param(SpringAiAdapter.SESSION_ID, "ses-3")).call().content();
    assertEquals(List.of(), beacon.beaconCalls());
  }

  @Test
  void toolsTakeTheUserFromTheToolContextOrTheirBinding() {
    beacon.context(Map.of("userContext", List.of(Map.of("sourceType", "memory", "entry", "Prefers email"))));
    adapter.runtime().ingest("ses-1", List.of(), CallOptions.of(alice));
    List<ToolCallback> shared = adapter.toolCallbacks();
    assertEquals(List.of(ToolSpecs.RECALL_TOOL_NAME, ToolSpecs.CONTEXT_PACK_TOOL_NAME), shared.stream().map(t -> t.getToolDefinition().name()).toList());
    assertEquals(Json.write(ToolSpecs.RECALL_TOOL_PARAMETERS), shared.get(0).getToolDefinition().inputSchema());

    String recalled = shared.get(0).call("{\"topic\":\"email\"}", new ToolContext(SpringAiAdapter.toolContext("ses-1", alice)));
    assertTrue(recalled.contains("Prefers email"), recalled);
    // No user in the tool context: an empty context, never another user's.
    assertEquals("{\"userContext\":[]}", shared.get(0).call("{\"topic\":\"email\"}"));

    List<ToolCallback> bound = adapter.toolCallbacks("ses-1", CallOptions.of(alice), new PackToolOptions(List.of("Orders"), null, null), true);
    Map<String, Object> pack = Json.toMap(Json.read(bound.get(1).call("{\"context_pack_id\":\"Orders\",\"params\":\"\"}"), Object.class));
    assertEquals("ok", pack.get("status"));
  }
}
