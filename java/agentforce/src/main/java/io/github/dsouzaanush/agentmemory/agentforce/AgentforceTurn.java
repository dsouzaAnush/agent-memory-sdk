// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

package io.github.dsouzaanush.agentmemory.agentforce;

import java.util.List;
import java.util.Map;

/**
 * One Agent API exchange: the reply text, the raw {@code messages} and the
 * Agent API session it ran in. {@code ended} is set when Agentforce closed the
 * session (a {@code SessionEnded} message).
 */
public record AgentforceTurn(
    String text, String sessionId, String agentforceSessionId, List<Map<String, Object>> messages, boolean ended) {
  public AgentforceTurn {
    messages = messages == null ? List.of() : List.copyOf(messages);
  }

  /** True when Agentforce handed off (an {@code Escalate} message). */
  public boolean escalated() {
    return messages.stream().anyMatch(m -> "Escalate".equals(m.get("type")));
  }
}
