// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

package io.github.dsouzaanush.agentmemory;

import io.github.dsouzaanush.agentmemory.api.OwnerType;
import java.time.Duration;
import java.util.Map;
import java.util.Objects;

/**
 * Agent settings every adapter accepts. An adapter holds no credentials: every
 * Beacon call takes its own auth (see {@link CallOptions}).
 */
public final class AdapterOptions {
  final String agentId;
  final String dataspace;
  final OwnerType ownerType;
  final ContextMode contextMode;
  final Map<String, Object> agentParticipantVariable;
  final IngestionCallbacks callbacks;
  final Duration timeout;
  final Transport transport;
  final Duration contextPackCatalogTtl;

  private AdapterOptions(Builder b) {
    if (b.agentId == null || b.agentId.isEmpty()) throw new IllegalArgumentException("agentId is required");
    if (b.contextPackCatalogTtl != null && b.contextPackCatalogTtl.isNegative()) {
      throw new IllegalArgumentException("contextPackCatalogTtl must be >= 0, got " + b.contextPackCatalogTtl);
    }
    this.agentId = b.agentId;
    this.dataspace = b.dataspace;
    this.ownerType = b.ownerType;
    this.contextMode = b.contextMode == null ? ContextMode.AUTO : b.contextMode;
    this.agentParticipantVariable = b.agentParticipantVariable;
    this.callbacks = b.callbacks;
    this.timeout = b.timeout;
    this.transport = b.transport;
    this.contextPackCatalogTtl = b.contextPackCatalogTtl;
  }

  public static Builder builder(String agentId) {
    return new Builder().agentId(agentId);
  }

  public String agentId() {
    return agentId;
  }

  /** Builder for {@link AdapterOptions}. */
  public static final class Builder {
    private String agentId;
    private String dataspace;
    private OwnerType ownerType;
    private ContextMode contextMode;
    private Map<String, Object> agentParticipantVariable;
    private IngestionCallbacks callbacks;
    private Duration timeout;
    private Transport transport;
    private Duration contextPackCatalogTtl;

    private Builder() {}

    /** The registered agent id. Required. */
    public Builder agentId(String value) {
      agentId = value;
      return this;
    }

    /** Beacon dataspace. Default: {@code CDP_DATASPACE}, else {@code default}. */
    public Builder dataspace(String value) {
      dataspace = value;
      return this;
    }

    /** Overrides each auth's owner type ({@code individual} for ContextAuth / ApiKeyAuth, {@code employee} for UserContextAuth). */
    public Builder ownerType(OwnerType value) {
      ownerType = value;
      return this;
    }

    /** Default {@link ContextMode#AUTO}. */
    public Builder contextMode(ContextMode value) {
      contextMode = value;
      return this;
    }

    /** Full override of Beacon's AiAgentParticipant label. Default: the adapter's framework label and the agent id. */
    public Builder agentParticipantVariable(Map<String, Object> value) {
      agentParticipantVariable = value;
      return this;
    }

    public Builder callbacks(IngestionCallbacks value) {
      callbacks = value;
      return this;
    }

    /** Per-request timeout. Default 10 s. */
    public Builder timeout(Duration value) {
      timeout = value;
      return this;
    }

    public Builder transport(Transport value) {
      transport = Objects.requireNonNull(value, "transport");
      return this;
    }

    /**
     * How long the context-pack catalog is reused before a mid-session refetch.
     * Unset (default): fetched only when a session opens; zero: every turn.
     * Python's {@code context_pack_catalog_ttl_s}.
     */
    public Builder contextPackCatalogTtl(Duration value) {
      contextPackCatalogTtl = value;
      return this;
    }

    public AdapterOptions build() {
      return new AdapterOptions(this);
    }
  }
}
