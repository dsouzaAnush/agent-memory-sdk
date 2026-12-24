// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

package io.github.dsouzaanush.agentmemory.api;

import com.fasterxml.jackson.annotation.JsonInclude;
import java.util.Map;

/**
 * A memory to create (no id) or replace (with the id it supersedes), with optional
 * free-form {@code metadata} stored alongside it.
 */
@JsonInclude(JsonInclude.Include.NON_NULL)
public record MemoryWrite(String memoryId, String content, Map<String, Object> metadata) {

  public MemoryWrite(String memoryId, String content) {
    this(memoryId, content, null);
  }
}
