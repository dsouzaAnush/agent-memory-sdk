// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

package io.github.dsouzaanush.agentmemory;

import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;

/**
 * An adapter's context-pack catalog: one per agent and org, shared by every user.
 * {@link #allowedIds()} is authoritative for the pack tool; {@link #block()} is the
 * {@code [Available context packs]} text the model sees. Both are written
 * together, so the model never sees an id the tool would reject and vice versa.
 * {@link #versions()} lets the tool fill in an omitted {@code context_pack_version};
 * {@link #prompt()} pins the server's pack instruction per session. Thread-safe.
 */
public final class PackCatalog {
  private Set<String> allowedIds = new LinkedHashSet<>();
  private String block = "";
  private Map<String, Integer> versions = new LinkedHashMap<>();
  private final Set<String> removed = new LinkedHashSet<>();
  private boolean serverSeen;
  private boolean loaded;
  private long fetchedAtNanos = -1;
  private List<String> pinned = List.of();
  private final SessionPrompt prompt =
      new SessionPrompt(ToolSpecs.CONTEXT_PACK_INSTRUCTION, ToolSpecs.SYSTEM_PROMPT_TYPE_CONTEXT_PACK);

  /** The pack ids the tool accepts now. */
  public synchronized Set<String> allowedIds() {
    return Set.copyOf(allowedIds);
  }

  /** The rendered catalog block, or "" before anything is published. */
  public synchronized String block() {
    return block;
  }

  public synchronized Map<String, Integer> versions() {
    return Map.copyOf(versions);
  }

  /** Packs that were listed and then dropped, or answered 404/410: the tool says {@code pack_removed}. */
  public synchronized Set<String> removed() {
    return Set.copyOf(removed);
  }

  /** A server fetch has listed packs: from then on the server is authoritative, never the pinned ids. */
  public synchronized boolean serverSeen() {
    return serverSeen;
  }

  /** A fetch has completed (listed or empty). */
  public synchronized boolean loaded() {
    return loaded;
  }

  public SessionPrompt prompt() {
    return prompt;
  }

  public synchronized List<String> pinnedIds() {
    return pinned;
  }

  /**
   * Declare the pack tool's ids. One adapter has one pinned set: a different
   * second set throws (build a second adapter for a second agent).
   */
  public synchronized void pin(List<String> validPackIds, String adapter) {
    List<String> next = List.copyOf(validPackIds);
    if (!pinned.isEmpty() && !pinned.equals(next)) {
      throw new IllegalStateException(
          adapter + ": the context-pack tool was already built with pinned ids " + Json.write(pinned)
              + "; a second set " + Json.write(next) + " would change the catalog under the first tool. Build a second adapter for it.");
    }
    pinned = next;
    seedPinned();
  }

  /** Publish the pinned ids while nothing is published and the server has never listed packs. */
  public synchronized void seedPinned() {
    if (!serverSeen && allowedIds.isEmpty()) publish(pinnedCatalog(), new LinkedHashMap<>());
  }

  /**
   * Replace the catalog with the server's pack list. An empty list falls back to
   * the pinned ids only until the server has listed packs; after that it means no
   * packs. Packs dropped since the last list answer {@code pack_removed}; a
   * version bump puts a {@code notice} on its entry.
   */
  public synchronized void update(List<Map<String, Object>> contextPacks) {
    Map<String, Object> map = new LinkedHashMap<>();
    Map<String, Integer> nextVersions = new LinkedHashMap<>();
    for (Map<String, Object> pack : contextPacks) {
      String id = String.valueOf(pack.get("contextPackId"));
      Map<String, Object> entry = new LinkedHashMap<>();
      entry.put("description", pack.get("description") instanceof String d ? d : "");
      List<Object> needs = new ArrayList<>();
      if (pack.get("dataNeeds") instanceof List<?> list) {
        for (Object item : list) {
          Map<?, ?> need = item instanceof Map<?, ?> m ? m : Map.of();
          Map<String, Object> out = new LinkedHashMap<>();
          out.put("name", need.get("name"));
          out.put("dataNeedDescription", need.get("description") instanceof String d ? d : "");
          out.put("parameters", need.get("parameters") == null ? List.of() : need.get("parameters"));
          needs.add(out);
        }
      }
      entry.put("dataNeeds", needs);
      // Only integer versions reach the model (null means the server has no revision).
      if (ToolSpecs.isInteger(pack.get("version"))) {
        int version = ((Number) pack.get("version")).intValue();
        entry.put("version", version);
        nextVersions.put(id, version);
        String notice = ToolSpecs.packRepublishedNotice(versions.get(id), version);
        if (notice != null) entry.put("notice", notice);
      }
      map.put(id, entry);
    }
    Map<String, Object> next = map;
    if (!map.isEmpty()) serverSeen = true;
    else if (!serverSeen) next = pinnedCatalog();
    Set<String> ids = next.keySet();
    for (String id : allowedIds) if (!ids.contains(id)) removed.add(id);
    removed.removeAll(ids);
    publish(next, nextVersions);
    loaded = true;
  }

  /** A failed or empty fetch: keep what is published, or publish the pinned ids if nothing is. */
  public synchronized void fetchFailed() {
    seedPinned();
  }

  /** Drop a pack the server answered 404/410 for. */
  public synchronized void forget(String packId) {
    allowedIds.remove(packId);
    versions.remove(packId);
    block = ToolSpecs.removePackFromCatalog(block, packId);
    removed.add(packId);
  }

  /** The catalog is older than {@code ttlNanos} (never stale without a TTL). */
  synchronized boolean isStale(Long ttlNanos) {
    return ttlNanos != null && (fetchedAtNanos < 0 || System.nanoTime() - fetchedAtNanos >= ttlNanos);
  }

  synchronized long fetchedAtNanos() {
    return fetchedAtNanos;
  }

  synchronized void markFetched() {
    fetchedAtNanos = System.nanoTime();
  }

  /** After a "version_expired": remember the pack's latest version (or drop it) in the map and the block. */
  public synchronized void patchVersion(String packId, Integer latest) {
    if (latest != null) versions.put(packId, latest);
    else versions.remove(packId);
    block = ToolSpecs.patchPackVersionInCatalog(block, packId, latest);
  }

  private Map<String, Object> pinnedCatalog() {
    Map<String, Object> out = new LinkedHashMap<>();
    for (String id : pinned) {
      if (removed.contains(id)) continue;
      Map<String, Object> entry = new LinkedHashMap<>();
      entry.put("description", "");
      entry.put("dataNeeds", List.of());
      out.put(id, entry);
    }
    return out;
  }

  private void publish(Map<String, Object> map, Map<String, Integer> nextVersions) {
    allowedIds = new LinkedHashSet<>(map.keySet());
    block = ToolSpecs.CONTEXT_PACK_LIST_MARKER + "\n" + PyJson.dumps(map);
    versions = nextVersions;
  }
}
