// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

package io.github.dsouzaanush.agentmemory;

import java.time.Instant;

import io.github.dsouzaanush.agentmemory.api.ContextResponse;

/**
 * Base for adapters built on {@link ContextRuntime}: the shared constructor and
 * the read / mode / lifecycle surface every adapter exposes.
 */
public abstract class RuntimeAdapter implements AutoCloseable {
  protected final ContextRuntime runtime;

  protected RuntimeAdapter(String name, String agentType, AdapterOptions opts) {
    this.runtime = new ContextRuntime(name, agentType, opts);
  }

  public ContextRuntime runtime() {
    return runtime;
  }

  public String agentId() {
    return runtime.agentId();
  }

  public ContextMode contextMode() {
    return runtime.contextMode();
  }

  public void setContextMode(ContextMode mode) {
    runtime.setContextMode(mode);
  }

  /** The conversation's context (null on failure). Without {@code sessionId}, the owner's last-written session. */
  public ContextResponse getContext(String sessionId, CallOptions call) {
    return runtime.getContext(sessionId, call);
  }

  /** The context-pack instruction pinned for the session (server copy, else bundled). */
  public String getContextPackInstruction(String sessionId, CallOptions call) {
    return runtime.getContextPackInstruction(sessionId, call);
  }

  /** Opt-in system-prompt text teaching the agent when to reach for the recall tool. */
  public String contextSystemPromptGuidance() {
    return ToolSpecs.memorySystemPromptGuidance(ToolSpecs.RECALL_TOOL_NAME);
  }

  /** Forget the session's local state and drain its deliveries; frees the id. */
  public void endSession(String sessionId) {
    runtime.endSession(sessionId);
  }

  /** Close {@code auth}'s connection. Final: the auth, and hooks or tools built with it, stop working. */
  public void release(PerCallAuth auth) {
    runtime.release(auth);
  }

  /** Drain pending deliveries and close every connection. Call on shutdown. */
  @Override
  public void close() {
    runtime.close();
  }

  /** The turn's user message, owned by {@code owner}. */
  protected AceRecord userRecord(String sessionId, String turnId, String owner, String text, Instant at) {
    return AceRecord.builder()
        .eventId(turnId + "-user")
        .sessionId(sessionId)
        .agentId(agentId())
        .interactionId(turnId)
        .eventType(AceRecord.USER_MESSAGE)
        .participantId(owner)
        .content(text)
        .timestamp(at)
        .build();
  }

  /** A record the agent produced in the turn, for the caller to finish (content, category, variable). */
  protected AceRecord.Builder agentRecord(String sessionId, String turnId, String eventId, String eventType, Instant at) {
    return AceRecord.builder()
        .eventId(eventId)
        .sessionId(sessionId)
        .agentId(agentId())
        .interactionId(turnId)
        .eventType(eventType)
        .participantId(agentId())
        .timestamp(at);
  }
}
