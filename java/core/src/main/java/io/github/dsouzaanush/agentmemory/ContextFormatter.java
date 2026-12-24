// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

package io.github.dsouzaanush.agentmemory;

import io.github.dsouzaanush.agentmemory.api.ContextEntry;
import io.github.dsouzaanush.agentmemory.api.ContextResponse;

/** Renders a context payload as prompt text. */
@FunctionalInterface
public interface ContextFormatter {
  String format(ContextResponse context);

  /**
   * The default block: {@code [Context from prior conversations]} and one
   * {@code - [sourceType] entry} line per item; "" when there is none.
   */
  static ContextFormatter standard() {
    return context -> {
      if (context == null || context.entries().isEmpty()) return "";
      StringBuilder out = new StringBuilder("[Context from prior conversations]");
      for (ContextEntry entry : context.entries()) {
        Object value = entry.entry();
        String content;
        if (value == null) content = "";
        else if (value instanceof String s) content = s;
        else content = prettyJson(value);
        out.append("\n- [").append(entry.sourceType() == null ? "Unknown" : entry.sourceType()).append("] ").append(content);
      }
      return out.toString();
    };
  }

  private static String prettyJson(Object value) {
    try {
      return Json.MAPPER.writerWithDefaultPrettyPrinter().writeValueAsString(value);
    } catch (com.fasterxml.jackson.core.JsonProcessingException e) {
      return String.valueOf(value);
    }
  }
}
