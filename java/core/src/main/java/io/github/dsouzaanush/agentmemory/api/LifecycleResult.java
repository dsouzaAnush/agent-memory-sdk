// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

package io.github.dsouzaanush.agentmemory.api;

import com.fasterxml.jackson.annotation.JsonAnyGetter;
import com.fasterxml.jackson.annotation.JsonAnySetter;
import com.fasterxml.jackson.annotation.JsonInclude;
import java.util.Map;

/** Answer of a lifecycle write (create, add participants or entries, close). */
@JsonInclude(JsonInclude.Include.NON_NULL)
public record LifecycleResult(
    String statusCode,
    String conversationId,
    String sessionId,
    @JsonAnySetter @JsonAnyGetter Map<String, Object> additionalProperties) {}
