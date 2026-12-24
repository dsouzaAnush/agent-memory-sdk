// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

package io.github.dsouzaanush.agentmemory;

import java.time.Instant;
import java.util.ArrayList;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * Responses items ({@code message}, {@code reasoning}, {@code function_call},
 * {@code function_call_output}) and their records, as Python's
 * {@code RecordTransformer} maps the items {@code ItemsAdapterBase} posts. For
 * adapters that build items from their framework's turns.
 */
public final class ResponsesItems {
  /** How many call ids {@link #toolNameCache()} remembers. */
  public static final int MAX_TOOL_NAMES = 10_000;

  private ResponsesItems() {}

  /**
   * A thread-safe call id → tool name map that keeps the newest
   * {@link #MAX_TOOL_NAMES}, for an adapter to share across
   * {@link #toRecords} calls so a result posted after its call still has a Name.
   */
  public static Map<String, String> toolNameCache() {
    return Collections.synchronizedMap(
        new LinkedHashMap<>() {
          private static final long serialVersionUID = 1L;

          @Override
          protected boolean removeEldestEntry(Map.Entry<String, String> eldest) {
            return size() > MAX_TOOL_NAMES;
          }
        });
  }

  /** A {@code message} item; {@code timestamp} is an {@link Instant} or an ISO 8601 string. */
  public static Map<String, Object> message(String role, String content, String id, Object timestamp) {
    Map<String, Object> item = new LinkedHashMap<>();
    item.put("type", "message");
    item.put("role", role);
    item.put("content", content);
    item.put("id", id);
    item.put("timestamp", timestamp);
    return item;
  }

  /** A {@code function_call} item. */
  public static Map<String, Object> functionCall(String callId, String name, String arguments) {
    Map<String, Object> item = new LinkedHashMap<>();
    item.put("type", "function_call");
    item.put("call_id", callId);
    item.put("name", name);
    item.put("arguments", arguments);
    return item;
  }

  /** A {@code function_call_output} item. */
  public static Map<String, Object> functionCallOutput(String callId, String output) {
    Map<String, Object> item = new LinkedHashMap<>();
    item.put("type", "function_call_output");
    item.put("call_id", callId);
    item.put("output", output);
    return item;
  }

  /**
   * Records for {@code items}: user messages are the owner's, assistant
   * messages the agent's replies (reasoning when sent with a tool call), and
   * calls, results and reasoning are Traces. An item's {@code timestamp} is an
   * {@link Instant} or an ISO 8601 string (now when absent).
   *
   * @param toolNames call id to tool name, shared across calls (as the Python
   *     adapter's transformer is), so a result posted after its call still has a Name
   */
  public static List<AceRecord> toRecords(
      List<Map<String, Object>> items, String sessionId, String agentId, String ownerId, String interactionId, Map<String, String> toolNames) {
    List<AceRecord> out = new ArrayList<>();
    int fallback = 0;
    for (int i = 0; i < items.size(); i++) {
      Map<String, Object> item = items.get(i);
      Object type = item.get("type");
      Object when = item.get("timestamp");
      Instant at = when instanceof Instant t ? t : when instanceof String s ? AceRecord.parseTimestamp(s) : Instant.now();
      AceRecord.Builder r = AceRecord.builder().sessionId(sessionId).agentId(agentId).interactionId(interactionId).timestamp(at).participantId(agentId);
      String id = text(item.get("id"));
      if ("function_call".equals(type)) {
        String callId = text(item.get("call_id"));
        String name = text(item.get("name"));
        if (!callId.isEmpty()) toolNames.put(callId, name);
        String eventId = callId.isEmpty() ? fallbackId(sessionId, interactionId, fallback++, "fc") : callId;
        out.add(r.eventId(eventId).eventType(AceRecord.TOOL_CALL).category(AceRecord.TRACE).variable(variable("Name", name, "InputValueText", text(item.get("arguments")))).build());
      } else if ("function_call_output".equals(type)) {
        String callId = text(item.get("call_id"));
        String eventId = callId.isEmpty() ? fallbackId(sessionId, interactionId, fallback++, "fco") : callId + "-out";
        String name = toolNames.getOrDefault(callId, "");
        out.add(r.eventId(eventId).eventType(AceRecord.TOOL_RESULT).category(AceRecord.TRACE).variable(variable("Name", name, "OutputValueText", text(item.get("output")))).build());
      } else if ("reasoning".equals(type)) {
        String content = text(item.get("content"));
        if (content.isEmpty()) continue;
        String eventId = id.isEmpty() ? fallbackId(sessionId, interactionId, fallback++, "r") : id;
        out.add(r.eventId(eventId).eventType(AceRecord.AGENT_REASONING).category(AceRecord.TRACE).variable(variable("OutputValueText", content)).build());
      } else if ("message".equals(type)) {
        String content = text(item.get("content"));
        if (content.isEmpty()) continue;
        Object role = item.get("role");
        if ("user".equals(role)) {
          String eventId = id.isEmpty() ? fallbackId(sessionId, interactionId, fallback++, "u") : id;
          out.add(r.eventId(eventId).eventType(AceRecord.USER_MESSAGE).participantId(ownerId).content(content).build());
        } else if ("assistant".equals(role)) {
          String eventId = id.isEmpty() ? fallbackId(sessionId, interactionId, fallback++, "a") : id;
          if (precedesToolCall(items, i)) {
            out.add(r.eventId(eventId).eventType(AceRecord.AGENT_REASONING).category(AceRecord.TRACE).variable(variable("OutputValueText", content)).build());
          } else {
            out.add(r.eventId(eventId).eventType(AceRecord.AGENT_RESPONSE).content(content).build());
          }
        }
      }
    }
    return out;
  }

  /** An assistant message whose next non-reasoning item is a tool call was sent with that call: it is reasoning. */
  private static boolean precedesToolCall(List<Map<String, Object>> items, int i) {
    for (int j = i + 1; j < items.size(); j++) {
      Object type = items.get(j).get("type");
      if ("reasoning".equals(type)) continue;
      return "function_call".equals(type);
    }
    return false;
  }

  private static String fallbackId(String sessionId, String interactionId, int idx, String suffix) {
    return "msg-" + sessionId + "-" + (interactionId == null ? "snap" : interactionId) + "-" + idx + "-" + suffix;
  }

  private static Map<String, Object> variable(String... kv) {
    Map<String, Object> out = new LinkedHashMap<>();
    for (int i = 0; i < kv.length; i += 2) out.put(kv[i], kv[i + 1]);
    return out;
  }

  private static String text(Object value) {
    return value == null ? "" : PyJson.toText(value);
  }
}
