// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

package io.github.dsouzaanush.agentmemory.api;

import com.fasterxml.jackson.annotation.JsonInclude;
import java.util.List;

/** {@code POST /api/v1/agentic/conversations/{conversationId}/entries}. */
@JsonInclude(JsonInclude.Include.NON_NULL)
public record AddEntriesRequest(String sessionId, String conversationOwnerId, List<Entry> entries) {}
