// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

package io.github.dsouzaanush.agentmemory;

import java.util.UUID;

/** Client-allocated conversation ids (the same string serves as the session id). */
public final class SessionIds {
  private SessionIds() {}

  /** {@code ses-} + 12 hex characters. */
  public static String allocate() {
    return allocate("ses");
  }

  /** {@code prefix-} + 12 hex characters. */
  public static String allocate(String prefix) {
    return of(prefix, UUID.randomUUID());
  }

  /** {@code prefix-} + the first 12 hex characters of {@code id}: stable for a given id. */
  public static String of(String prefix, UUID id) {
    return prefix + "-" + id.toString().replace("-", "").substring(0, 12);
  }
}
