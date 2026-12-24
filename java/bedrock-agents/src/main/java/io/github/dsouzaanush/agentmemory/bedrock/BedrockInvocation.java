// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

package io.github.dsouzaanush.agentmemory.bedrock;

import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import software.amazon.awssdk.services.bedrockagentruntime.model.ResponseStream;
import software.amazon.awssdk.services.bedrockagentruntime.model.SessionState;

/**
 * One {@code InvokeAgent} call, in the shape the Python adapter reads: the
 * request's {@code inputText} and {@code sessionState} (only its
 * return-control results are read) and the events it streamed, each
 * {@code {"chunk" | "trace" | "returnControl" | "files": {...}}} with wire
 * member names, {@code byte[]} blobs and {@link java.time.Instant} times.
 * Build one from SDK objects with {@link #of}.
 */
public record BedrockInvocation(String inputText, Map<String, Object> sessionState, List<Map<String, Object>> events) {
  public BedrockInvocation {
    sessionState = sessionState == null ? Map.of() : sessionState;
    events = events == null ? List.of() : List.copyOf(events);
  }

  /** From the request you sent and the events you collected. */
  public static BedrockInvocation of(String inputText, SessionState sessionState, List<? extends ResponseStream> events) {
    return withState(inputText, Shapes.pojo(sessionState), events);
  }

  /** {@link #of} with the session state already shaped. */
  static BedrockInvocation withState(String inputText, Map<String, Object> sessionState, List<? extends ResponseStream> events) {
    List<Map<String, Object>> shaped = new ArrayList<>();
    for (ResponseStream event : events) {
      Map<String, Object> e = Shapes.event(event);
      if (e != null) shaped.add(e);
    }
    return new BedrockInvocation(inputText, sessionState, shaped);
  }
}
