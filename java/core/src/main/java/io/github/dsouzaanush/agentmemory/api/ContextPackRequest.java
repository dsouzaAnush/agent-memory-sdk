// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

package io.github.dsouzaanush.agentmemory.api;

import com.fasterxml.jackson.annotation.JsonInclude;
import com.fasterxml.jackson.annotation.JsonProperty;
import java.util.Map;

/** {@code POST /api/v1/agentic/context}: one context pack (preview). Wire names are snake_case. */
@JsonInclude(JsonInclude.Include.NON_NULL)
public record ContextPackRequest(
    @JsonProperty("conversation_id") String conversationId,
    @JsonProperty("owner_id") String ownerId,
    @JsonProperty("owner_type") OwnerType ownerType,
    @JsonProperty("agent_id") String agentId,
    @JsonProperty("context_pack") String contextPack,
    @JsonProperty("params") Map<String, Object> params,
    @JsonProperty("context_pack_version") Integer contextPackVersion,
    @JsonProperty("latency_budget") String latencyBudget) {

  /** A request with no {@code latency_budget}: the query engine's default assembly budget. */
  public ContextPackRequest(
      String conversationId,
      String ownerId,
      OwnerType ownerType,
      String agentId,
      String contextPack,
      Map<String, Object> params,
      Integer contextPackVersion) {
    this(conversationId, ownerId, ownerType, agentId, contextPack, params, contextPackVersion, null);
  }
}
