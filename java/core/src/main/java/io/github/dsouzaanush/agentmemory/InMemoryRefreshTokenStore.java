// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

package io.github.dsouzaanush.agentmemory;

import java.lang.System.Logger;
import java.util.Map;
import java.util.Optional;
import java.util.concurrent.ConcurrentHashMap;

/** Process-local {@link RefreshTokenStore}. Lost on restart; not shared across replicas. */
public final class InMemoryRefreshTokenStore implements RefreshTokenStore {
  private final Map<String, String> items = new ConcurrentHashMap<>();
  private final Logger logger;

  public InMemoryRefreshTokenStore() {
    this(System.getLogger(InMemoryRefreshTokenStore.class.getName()));
  }

  /** {@code logger} receives the token-delete audit records (never the token). */
  public InMemoryRefreshTokenStore(Logger logger) {
    this.logger = logger;
  }

  @Override
  public Optional<String> load(String orgId, String userId) {
    return Optional.ofNullable(items.get(Stores.key(orgId, userId)));
  }

  @Override
  public void save(String orgId, String userId, String refreshToken) {
    String key = Stores.key(orgId, userId);
    if (refreshToken == null || refreshToken.isEmpty()) throw new IllegalArgumentException("refreshToken must be non-empty");
    items.put(key, refreshToken);
  }

  @Override
  public void delete(String orgId, String userId) {
    String removed = items.remove(Stores.key(orgId, userId));
    Stores.auditDelete(logger, "memory", orgId, userId, removed == null ? "absent" : "deleted", false);
  }

  @Override
  public void delete(String orgId, String userId, String ifToken) {
    String key = Stores.key(orgId, userId);
    String outcome;
    if (!items.containsKey(key)) {
      outcome = "absent";
    } else {
      outcome = items.remove(key, ifToken) ? "deleted" : "skipped_token_changed";
    }
    Stores.auditDelete(logger, "memory", orgId, userId, outcome, true);
  }
}
