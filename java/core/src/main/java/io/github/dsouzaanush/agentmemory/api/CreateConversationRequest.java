// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

package io.github.dsouzaanush.agentmemory.api;

import com.fasterxml.jackson.annotation.JsonInclude;
import java.util.Map;

/** {@code POST /api/v1/agentic/conversations}. */
@JsonInclude(JsonInclude.Include.NON_NULL)
public record CreateConversationRequest(
    String conversationId,
    String conversationOwnerId,
    OwnerType ownerType,
    String name,
    Channel channel,
    Map<String, String> variable) {}
