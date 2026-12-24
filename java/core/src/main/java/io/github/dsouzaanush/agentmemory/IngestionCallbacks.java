// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

package io.github.dsouzaanush.agentmemory;

import java.time.Duration;
import java.util.List;

/** Optional observability hooks for delivery. Best-effort: exceptions they throw are swallowed. */
public interface IngestionCallbacks {
  /** The records reached Beacon with {@code statusCode}. */
  default void onSuccess(List<AceRecord> records, int statusCode) {}

  /** A transient failure; delivery is tried again after {@code delay}. */
  default void onRetry(List<AceRecord> records, Throwable error, int attempt, Duration delay) {}

  /** Delivery gave up after {@code attempts} tries (0: dropped before any try). */
  default void onError(List<AceRecord> records, Throwable error, int attempts) {}
}
