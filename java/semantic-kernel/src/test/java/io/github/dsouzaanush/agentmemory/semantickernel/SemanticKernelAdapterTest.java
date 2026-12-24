// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

package io.github.dsouzaanush.agentmemory.semantickernel;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertSame;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

import com.microsoft.semantickernel.Kernel;
import com.microsoft.semantickernel.agents.AgentResponseItem;
import com.microsoft.semantickernel.agents.chatcompletion.ChatCompletionAgent;
import com.microsoft.semantickernel.contents.FunctionCallContent;
import com.microsoft.semantickernel.orchestration.FunctionResult;
import com.microsoft.semantickernel.orchestration.FunctionResultMetadata;
import com.microsoft.semantickernel.orchestration.InvocationContext;
import com.microsoft.semantickernel.plugin.KernelPlugin;
import com.microsoft.semantickernel.semanticfunctions.KernelArguments;
import com.microsoft.semantickernel.semanticfunctions.KernelFunction;
import com.microsoft.semantickernel.services.KernelContent;
import com.microsoft.semantickernel.services.chatcompletion.AuthorRole;
import com.microsoft.semantickernel.services.chatcompletion.ChatCompletionService;
import com.microsoft.semantickernel.services.chatcompletion.ChatHistory;
import com.microsoft.semantickernel.services.chatcompletion.ChatMessageContent;
import com.microsoft.semantickernel.services.chatcompletion.StreamingChatContent;
import com.microsoft.semantickernel.services.chatcompletion.message.ChatMessageImageContent;
import io.github.dsouzaanush.agentmemory.AceRecord;
import io.github.dsouzaanush.agentmemory.AdapterOptions;
import io.github.dsouzaanush.agentmemory.CallOptions;
import io.github.dsouzaanush.agentmemory.FakeContextService;
import io.github.dsouzaanush.agentmemory.ParityTest;
import io.github.dsouzaanush.agentmemory.ToolSpecs;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CopyOnWriteArrayList;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;
import reactor.core.publisher.Flux;
import reactor.core.publisher.Mono;

class SemanticKernelAdapterTest {
  private final FakeContextService beacon =
      new FakeContextService().context(Map.of("userContext", List.of(Map.of("sourceType", "memory", "entry", "Prefers email"))));
  private final SemanticKernelAdapter adapter = new SemanticKernelAdapter(AdapterOptions.builder("support-bot").transport(beacon).build());
  private final CallOptions alice = CallOptions.of(beacon.contextAuth("alice"));

  @AfterEach
  void close() {
    adapter.close();
  }

  @Test
  void parity() {
    assertEquals(List.of(), ParityTest.check("agentic_context_semantic_kernel"));
  }

  /** Calls the recall tool through the kernel once, then answers with whether the result had the memory. */
  private static final class FakeChat implements ChatCompletionService {
    final List<ChatHistory> histories = new CopyOnWriteArrayList<>();

    @Override
    public Mono<List<ChatMessageContent<?>>> getChatMessageContentsAsync(ChatHistory history, Kernel kernel, InvocationContext context) {
      histories.add(history);
      KernelFunction<String> recall = kernel.getFunction(SemanticKernelAdapter.PLUGIN_NAME, ToolSpecs.RECALL_TOOL_NAME);
      KernelArguments args = KernelArguments.builder().withVariable("topic", "contact").build();
      FunctionResult<String> result = recall.invokeAsync(kernel).withArguments(args).block();
      List<ChatMessageContent<?>> out = new ArrayList<>();
      out.add(new ChatMessageContent<>(AuthorRole.ASSISTANT, "You prefer email: " + result.getResult().contains("Prefers email")));
      return Mono.just(out);
    }

    @Override
    public Mono<List<ChatMessageContent<?>>> getChatMessageContentsAsync(String prompt, Kernel kernel, InvocationContext context) {
      return getChatMessageContentsAsync(new ChatHistory().addUserMessage(prompt), kernel, context);
    }

    @Override
    public Flux<StreamingChatContent<?>> getStreamingChatMessageContentsAsync(ChatHistory history, Kernel kernel, InvocationContext context) {
      return Flux.empty();
    }

    @Override
    public Flux<StreamingChatContent<?>> getStreamingChatMessageContentsAsync(String prompt, Kernel kernel, InvocationContext context) {
      return Flux.empty();
    }

    @Override
    public String getModelId() {
      return "fake";
    }

    @Override
    public String getServiceId() {
      return "fake";
    }
  }

  @Test
  void runAddsContextAndThePluginThenIngestsTheTurnWithItsToolCalls() {
    FakeChat chat = new FakeChat();
    Kernel kernel = Kernel.builder().withAIService(ChatCompletionService.class, chat).build();
    ChatCompletionAgent agent = ChatCompletionAgent.builder().withKernel(kernel).withInstructions("You are a support agent.").build();

    AgentResponseItem<ChatMessageContent<?>> reply = adapter.run(agent, "How should you contact me?", "ses-1", alice, null);
    adapter.endSession("ses-1");

    assertEquals("You prefer email: true", reply.getMessage().getContent());
    List<ChatMessageContent<?>> sent = chat.histories.get(0).getMessages();
    assertEquals("You are a support agent.", sent.get(0).getContent());
    String memory = sent.get(1).getContent();
    assertEquals(AuthorRole.SYSTEM, sent.get(1).getAuthorRole());
    assertTrue(memory.contains("Prefers email"), memory);
    assertTrue(memory.contains(ToolSpecs.CONTEXT_PACK_LIST_MARKER), memory);
    assertEquals(0, kernel.getPlugins().size(), "the agent's own kernel is unchanged");

    List<Map<String, Object>> entries = beacon.entries();
    assertEquals(List.of("user_message", "tool_call", "tool_result", "agent_response"), entries.stream().map(e -> e.get("type")).toList());
    assertEquals("alice", entries.get(0).get("participantId"));
    Map<?, ?> call = (Map<?, ?>) entries.get(1).get("variable");
    assertEquals("agent_context-recall_customer_context", call.get("Name"));
    assertEquals("{\"topic\":\"contact\"}", call.get("InputValueText"));
    assertTrue(String.valueOf(((Map<?, ?>) entries.get(2).get("variable")).get("OutputValueText")).contains("Prefers email"));
    assertEquals(1, entries.stream().map(e -> e.get("interactionId")).distinct().count());
  }

  @Test
  void runRecordsToolTrafficOnlyFromTheHook() {
    KernelArguments args = KernelArguments.builder().withVariable("topic", "contact").build();
    ChatMessageContent<?> call =
        new ChatMessageContent<>(AuthorRole.ASSISTANT, "Checking.", calls(new FunctionCallContent("recall_customer_context", "agent_context", "call-1", args)), null, null, null, null);
    ChatMessageContent<?> callOnly =
        new ChatMessageContent<>(AuthorRole.ASSISTANT, null, calls(new FunctionCallContent("recall_customer_context", "agent_context", "call-2", args)), null, null, null, null);
    ChatMessageContent<?> result = new ChatMessageContent<>(AuthorRole.TOOL, "email", null, null, null, FunctionResultMetadata.build("call-1"));
    ChatMessageContent<?> answer = new ChatMessageContent<>(AuthorRole.ASSISTANT, "Email.");

    assertEquals("Checking.", SemanticKernelAdapter.withoutToolTraffic(call).getContent());
    assertTrue(SemanticKernelAdapter.withoutToolTraffic(call).getItems() == null || SemanticKernelAdapter.withoutToolTraffic(call).getItems().isEmpty());
    assertEquals(null, SemanticKernelAdapter.withoutToolTraffic(callOnly));
    assertEquals(null, SemanticKernelAdapter.withoutToolTraffic(result));
    assertSame(answer, SemanticKernelAdapter.withoutToolTraffic(answer));
  }

  @Test
  void itemsFromMessagesKeepsTextCallsAndResults() {
    ChatHistory history = new ChatHistory("system prompt");
    history.addUserMessage("Where is 1042?");
    history.addMessage(new ChatMessageImageContent<>("https://x.test/receipt.png", null, null));
    KernelArguments args = KernelArguments.builder().withVariable("order", "1042").build();
    history.addMessage(
        new ChatMessageContent<>(AuthorRole.ASSISTANT, "Let me check.", calls(new FunctionCallContent("lookup", "orders", "call-1", args)), null, null, null, null));
    history.addMessage(new ChatMessageContent<>(AuthorRole.TOOL, "late", null, null, null, FunctionResultMetadata.build("call-1")));
    history.addAssistantMessage("It is late.");

    List<Map<String, Object>> items = SemanticKernelAdapter.itemsFromMessages(history.getMessages(), "p", 0);
    assertEquals(
        List.of(
            Map.of("type", "message", "role", "user", "content", "Where is 1042?", "id", "p-1"),
            Map.of("type", "message", "role", "user", "content", "[image: https://x.test/receipt.png]", "id", "p-2"),
            Map.of("type", "function_call", "call_id", "call-1", "name", "orders-lookup", "arguments", "{\"order\":\"1042\"}"),
            Map.of("type", "message", "role", "assistant", "content", "Let me check.", "id", "p-3"),
            Map.of("type", "function_call_output", "call_id", "call-1", "output", "late"),
            Map.of("type", "message", "role", "assistant", "content", "It is late.", "id", "p-5")),
        items);

    List<AceRecord> records = adapter.snapshot("ses-2", history, "alice", 1);
    assertEquals(
        List.of("user_message", "user_message", "tool_call", "agent_response", "tool_result", "agent_response"),
        records.stream().map(AceRecord::eventType).toList());
    assertEquals(List.of("ses-2-1", "ses-2-2", "call-1", "ses-2-3", "call-1-out", "ses-2-5"), records.stream().map(AceRecord::eventId).toList());
    assertEquals("orders-lookup", records.get(4).variable().get("Name"));
    assertTrue(beacon.calls().isEmpty());

    adapter.pushChatHistory("ses-2", history, 4, alice);
    adapter.endSession("ses-2");
    assertEquals(List.of("tool_result", "agent_response"), beacon.entries().stream().map(e -> e.get("type")).toList());
  }

  /** SK's FunctionCallContent extends a raw KernelContentImpl, so a message's item list needs this cast (as SK's own OpenAI service does). */
  @SuppressWarnings({"unchecked", "rawtypes"})
  private static List<KernelContent<String>> calls(FunctionCallContent... calls) {
    return (List) List.of(calls);
  }

  @Test
  void pluginToolsAndTheirSchema() {
    KernelPlugin plugin = adapter.plugin("ses-3", alice);
    assertEquals(SemanticKernelAdapter.PLUGIN_NAME, plugin.getName());
    assertEquals(2, plugin.getFunctions().size());
    KernelFunction<?> pack = plugin.get(ToolSpecs.CONTEXT_PACK_TOOL_NAME);
    assertEquals(SemanticKernelAdapter.PLUGIN_NAME, pack.getPluginName());
    assertEquals(ToolSpecs.CONTEXT_PACK_TOOL_DESCRIPTION, pack.getDescription());
    assertEquals(
        List.of("context_pack_id", "params", "context_pack_version"),
        pack.getMetadata().getParameters().stream().map(p -> p.getName()).toList());
    assertEquals(Integer.class.getName(), pack.getMetadata().getParameters().get(2).getType());

    KernelPlugin recallOnly = adapter.plugin("ses-3", alice, "memory", false, List.of());
    assertEquals(List.of(ToolSpecs.RECALL_TOOL_NAME), List.copyOf(recallOnly.getFunctions().keySet()));
    assertEquals("memory", recallOnly.get(ToolSpecs.RECALL_TOOL_NAME).getPluginName());
    assertThrows(IllegalArgumentException.class, () -> adapter.makeContextRetrievalTool("ses-3", new CallOptions(null, null)));
  }

  @Test
  void thePackToolSendsTheVersionSkPassesAsText() {
    List<FakeContextService.Call> reads = new ArrayList<>();
    beacon.pack(call -> {
      reads.add(call);
      return FakeContextService.Reply.json(200, Map.of("userContext", List.of(Map.of("sourceType", "orders", "entry", "order 1042: late"))));
    });
    KernelFunction<String> pack = adapter.makeGetContextPackTool(List.of("Orders"), "ses-4", alice);
    KernelArguments args = KernelArguments.builder().withVariable("context_pack_id", "Orders").withVariable("context_pack_version", "7").build();
    String answer = pack.invokeAsync(Kernel.builder().build()).withArguments(args).block().getResult();
    assertTrue(answer.contains("\"status\":\"ok\""), answer);
    assertEquals(7, reads.get(0).json().get("context_pack_version"));
  }
}
