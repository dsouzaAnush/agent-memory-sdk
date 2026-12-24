// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

package io.github.dsouzaanush.agentmemory.langchain4j;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertTrue;

import dev.langchain4j.agent.tool.ToolExecutionRequest;
import dev.langchain4j.agent.tool.ToolSpecification;
import dev.langchain4j.data.message.ChatMessage;
import dev.langchain4j.data.message.SystemMessage;
import dev.langchain4j.data.message.ToolExecutionResultMessage;
import dev.langchain4j.invocation.InvocationParameters;
import dev.langchain4j.memory.chat.MessageWindowChatMemory;
import dev.langchain4j.model.chat.ChatModel;
import dev.langchain4j.model.chat.request.ChatRequest;
import dev.langchain4j.model.chat.request.json.JsonAnyOfSchema;
import dev.langchain4j.model.chat.response.ChatResponse;
import dev.langchain4j.data.message.AiMessage;
import dev.langchain4j.service.AiServices;
import dev.langchain4j.service.MemoryId;
import dev.langchain4j.service.UserMessage;
import io.github.dsouzaanush.agentmemory.AdapterOptions;
import io.github.dsouzaanush.agentmemory.ContextAuth;
import io.github.dsouzaanush.agentmemory.FakeContextService;
import io.github.dsouzaanush.agentmemory.ToolSpecs;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CopyOnWriteArrayList;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;

class LangChain4jAdapterTest {
  interface Assistant {
    @dev.langchain4j.service.SystemMessage("You are a support agent.")
    String chat(@MemoryId String sessionId, @UserMessage String message, InvocationParameters params);
  }

  private final FakeContextService beacon = new FakeContextService();
  private final LangChain4jAdapter adapter = new LangChain4jAdapter(AdapterOptions.builder("support-bot").transport(beacon).build());
  private final ContextAuth alice = beacon.contextAuth("alice");
  private final List<ChatRequest> requests = new CopyOnWriteArrayList<>();

  /** Calls the recall tool once, then answers with the tool result's text. */
  private final ChatModel model =
      new ChatModel() {
        @Override
        public ChatResponse doChat(ChatRequest request) {
          requests.add(request);
          ChatMessage last = request.messages().get(request.messages().size() - 1);
          if (last instanceof ToolExecutionResultMessage result) {
            return ChatResponse.builder().aiMessage(AiMessage.from("You prefer email: " + result.text().contains("Prefers email"))).build();
          }
          ToolExecutionRequest call =
              ToolExecutionRequest.builder().id("call-1").name(ToolSpecs.RECALL_TOOL_NAME).arguments("{\"topic\":\"contact\"}").build();
          return ChatResponse.builder().aiMessage(AiMessage.from(call)).build();
        }
      };

  @AfterEach
  void close() {
    adapter.close();
  }

  @Test
  void addsContextToTheSystemMessageRunsTheToolsAndIngestsTheTurn() {
    beacon.context(Map.of("userContext", List.of(Map.of("sourceType", "memory", "entry", "Prefers email"))));
    Assistant assistant =
        adapter.configure(AiServices.builder(Assistant.class).chatModel(model).chatMemoryProvider(id -> MessageWindowChatMemory.withMaxMessages(20)))
            .build();

    String reply = assistant.chat("ses-1", "How should you contact me?", LangChain4jAdapter.params(alice));
    adapter.endSession("ses-1"); // drains delivery

    assertEquals("You prefer email: true", reply);
    String system = ((SystemMessage) requests.get(0).messages().get(0)).text();
    assertTrue(system.startsWith("You are a support agent.\n\n[Context from prior conversations]\n- [memory] Prefers email"), system);
    assertEquals(
        List.of(ToolSpecs.RECALL_TOOL_NAME, ToolSpecs.CONTEXT_PACK_TOOL_NAME),
        requests.get(0).toolSpecifications().stream().map(ToolSpecification::name).toList());

    List<Map<String, Object>> entries = beacon.entries();
    assertEquals(List.of("user_message", "tool_call", "tool_result", "agent_response"), entries.stream().map(e -> e.get("type")).toList());
    assertEquals("alice", entries.get(0).get("participantId"));
    assertEquals("How should you contact me?", entries.get(0).get("content"));
    Map<?, ?> call = (Map<?, ?>) entries.get(1).get("variable");
    assertEquals(ToolSpecs.RECALL_TOOL_NAME, call.get("Name"));
    assertTrue(String.valueOf(((Map<?, ?>) entries.get(2).get("variable")).get("OutputValueText")).contains("Prefers email"));
    assertEquals("You prefer email: true", entries.get(3).get("content"));
    // One interaction id for the whole turn.
    assertEquals(1, entries.stream().map(e -> e.get("interactionId")).distinct().count());
  }

  @Test
  void theNullableVersionIsAnAnyOfSchema() {
    ToolSpecification pack = Schemas.toolSpecification(ToolSpecs.toolSpecs(true).get(1));
    assertEquals(List.of("context_pack_id", "params", "context_pack_version"), pack.parameters().required());
    assertTrue(pack.parameters().properties().get("context_pack_version") instanceof JsonAnyOfSchema);
  }

  @Test
  void anInvocationWithoutAuthIsLeftAlone() {
    Assistant assistant =
        adapter.configure(AiServices.builder(Assistant.class).chatModel(model).chatMemoryProvider(id -> MessageWindowChatMemory.withMaxMessages(20)))
            .build();
    assistant.chat("ses-9", "Hi", new InvocationParameters());
    assertEquals("You are a support agent.", ((SystemMessage) requests.get(0).messages().get(0)).text());
    assertEquals(List.of(), beacon.beaconCalls().stream().filter(c -> c.path().endsWith("/entries")).toList());
  }
}
