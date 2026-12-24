// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

package io.github.dsouzaanush.agentmemory.api;

import com.fasterxml.jackson.annotation.JsonAnyGetter;
import com.fasterxml.jackson.annotation.JsonAnySetter;
import com.fasterxml.jackson.annotation.JsonInclude;
import java.util.Map;

/**
 * One context item. {@code entry} is usually text (a TOON or JSON document); some
 * services answer an object, kept as parsed JSON. {@code status} ({@code SUCCESS},
 * {@code TRIMMED} or {@code FAILED}) and {@code reason} (why it was trimmed) come
 * with a context pack's data needs.
 */
@JsonInclude(JsonInclude.Include.NON_NULL)
public record ContextEntry(
    Object entry,
    String sourceType,
    String status,
    String reason,
    @JsonAnySetter @JsonAnyGetter Map<String, Object> additionalProperties) {

  public ContextEntry(Object entry, String sourceType) {
    this(entry, sourceType, null, null, null);
  }
}
