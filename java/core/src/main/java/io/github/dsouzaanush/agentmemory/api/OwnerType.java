// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

package io.github.dsouzaanush.agentmemory.api;

import com.fasterxml.jackson.annotation.JsonCreator;
import com.fasterxml.jackson.annotation.JsonValue;
import java.util.Locale;

/** Who owns a conversation: an end customer ({@code individual}) or a signed-in employee. */
public enum OwnerType {
  INDIVIDUAL("individual"),
  EMPLOYEE("employee");

  private final String wire;

  OwnerType(String wire) {
    this.wire = wire;
  }

  /** The value sent on the wire. */
  @JsonValue
  public String wire() {
    return wire;
  }

  /** Parse a wire value, ignoring case and surrounding whitespace. */
  @JsonCreator
  public static OwnerType of(String value) {
    String normalized = value == null ? "" : value.trim().toLowerCase(Locale.ROOT);
    for (OwnerType type : values()) {
      if (type.wire.equals(normalized)) return type;
    }
    throw new IllegalArgumentException("ownerType must be \"individual\" or \"employee\"; got " + value);
  }

  @Override
  public String toString() {
    return wire;
  }
}
