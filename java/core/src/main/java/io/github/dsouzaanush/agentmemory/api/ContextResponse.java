// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

package io.github.dsouzaanush.agentmemory.api;

import com.fasterxml.jackson.annotation.JsonAnyGetter;
import com.fasterxml.jackson.annotation.JsonAnySetter;
import com.fasterxml.jackson.annotation.JsonInclude;
import java.util.List;
import java.util.Map;

/** {@code GET /api/v1/agentic/context}. Empty on a brand-new conversation. */
@JsonInclude(JsonInclude.Include.NON_NULL)
public record ContextResponse(
    String contextId,
    String sessionId,
    String createdAt,
    List<ContextEntry> userContext,
    List<Map<String, Object>> contextPack,
    Map<String, Object> ontology,
    @JsonAnySetter @JsonAnyGetter Map<String, Object> additionalProperties) {

  /** An empty context: what a new conversation, or a failed best-effort read, answers. */
  public static ContextResponse empty() {
    return new ContextResponse(null, null, null, List.of(), null, null, null);
  }

  /** {@code userContext}, never null. */
  public List<ContextEntry> entries() {
    return userContext == null ? List.of() : userContext;
  }
}
