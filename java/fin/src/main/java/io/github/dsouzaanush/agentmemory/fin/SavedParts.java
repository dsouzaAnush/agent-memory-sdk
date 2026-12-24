// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

package io.github.dsouzaanush.agentmemory.fin;

import java.util.List;

/**
 * Which Intercom parts have been posted, per conversation. Back it with your
 * database to share it across workers. The adapter reads it, queues the new
 * parts for posting, then adds them, before the background post completes. So
 * delivery is neither exactly-once nor at-least-once: two processes handling
 * the same webhook can both post a part, and a crash after the add can lose
 * one. See {@code typescript/formal/fin_store_model.py}.
 */
public interface SavedParts {
  /** The ids in {@code partIds} not posted yet (Python's {@code new}, a Java keyword). */
  List<String> unsent(String sessionId, List<String> partIds);

  void add(String sessionId, List<String> partIds);

  /** Drop the conversation's record; called by {@link FinAdapter#endSession}. Default: nothing. */
  default void forget(String sessionId) {}
}
