// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

package io.github.dsouzaanush.agentmemory;

import io.github.dsouzaanush.agentmemory.api.OwnerType;
import java.time.Duration;
import java.util.ArrayList;
import java.util.Collections;
import java.util.IdentityHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.WeakHashMap;
import java.util.function.Consumer;

/**
 * The per-call connections of one adapter (the Python {@code _connections.py}).
 *
 * <p>One adapter instance serves every user and holds no credentials: every
 * Beacon call passes its own auth, and goes through that auth's own connection,
 * opened on first use. The app owns each auth's lifetime: once
 * {@link #release} ran, that auth object is done for the adapter (tools built
 * with it included); the user's next visit brings a new auth. Thread-safe.
 */
public final class AdapterConnections {
  private final String name;
  private final String dataspace;
  private final OwnerType ownerType;
  private final Duration timeout;
  private final Transport transport;
  private final Consumer<Connection> onClose;
  private final Map<PerCallAuth, Connection> conns = new IdentityHashMap<>();
  /** Identity-keyed: the auth classes do not override equals. */
  private final Set<Object> releasedAuths = Collections.newSetFromMap(new WeakHashMap<>());
  private volatile boolean closed;
  private int next;

  AdapterConnections(
      String name, String dataspace, OwnerType ownerType, Duration timeout, Transport transport, Consumer<Connection> onClose) {
    this.name = name;
    // Explicit option, else CDP_DATASPACE, else "default"; empty strings count as missing.
    String env = System.getenv("CDP_DATASPACE");
    this.dataspace = dataspace != null && !dataspace.isEmpty() ? dataspace : env != null && !env.isEmpty() ? env : "default";
    this.ownerType = ownerType;
    this.timeout = timeout;
    this.transport = transport;
    this.onClose = onClose;
  }

  public boolean closed() {
    return closed;
  }

  /** Throws if the adapter is closed or {@code auth} was released. */
  public synchronized void checkUsable(Object auth) {
    if (closed) throw new IllegalStateException(name + ": the adapter is closed");
    if (auth != null && releasedAuths.contains(auth)) {
      throw new IllegalStateException(name + ": this auth was released; build a new one for the user's next visit");
    }
  }

  /** True if {@code auth} can no longer be used (released, or the adapter closed). */
  public synchronized boolean gone(Object auth) {
    return closed || (auth != null && releasedAuths.contains(auth));
  }

  /** {@code auth}'s connection, opened on first use. */
  public synchronized Connection connection(PerCallAuth auth) {
    checkUsable(auth);
    return conns.computeIfAbsent(
        auth,
        a ->
            new Connection(
                "conn-" + (++next),
                ContextClient.builder().auth(a).dataspace(dataspace).timeout(timeout).transport(transport).build(),
                ownerType != null ? ownerType : a.defaultOwnerType()));
  }

  /** Every open connection. */
  public synchronized List<Connection> live() {
    return new ArrayList<>(conns.values());
  }

  /** Close {@code auth}'s connection. Final: the auth (and tools built with it) can't be used afterwards. */
  public void release(Object auth) {
    Connection conn;
    synchronized (this) {
      if (auth != null) releasedAuths.add(auth);
      conn = auth instanceof PerCallAuth a ? conns.remove(a) : null;
    }
    if (conn != null) closeConnection(conn);
  }

  /** Close every connection; the adapter can't be used afterwards. */
  public void close() {
    List<Connection> all;
    synchronized (this) {
      closed = true;
      all = new ArrayList<>(conns.values());
      conns.clear();
    }
    for (Connection conn : all) closeConnection(conn);
  }

  private void closeConnection(Connection conn) {
    conn.markClosed();
    if (onClose != null) onClose.accept(conn);
  }
}
