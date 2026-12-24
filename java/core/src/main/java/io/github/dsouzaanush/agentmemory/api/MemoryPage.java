// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

package io.github.dsouzaanush.agentmemory.api;

import java.util.List;

/** One page of {@code GET /api/v1/agentic/memory}. */
public record MemoryPage(List<MemoryEntry> memories, String nextPageToken) {}
