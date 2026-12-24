// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

package io.github.dsouzaanush.agentmemory.api;

import com.fasterxml.jackson.annotation.JsonAnyGetter;
import com.fasterxml.jackson.annotation.JsonAnySetter;
import com.fasterxml.jackson.annotation.JsonInclude;
import java.util.List;
import java.util.Map;

/** Answer of a memory write or delete. An update returns NEW ids that supersede the ones sent. */
@JsonInclude(JsonInclude.Include.NON_NULL)
public record MemoryWriteResponse(
    String statusCode,
    List<MemoryEntry> memories,
    @JsonAnySetter @JsonAnyGetter Map<String, Object> additionalProperties) {

  public MemoryWriteResponse(String statusCode, List<MemoryEntry> memories) {
    this(statusCode, memories, null);
  }
}
