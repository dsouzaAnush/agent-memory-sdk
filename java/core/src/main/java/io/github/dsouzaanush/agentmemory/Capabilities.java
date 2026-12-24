// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

package io.github.dsouzaanush.agentmemory;

/** Which memory tiers an adapter's {@code snapshot} can see: in-session state, persisted state, or both. */
public record Capabilities(boolean working, boolean persistent) {}
