// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

package io.github.dsouzaanush.agentmemory;

import java.util.Optional;

/** Where a backend keeps each user's refresh token, keyed by {@code (orgId, userId)}. */
public interface RefreshTokenStore {
  Optional<String> load(String orgId, String userId);

  /** Store (replace) the token. Must be durable when it returns. */
  void save(String orgId, String userId, String refreshToken);

  /** Forget the token. No error if absent. */
  void delete(String orgId, String userId);

  /**
   * Forget the token only if the stored value still equals {@code ifToken} (an
   * atomic compare-and-delete), so a fresh login saved meanwhile is never wiped.
   */
  void delete(String orgId, String userId, String ifToken);
}
