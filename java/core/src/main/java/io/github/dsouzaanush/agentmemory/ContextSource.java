// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

package io.github.dsouzaanush.agentmemory;

import java.util.List;

/** Anything that can read a session back as records (Python's {@code ContextSource} protocol). */
public interface ContextSource {
  String agentId();

  Capabilities capabilities();

  /** Every record of {@code sessionId}, in chronological order. */
  List<AceRecord> snapshot(String sessionId);
}
