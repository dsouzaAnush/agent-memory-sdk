// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

package io.github.dsouzaanush.agentmemory.bedrock;

import java.util.List;
import software.amazon.awssdk.services.bedrockagentruntime.model.ResponseStream;
import software.amazon.awssdk.services.bedrockagentruntime.model.ReturnControlPayload;

/**
 * One {@link BedrockAgentsAdapter#invoke}: the answer, every raw event, and any
 * return control left for the caller (calls to your own action groups), else null.
 */
public record BedrockAgentTurn(String text, String sessionId, List<ResponseStream> events, ReturnControlPayload returnControl) {
  public BedrockAgentTurn {
    events = events == null ? List.of() : List.copyOf(events);
  }
}
