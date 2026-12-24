// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

package io.github.dsouzaanush.agentmemory;

import com.fasterxml.jackson.core.type.TypeReference;
import java.io.IOException;
import java.io.UncheckedIOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.List;
import java.util.Map;

/**
 * The files the Java SDK shares with the others: the golden fixtures generated
 * from the Python SDK (never edited by hand), the OpenAPI spec and the Python
 * surface snapshot.
 */
public final class Fixtures {
  private Fixtures() {}

  public static Path repoRoot() {
    String root = System.getProperty("agentmemory.repoRoot");
    return Path.of(root == null ? "../.." : root).toAbsolutePath().normalize();
  }

  public static Map<String, Object> json(String relative) {
    try {
      return Json.MAPPER.readValue(Files.readString(repoRoot().resolve(relative)), new TypeReference<Map<String, Object>>() {});
    } catch (IOException e) {
      throw new UncheckedIOException(e);
    }
  }

  public static Map<String, Object> fixture(String name) {
    return json("typescript/test/fixtures/" + name);
  }

  @SuppressWarnings("unchecked")
  public static List<Map<String, Object>> cases(Map<String, Object> fixture, String key) {
    return (List<Map<String, Object>>) fixture.get(key);
  }

  @SuppressWarnings("unchecked")
  public static Map<String, Object> map(Object value) {
    return (Map<String, Object>) value;
  }
}
