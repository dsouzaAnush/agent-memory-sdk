// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

package io.github.dsouzaanush.agentmemory;

import java.lang.System.Logger.Level;
import java.time.Duration;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ConcurrentHashMap;

/**
 * Server-published system prompt, fetched once per session and pinned, so the
 * prompt never changes mid-conversation: the Python {@code SessionPrompt}. A
 * miss or any fetch error pins the bundled {@code fallback}; after an error, new
 * sessions skip the fetch for {@link #FAILURE_COOLDOWN} so an outage doesn't make
 * every first turn wait out the retry budget. At most {@code maxSessions}
 * sessions are remembered (least recently used first out). Thread-safe.
 */
public final class SessionPrompt {
  public static final int DEFAULT_MAX_SESSIONS = 10_000;
  public static final Duration FAILURE_COOLDOWN = Duration.ofSeconds(10);
  private static final System.Logger LOG = System.getLogger(SessionPrompt.class.getName());

  private final String fallback;
  private final String promptType;
  private final int maxSessions;
  private final Map<String, String> bySession = new LinkedHashMap<>(16, 0.75f, true);
  private final Map<String, CompletableFuture<String>> inflight = new ConcurrentHashMap<>();
  private volatile long failedAtMillis = -1;

  public SessionPrompt(String fallback, String promptType) {
    this(fallback, promptType, DEFAULT_MAX_SESSIONS);
  }

  public SessionPrompt(String fallback, String promptType, int maxSessions) {
    this.fallback = fallback;
    this.promptType = promptType;
    this.maxSessions = maxSessions;
  }

  /** True if {@code text} (or the bundled fallback) is already in {@code prompt}. */
  public boolean presentIn(String prompt, String text) {
    return prompt != null && !prompt.isEmpty() && (prompt.contains(text) || prompt.contains(fallback));
  }

  public synchronized void forget(String sessionId) {
    bySession.remove(sessionId);
  }

  public synchronized void clear() {
    bySession.clear();
  }

  /** The session's prompt, fetched on its first turn. With no client, the fallback, unpinned. */
  public String get(String sessionId, ContextClient client) {
    synchronized (this) {
      String pinned = bySession.get(sessionId);
      if (pinned != null) return pinned;
    }
    if (client == null) return fallback;
    long failedAt = failedAtMillis;
    if (failedAt >= 0 && System.currentTimeMillis() - failedAt < FAILURE_COOLDOWN.toMillis()) return pin(sessionId, null);
    // Concurrent first turns of one session share the fetch, so they pin the same text.
    CompletableFuture<String> mine = new CompletableFuture<>();
    CompletableFuture<String> fetching = inflight.putIfAbsent(sessionId, mine);
    if (fetching != null) return fetching.join();
    try {
      String text;
      try {
        text = client.getSystemPrompt(promptType).orElse(null);
      } catch (RuntimeException e) {
        failedAtMillis = System.currentTimeMillis();
        LOG.log(
            Level.WARNING,
            "server-side {0} fetch failed; using bundled fallback for session {1}: {2}",
            promptType,
            sessionId.substring(0, Math.min(8, sessionId.length())),
            String.valueOf(e));
        text = null;
      }
      String value = pin(sessionId, text);
      mine.complete(value);
      return value;
    } catch (RuntimeException e) {
      mine.completeExceptionally(e);
      throw e;
    } finally {
      inflight.remove(sessionId, mine);
    }
  }

  private synchronized String pin(String sessionId, String text) {
    String existing = bySession.get(sessionId);
    if (existing != null) return existing;
    String value = text == null || text.isEmpty() ? fallback : text;
    bySession.put(sessionId, value);
    while (bySession.size() > maxSessions) bySession.remove(bySession.keySet().iterator().next());
    return value;
  }
}
