// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

package io.github.dsouzaanush.agentmemory.api;

/** Where a conversation happens, e.g. {@code {type: "web", id: "agent-sdk"}}. */
public record Channel(String type, String id) {}
