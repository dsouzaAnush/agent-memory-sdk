// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

package io.github.dsouzaanush.agentmemory;

import io.github.dsouzaanush.agentmemory.api.OwnerType;

/**
 * The profile partition of the memory endpoints, plus list paging. The caller's
 * owner travels as {@code profile_id}; {@code ownerType} (default
 * {@code individual}) as {@code profile_type}; {@code category} defaults to
 * {@code PROFILE_FACT}. The list fields apply to {@link ContextClient#listMemory} only.
 */
public record MemoryOptions(
    OwnerType ownerType,
    String category,
    Integer pageSize,
    Boolean isUnified,
    Boolean includeMetadata,
    Integer maxPages) {

  /** The defaults. */
  public static MemoryOptions defaults() {
    return new MemoryOptions(null, null, null, null, null, null);
  }

  /** Another profile partition. */
  public static MemoryOptions scope(OwnerType ownerType, String category) {
    return new MemoryOptions(ownerType, category, null, null, null, null);
  }
}
