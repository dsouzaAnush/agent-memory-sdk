// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

package io.github.dsouzaanush.agentmemory;

/** Anything that can mint the Beacon bearer token. {@link #invalidate()} is called once on a 401. */
@FunctionalInterface
public interface TokenProvider {
  String getToken();

  /** Drop the cached token so the next {@link #getToken()} fetches a fresh one. */
  default void invalidate() {}
}
