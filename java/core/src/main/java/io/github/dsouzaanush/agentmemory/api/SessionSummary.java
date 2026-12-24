// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

package io.github.dsouzaanush.agentmemory.api;

import com.fasterxml.jackson.annotation.JsonAnyGetter;
import com.fasterxml.jackson.annotation.JsonAnySetter;
import com.fasterxml.jackson.annotation.JsonInclude;
import java.util.Map;

/** One session of a conversation, as the sessions index lists it. */
@JsonInclude(JsonInclude.Include.NON_NULL)
public record SessionSummary(
    String id,
    String startTime,
    String status,
    @JsonAnySetter @JsonAnyGetter Map<String, Object> additionalProperties) {}
