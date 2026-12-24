// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

package io.github.dsouzaanush.agentmemory;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;

import io.github.dsouzaanush.agentmemory.api.ContextResponse;
import io.github.dsouzaanush.agentmemory.api.OwnerType;
import io.github.dsouzaanush.agentmemory.api.SessionParticipant;
import java.util.Map;
import org.junit.jupiter.api.Test;

class WireModelsTest {
  @Test
  void unknownFieldsSurviveARoundTripWithoutAWrapperKey() {
    ContextResponse parsed = Json.read("{\"contextId\":\"c1\",\"userContext\":[],\"futureField\":{\"a\":1}}", ContextResponse.class);
    assertEquals(Map.of("futureField", Map.of("a", 1)), parsed.additionalProperties());
    Map<String, Object> written = Json.toMap(parsed);
    assertEquals("c1", written.get("contextId"));
    assertEquals(Map.of("a", 1), written.get("futureField"));
    assertFalse(written.containsKey("additionalProperties"));
  }

  @Test
  void ownerTypeUsesTheWireSpelling() {
    assertEquals("\"individual\"", Json.write(OwnerType.INDIVIDUAL));
    assertEquals(OwnerType.EMPLOYEE, Json.read("\"employee\"", OwnerType.class));
  }

  @Test
  void sessionParticipantAlwaysSendsEndTime() {
    Map<String, Object> written = Json.toMap(new SessionParticipant("u1", "User", "Owner", "2026-01-01T00:00:00.000Z", null, null, null));
    assertEquals(true, written.containsKey("endTime"));
    assertFalse(written.containsKey("orgId"));
  }
}
