// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

package io.github.dsouzaanush.agentmemory.springai;

import io.github.dsouzaanush.agentmemory.CallOptions;
import io.github.dsouzaanush.agentmemory.ContextRuntime;
import io.github.dsouzaanush.agentmemory.ContextRuntime.PackToolOptions;
import io.github.dsouzaanush.agentmemory.Json;
import io.github.dsouzaanush.agentmemory.ToolSpecs;
import java.util.Map;
import org.springframework.ai.chat.model.ToolContext;
import org.springframework.ai.tool.ToolCallback;
import org.springframework.ai.tool.definition.ToolDefinition;

/** One memory tool. Bound to a session and user, or reading them from the tool context. Never throws for a bad call. */
final class MemoryToolCallback implements ToolCallback {
  private final ContextRuntime runtime;
  private final ToolDefinition definition;
  private final String sessionId;
  private final CallOptions call;
  private final PackToolOptions packs;

  MemoryToolCallback(ContextRuntime runtime, ToolSpecs.ToolSpec spec, String sessionId, CallOptions call, PackToolOptions packs) {
    this.runtime = runtime;
    this.definition =
        ToolDefinition.builder().name(spec.name()).description(spec.description()).inputSchema(Json.write(spec.parameters())).build();
    this.sessionId = sessionId;
    this.call = call;
    this.packs = packs;
  }

  @Override
  public ToolDefinition getToolDefinition() {
    return definition;
  }

  @Override
  public String call(String toolInput) {
    return call(toolInput, null);
  }

  @Override
  public String call(String toolInput, ToolContext toolContext) {
    String sid = sessionId;
    CallOptions who = call;
    if (who == null) {
      Map<String, Object> context = toolContext == null ? Map.of() : toolContext.getContext();
      Object fromContext = context.get(SpringAiAdapter.SESSION_ID);
      sid = fromContext == null ? null : String.valueOf(fromContext);
      try {
        who = SpringAiAdapter.callOptions(context);
      } catch (IllegalArgumentException e) {
        who = new CallOptions(null, null);
      }
    }
    return Json.write(runtime.callTool(definition.name(), toolInput, sid, who, packs));
  }
}
