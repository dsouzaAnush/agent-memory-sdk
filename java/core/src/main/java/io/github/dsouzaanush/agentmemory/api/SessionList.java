// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

package io.github.dsouzaanush.agentmemory.api;

import java.util.List;

/** One page of {@code GET .../sessions}. */
public record SessionList(String conversationId, List<SessionSummary> sessions, String nextPageToken) {}
