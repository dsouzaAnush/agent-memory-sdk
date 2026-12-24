// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

package io.github.dsouzaanush.agentmemory;

import io.github.dsouzaanush.agentmemory.api.OwnerType;

/** One auth's connection inside an adapter: its client and the owner type its calls use. */
public final class Connection {
  private final String key;
  private final ContextClient client;
  private final OwnerType ownerType;
  private volatile boolean closed;

  Connection(String key, ContextClient client, OwnerType ownerType) {
    this.key = key;
    this.client = client;
    this.ownerType = ownerType;
  }

  /** Stable id for maps keyed by connection (never the auth or its token). */
  public String key() {
    return key;
  }

  public ContextClient client() {
    return client;
  }

  public OwnerType ownerType() {
    return ownerType;
  }

  public boolean closed() {
    return closed;
  }

  void markClosed() {
    closed = true;
  }
}
