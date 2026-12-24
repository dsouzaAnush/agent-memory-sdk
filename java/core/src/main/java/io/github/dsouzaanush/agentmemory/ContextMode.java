// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

package io.github.dsouzaanush.agentmemory;

import java.util.Locale;

/** {@code AUTO} seeds context when a conversation opens; {@code MANUAL} never injects (the recall tool still works). */
public enum ContextMode {
  AUTO,
  MANUAL;

  /** Parse {@code "auto"} or {@code "manual"}, ignoring case and surrounding whitespace. */
  public static ContextMode of(String mode) {
    String normalized = mode == null ? "" : mode.trim().toLowerCase(Locale.ROOT);
    return switch (normalized) {
      case "auto" -> AUTO;
      case "manual" -> MANUAL;
      default -> throw new IllegalArgumentException("contextMode must be one of \"auto\", \"manual\"; got \"" + mode + "\"");
    };
  }

  @Override
  public String toString() {
    return name().toLowerCase(Locale.ROOT);
  }
}
