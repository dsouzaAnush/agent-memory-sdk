// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

package io.github.dsouzaanush.agentmemory.api;

import java.util.List;
import java.util.Map;

/** One page of {@code GET /api/v1/agentic/runtime-context-packs} (preview). */
public record ContextPackPage(List<Map<String, Object>> contextPacks, Boolean hasMore) {}
