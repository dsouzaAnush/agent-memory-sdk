// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

package io.github.dsouzaanush.agentmemory;

import io.github.dsouzaanush.agentmemory.api.Entry;
import java.time.Instant;
import java.time.ZoneOffset;
import java.time.format.DateTimeFormatter;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/** Record to wire-entry mapping, as {@code SessionManager._to_beacon_entries} does it. */
public final class Entries {
  private static final DateTimeFormatter ACE_TIMESTAMP =
      DateTimeFormatter.ofPattern("uuuu-MM-dd'T'HH:mm:ss.SSS'Z'").withZone(ZoneOffset.UTC);

  /** Beacon reads InputValueText/OutputValueText; legacy names are copied over when the new key is absent. */
  private static final String[][] TRACE_KEY_ALIASES = {
    {"InputValue", "InputValueText"},
    {"OutputValue", "OutputValueText"},
  };

  private Entries() {}

  /**
   * UTC, millisecond precision, {@code Z} suffix ({@code 2026-01-01T12:00:00.000Z}):
   * the only form the Data Cloud transform accepts.
   */
  public static String toAceTimestamp(Instant instant) {
    return ACE_TIMESTAMP.format(instant);
  }

  /** {@link #toAceTimestamp(Instant)} of now. */
  public static String now() {
    return toAceTimestamp(Instant.now());
  }

  /**
   * Map records to wire entries for the conversation owner {@code ownerId}. No
   * {@code id} is sent (Beacon assigns it). An entry whose participant is the
   * owner gets role {@code owner}, every other {@code participant}; a record
   * without a participant is the agent's.
   */
  public static List<Entry> toEntries(List<AceRecord> records, String ownerId) {
    List<Entry> entries = new ArrayList<>(records.size());
    for (AceRecord r : records) {
      String participantId =
          r.participantId() == null || r.participantId().isEmpty() ? r.agentId() : r.participantId();
      entries.add(
          new Entry(
              null,
              participantId,
              r.eventType(),
              participantId.equals(ownerId) ? "owner" : "participant",
              toAceTimestamp(r.timestamp()),
              r.category(),
              r.interactionId() == null || r.interactionId().isEmpty() ? null : r.interactionId(),
              r.content(),
              r.contentType(),
              r.attachments() == null || r.attachments().isEmpty() ? null : r.attachments(),
              r.variable() == null || r.variable().isEmpty() ? null : normalizeTraceVariable(r.variable())));
    }
    return entries;
  }

  private static Map<String, Object> normalizeTraceVariable(Map<String, Object> variable) {
    Map<String, Object> out = new LinkedHashMap<>(variable);
    for (String[] alias : TRACE_KEY_ALIASES) {
      if (!out.containsKey(alias[1]) && out.containsKey(alias[0])) out.put(alias[1], out.get(alias[0]));
    }
    return out;
  }
}
