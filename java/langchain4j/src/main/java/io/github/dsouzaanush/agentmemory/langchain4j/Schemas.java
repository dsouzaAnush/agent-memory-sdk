// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

package io.github.dsouzaanush.agentmemory.langchain4j;

import dev.langchain4j.agent.tool.ToolSpecification;
import dev.langchain4j.model.chat.request.json.JsonAnyOfSchema;
import dev.langchain4j.model.chat.request.json.JsonArraySchema;
import dev.langchain4j.model.chat.request.json.JsonBooleanSchema;
import dev.langchain4j.model.chat.request.json.JsonIntegerSchema;
import dev.langchain4j.model.chat.request.json.JsonNullSchema;
import dev.langchain4j.model.chat.request.json.JsonNumberSchema;
import dev.langchain4j.model.chat.request.json.JsonObjectSchema;
import dev.langchain4j.model.chat.request.json.JsonSchemaElement;
import dev.langchain4j.model.chat.request.json.JsonStringSchema;
import io.github.dsouzaanush.agentmemory.ToolSpecs;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;

/** The shared tool contract's JSON schemas as LangChain4j schema elements. */
final class Schemas {
  private Schemas() {}

  static ToolSpecification toolSpecification(ToolSpecs.ToolSpec spec) {
    return ToolSpecification.builder()
        .name(spec.name())
        .description(spec.description())
        .parameters((JsonObjectSchema) element(spec.parameters()))
        .build();
  }

  /** Covers what the tool contract uses: objects, scalars, arrays, anyOf and null. */
  @SuppressWarnings("unchecked")
  static JsonSchemaElement element(Map<String, Object> schema) {
    String description = (String) schema.get("description");
    if (schema.get("anyOf") instanceof List<?> anyOf) {
      List<JsonSchemaElement> options = new ArrayList<>();
      for (Object option : anyOf) options.add(element((Map<String, Object>) option));
      return JsonAnyOfSchema.builder().description(description).anyOf(options).build();
    }
    Object type = schema.get("type");
    if (type == null) throw new IllegalArgumentException("unsupported tool schema (no type): " + schema);
    return switch (String.valueOf(type)) {
      case "object" -> {
        JsonObjectSchema.Builder object = JsonObjectSchema.builder().description(description);
        Map<String, Object> props = (Map<String, Object>) schema.getOrDefault("properties", Map.of());
        props.forEach((name, prop) -> object.addProperty(name, element((Map<String, Object>) prop)));
        if (schema.get("required") instanceof List<?> required) object.required(required.stream().map(String::valueOf).toList());
        if (schema.get("additionalProperties") instanceof Boolean additional) object.additionalProperties(additional);
        yield object.build();
      }
      case "string" -> JsonStringSchema.builder().description(description).build();
      case "integer" -> JsonIntegerSchema.builder().description(description).build();
      case "number" -> JsonNumberSchema.builder().description(description).build();
      case "boolean" -> JsonBooleanSchema.builder().description(description).build();
      case "null" -> new JsonNullSchema();
      case "array" ->
          JsonArraySchema.builder()
              .description(description)
              .items(schema.get("items") instanceof Map<?, ?> items ? element((Map<String, Object>) items) : null)
              .build();
      default -> throw new IllegalArgumentException("unsupported tool schema type: " + type);
    };
  }
}
