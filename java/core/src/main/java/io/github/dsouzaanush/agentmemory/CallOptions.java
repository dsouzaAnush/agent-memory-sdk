// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

package io.github.dsouzaanush.agentmemory;

/**
 * Who an adapter call is for. {@code auth} is required on every Beacon call: a
 * signed-in user's {@link UserContextAuth} (owner = its {@code userId()}; an
 * {@code ownerId} passed too must match), or a {@link ContextAuth} /
 * {@link ApiKeyAuth} for one end user (owner = its {@code xid()};
 * {@code ownerId} is ignored).
 */
public record CallOptions(PerCallAuth auth, String ownerId) {
  public static CallOptions of(PerCallAuth auth) {
    return new CallOptions(auth, null);
  }
}
