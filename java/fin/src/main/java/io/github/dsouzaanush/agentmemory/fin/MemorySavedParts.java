// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

package io.github.dsouzaanush.agentmemory.fin;

import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;

/** In-process {@link SavedParts} (the default). */
public final class MemorySavedParts implements SavedParts {
  private final Map<String, Set<String>> saved = new ConcurrentHashMap<>();

  @Override
  public List<String> unsent(String sessionId, List<String> partIds) {
    Set<String> done = saved.getOrDefault(sessionId, Set.of());
    return partIds.stream().filter(p -> !done.contains(p)).toList();
  }

  @Override
  public void add(String sessionId, List<String> partIds) {
    saved.computeIfAbsent(sessionId, k -> ConcurrentHashMap.newKeySet()).addAll(partIds);
  }

  @Override
  public void forget(String sessionId) {
    saved.remove(sessionId);
  }
}
