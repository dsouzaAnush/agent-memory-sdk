// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

package io.github.dsouzaanush.agentmemory.api;

import com.fasterxml.jackson.annotation.JsonInclude;
import java.util.List;
import java.util.Map;

/** {@code POST /api/v1/agentic/conversations/{conversationId}/sessions}. */
@JsonInclude(JsonInclude.Include.NON_NULL)
public record CreateSessionRequest(
    String sessionId,
    String conversationOwnerId,
    OwnerType ownerType,
    List<SessionParticipant> participants,
    Map<String, Object> variable) {}
