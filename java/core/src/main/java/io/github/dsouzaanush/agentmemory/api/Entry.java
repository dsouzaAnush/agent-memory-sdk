// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

package io.github.dsouzaanush.agentmemory.api;

import com.fasterxml.jackson.annotation.JsonInclude;
import java.util.List;
import java.util.Map;

/**
 * One conversation entry on the wire. {@code contentType} is sent by the SDKs but
 * not in the published spec yet. No {@code id} is sent, except for lineage.
 */
@JsonInclude(JsonInclude.Include.NON_NULL)
public record Entry(
    String id,
    String participantId,
    String type,
    String role,
    String timestamp,
    String category,
    String interactionId,
    String content,
    String contentType,
    List<Attachment> attachments,
    Map<String, Object> variable) {}
