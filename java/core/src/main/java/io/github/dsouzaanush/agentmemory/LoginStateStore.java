// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

package io.github.dsouzaanush.agentmemory;

import java.util.Optional;

/** Where a backend keeps started sign-ins ({@link AuthorizationRequest}) until their callback. */
public interface LoginStateStore {
  /** Seconds a started login stays redeemable by default. */
  long DEFAULT_STATE_TTL_S = 300;

  /** Remember {@code request} (keyed by its {@code state}) until it expires. */
  void save(AuthorizationRequest request);

  /** Return and forget the login for {@code state}; empty if unknown, expired or already consumed. At most one caller wins. */
  Optional<AuthorizationRequest> consume(String state);
}
