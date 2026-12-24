// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

package io.github.dsouzaanush.agentmemory;

import io.github.dsouzaanush.agentmemory.api.OwnerType;
import java.util.List;

/**
 * Filters shared by the paginated conversation and session lists. Every field is
 * optional: {@code ownerType} defaults to {@code individual} (it is always sent),
 * {@code fields} are sent as repeated {@code fields=} params, and {@code maxPages}
 * (default 100) bounds the pages followed via {@code nextPageToken}.
 */
public record ListFilters(
    OwnerType ownerType, String status, String timeRange, List<String> fields, String participantId, Integer maxPages) {

  /** No filters. */
  public static ListFilters none() {
    return new ListFilters(null, null, null, null, null, null);
  }

  /** Only {@code ownerType}. */
  public static ListFilters ownerType(OwnerType ownerType) {
    return new ListFilters(ownerType, null, null, null, null, null);
  }
}
