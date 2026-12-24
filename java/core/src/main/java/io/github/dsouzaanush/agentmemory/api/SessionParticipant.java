// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

package io.github.dsouzaanush.agentmemory.api;

import com.fasterxml.jackson.annotation.JsonInclude;
import java.util.Map;

/**
 * A participant, as session create and add-participants take it. The SDKs always
 * send {@code endTime} (null while the participant is active) and a
 * {@code variable} block (the agent participant label), as the Python SDK does.
 */
@JsonInclude(JsonInclude.Include.NON_NULL)
public record SessionParticipant(
    String id,
    String type,
    String role,
    String startTime,
    @JsonInclude(JsonInclude.Include.ALWAYS) String endTime,
    String orgId,
    Map<String, Object> variable) {}
