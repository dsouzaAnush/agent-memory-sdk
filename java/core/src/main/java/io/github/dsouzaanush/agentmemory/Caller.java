// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

package io.github.dsouzaanush.agentmemory;

/** Ingestion-side identity: the conversation owner and the agent. */
public record Caller(String ownerId, String agentId) {}
