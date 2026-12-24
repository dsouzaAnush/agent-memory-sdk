// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

package io.github.dsouzaanush.agentmemory.api;

import java.util.List;

/** {@code DELETE /api/v1/agentic/memory}. */
public record MemoryDeleteRequest(List<MemoryId> memories) {

  /** One memory to delete. */
  public record MemoryId(String memoryId) {}
}
