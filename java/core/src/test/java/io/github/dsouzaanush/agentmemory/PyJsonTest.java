// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

package io.github.dsouzaanush.agentmemory;

import static org.junit.jupiter.api.Assertions.assertEquals;

import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import org.junit.jupiter.api.Test;

/** Python's json.dumps and str() output (values from CPython 3.12), which the catalog block and pack params must match. */
class PyJsonTest {
  @Test
  void floatsAreWrittenAsPythonReprWritesThem() {
    Object[][] cases = {
      {1.3462177819726015e-5, "1.3462177819726015e-05"},
      {-2.5e-5, "-2.5e-05"},
      {1e-7, "1e-07"},
      {0.0001, "0.0001"},
      {0.00012, "0.00012"},
      {0.5, "0.5"},
      {1e21, "1e+21"},
      {8.095131334082935e84, "8.095131334082935e+84"},
      {1e16, "1e+16"},
      {2.0, "2.0"},
      {123, "123"},
      {10000000000000000L, "10000000000000000"},
    };
    for (Object[] c : cases) assertEquals(c[1], PyJson.dumps(c[0]), String.valueOf(c[0]));
  }

  @Test
  void dumpsEscapesNonAsciiAndUsesPythonSeparators() {
    Map<String, Object> value = new LinkedHashMap<>();
    value.put("name", "Café ☕");
    value.put("tags", List.of(true, false));
    value.put("none", null);
    assertEquals("{\"name\": \"Caf\\u00e9 \\u2615\", \"tags\": [true, false], \"none\": null}", PyJson.dumps(value));
  }

  @Test
  void strIsPythonsReprForContainers() {
    Map<String, Object> value = new LinkedHashMap<>();
    value.put("a", true);
    value.put("b", List.of(1, "x", 2.5));
    value.put("c", null);
    assertEquals("{'a': True, 'b': [1, 'x', 2.5], 'c': None}", PyJson.str(value));
    assertEquals("it's", PyJson.str("it's"));
    assertEquals("[\"it's\"]", PyJson.str(List.of("it's")));
    assertEquals("True", PyJson.str(true));
  }
}
