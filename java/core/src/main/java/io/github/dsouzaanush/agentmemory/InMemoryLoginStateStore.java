// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

package io.github.dsouzaanush.agentmemory;

import java.util.Map;
import java.util.Optional;
import java.util.concurrent.ConcurrentHashMap;

/** Process-local {@link LoginStateStore}. Lost on restart; not shared across replicas. */
public final class InMemoryLoginStateStore implements LoginStateStore {
  private record Item(AuthorizationRequest request, long expiresAtMillis) {}

  private final Map<String, Item> items = new ConcurrentHashMap<>();
  private final long ttlMillis;

  public InMemoryLoginStateStore() {
    this(DEFAULT_STATE_TTL_S);
  }

  public InMemoryLoginStateStore(long expirationSeconds) {
    this.ttlMillis = expirationSeconds * 1000;
  }

  @Override
  public void save(AuthorizationRequest request) {
    long now = System.currentTimeMillis();
    items.values().removeIf(item -> item.expiresAtMillis() <= now);
    items.put(request.state(), new Item(request, now + ttlMillis));
  }

  @Override
  public Optional<AuthorizationRequest> consume(String state) {
    Item item = items.remove(state);
    return item != null && item.expiresAtMillis() > System.currentTimeMillis() ? Optional.of(item.request()) : Optional.empty();
  }
}
