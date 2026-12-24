// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

package io.github.dsouzaanush.agentmemory.api;

import com.fasterxml.jackson.annotation.JsonInclude;
import java.util.Map;

/** One stored memory. */
@JsonInclude(JsonInclude.Include.NON_NULL)
public record MemoryEntry(String memoryId, String content, Map<String, Object> metadata) {}
