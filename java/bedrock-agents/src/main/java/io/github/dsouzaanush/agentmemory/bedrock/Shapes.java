// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

package io.github.dsouzaanush.agentmemory.bedrock;

import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import software.amazon.awssdk.core.SdkBytes;
import software.amazon.awssdk.core.SdkField;
import software.amazon.awssdk.core.SdkPojo;
import software.amazon.awssdk.core.document.Document;
import software.amazon.awssdk.core.util.SdkAutoConstructList;
import software.amazon.awssdk.core.util.SdkAutoConstructMap;
import software.amazon.awssdk.services.bedrockagentruntime.model.ResponseStream;

/**
 * AWS SDK v2 model objects in the shape boto3 gives Python: wire member names,
 * unset members left out, {@code byte[]} for blobs, {@link java.time.Instant}
 * for timestamps. The mapping and {@link BedrockAgentsAdapter#turnKey} read this shape.
 */
final class Shapes {
  private Shapes() {}

  /** One stream event as {@code {"chunk" | "trace" | "returnControl" | "files": {...}}}; null for an event this SDK doesn't know. */
  static Map<String, Object> event(ResponseStream event) {
    ResponseStream.EventType type = event.sdkEventType();
    if (type == null || type == ResponseStream.EventType.UNKNOWN_TO_SDK_VERSION) return null;
    Map<String, Object> out = new LinkedHashMap<>();
    out.put(type.toString(), value(event));
    return out;
  }

  @SuppressWarnings("unchecked")
  static Map<String, Object> pojo(SdkPojo pojo) {
    return pojo == null ? new LinkedHashMap<>() : (Map<String, Object>) value(pojo);
  }

  static Object value(Object v) {
    if (v instanceof SdkPojo pojo) {
      Map<String, Object> out = new LinkedHashMap<>();
      for (SdkField<?> field : pojo.sdkFields()) {
        Object member = field.getValueOrDefault(pojo);
        if (member == null || member instanceof SdkAutoConstructList || member instanceof SdkAutoConstructMap) continue;
        out.put(field.locationName(), value(member));
      }
      return out;
    }
    if (v instanceof SdkBytes bytes) return bytes.asByteArray();
    if (v instanceof Document doc) return document(doc);
    if (v instanceof List<?> list) {
      List<Object> out = new ArrayList<>(list.size());
      for (Object item : list) out.add(value(item));
      return out;
    }
    if (v instanceof Map<?, ?> map) {
      Map<String, Object> out = new LinkedHashMap<>();
      map.forEach((k, item) -> out.put(String.valueOf(k), value(item)));
      return out;
    }
    return v;
  }

  private static Object document(Document doc) {
    if (doc.isNull()) return null;
    if (doc.isMap()) return value(doc.asMap());
    if (doc.isList()) return value(doc.asList());
    if (doc.isNumber()) {
      java.math.BigDecimal number = doc.asNumber().bigDecimalValue();
      return number.scale() <= 0 ? number.toBigInteger() : number;
    }
    if (doc.isBoolean()) return doc.asBoolean();
    return doc.asString();
  }
}
