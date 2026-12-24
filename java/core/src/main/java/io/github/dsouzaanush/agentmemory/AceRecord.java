// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

package io.github.dsouzaanush.agentmemory;

import io.github.dsouzaanush.agentmemory.api.Attachment;
import java.time.Instant;
import java.time.LocalDateTime;
import java.time.OffsetDateTime;
import java.time.ZoneOffset;
import java.time.format.DateTimeParseException;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Objects;

/**
 * The normalized event every adapter emits: the Python {@code Record}
 * ({@code src/agentic_context/models.py}). Fields map to the Beacon entry:
 * {@code eventType} is {@code type}, {@code participantId} is
 * {@code participantId}, and so on. {@code eventId} and {@code metadata} stay local.
 *
 * <p>{@code eventType} is one of {@code user_message}, {@code agent_response},
 * {@code agent_reasoning}, {@code tool_call} or {@code tool_result};
 * {@code category} is {@code Message} (text in {@code content}) or {@code Trace}
 * (details in {@code variable}: {@code Name}, {@code InputValueText},
 * {@code OutputValueText}).
 */
public record AceRecord(
    String eventId,
    String sessionId,
    String agentId,
    String eventType,
    String participantId,
    String content,
    String category,
    String interactionId,
    Map<String, Object> variable,
    String contentType,
    List<Attachment> attachments,
    Instant timestamp,
    Map<String, Object> metadata) {

  public static final String USER_MESSAGE = "user_message";
  public static final String AGENT_RESPONSE = "agent_response";
  public static final String AGENT_REASONING = "agent_reasoning";
  public static final String TOOL_CALL = "tool_call";
  public static final String TOOL_RESULT = "tool_result";
  public static final String MESSAGE = "Message";
  public static final String TRACE = "Trace";

  public AceRecord {
    Objects.requireNonNull(eventId, "eventId");
    Objects.requireNonNull(sessionId, "sessionId");
    Objects.requireNonNull(agentId, "agentId");
    Objects.requireNonNull(eventType, "eventType");
    Objects.requireNonNull(timestamp, "timestamp");
    category = category == null ? MESSAGE : category;
    // Insertion order and null values are kept, as in a Python dict.
    variable = variable == null ? null : Collections.unmodifiableMap(new LinkedHashMap<>(variable));
    attachments = attachments == null ? null : List.copyOf(attachments);
    metadata = metadata == null ? Map.of() : Collections.unmodifiableMap(new LinkedHashMap<>(metadata));
  }

  public static Builder builder() {
    return new Builder();
  }

  /** A builder holding this record's fields, to derive a changed copy. */
  public Builder toBuilder() {
    Builder b = new Builder();
    b.eventId = eventId;
    b.sessionId = sessionId;
    b.agentId = agentId;
    b.eventType = eventType;
    b.participantId = participantId;
    b.content = content;
    b.category = category;
    b.interactionId = interactionId;
    b.variable = variable;
    b.contentType = contentType;
    b.attachments = attachments;
    b.timestamp = timestamp;
    b.metadata = metadata;
    return b;
  }

  /**
   * Parse an ISO 8601 timestamp. A value without an offset is UTC, as in Python
   * (a naive datetime is stamped UTC), never local time.
   */
  public static Instant parseTimestamp(String value) {
    try {
      return OffsetDateTime.parse(value).toInstant();
    } catch (DateTimeParseException withoutOffset) {
      try {
        return LocalDateTime.parse(value).toInstant(ZoneOffset.UTC);
      } catch (DateTimeParseException e) {
        throw new IllegalArgumentException("Invalid timestamp: " + value, e);
      }
    }
  }

  /** Builder for {@link AceRecord}. {@code timestamp} defaults to now. */
  public static final class Builder {
    private String eventId;
    private String sessionId;
    private String agentId;
    private String eventType;
    private String participantId;
    private String content;
    private String category;
    private String interactionId;
    private Map<String, Object> variable;
    private String contentType;
    private List<Attachment> attachments;
    private Instant timestamp;
    private Map<String, Object> metadata;

    private Builder() {}

    public Builder eventId(String value) {
      eventId = value;
      return this;
    }

    public Builder sessionId(String value) {
      sessionId = value;
      return this;
    }

    public Builder agentId(String value) {
      agentId = value;
      return this;
    }

    public Builder eventType(String value) {
      eventType = value;
      return this;
    }

    public Builder participantId(String value) {
      participantId = value;
      return this;
    }

    public Builder content(String value) {
      content = value;
      return this;
    }

    public Builder category(String value) {
      category = value;
      return this;
    }

    public Builder interactionId(String value) {
      interactionId = value;
      return this;
    }

    public Builder variable(Map<String, Object> value) {
      variable = value;
      return this;
    }

    public Builder contentType(String value) {
      contentType = value;
      return this;
    }

    public Builder attachments(List<Attachment> value) {
      attachments = value;
      return this;
    }

    public Builder timestamp(Instant value) {
      timestamp = value;
      return this;
    }

    /** An ISO 8601 string; one without an offset is UTC. */
    public Builder timestamp(String value) {
      timestamp = parseTimestamp(value);
      return this;
    }

    public Builder metadata(Map<String, Object> value) {
      metadata = value;
      return this;
    }

    public AceRecord build() {
      return new AceRecord(
          eventId,
          sessionId,
          agentId,
          eventType,
          participantId,
          content,
          category,
          interactionId,
          variable,
          contentType,
          attachments,
          timestamp == null ? Instant.now() : timestamp,
          metadata);
    }
  }
}
