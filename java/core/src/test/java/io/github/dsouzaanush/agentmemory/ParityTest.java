// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

package io.github.dsouzaanush.agentmemory;

import static org.junit.jupiter.api.Assertions.assertEquals;

import java.lang.reflect.Field;
import java.lang.reflect.Method;
import java.lang.reflect.Modifier;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import org.junit.jupiter.api.Test;

/**
 * Every public Python name (typescript/spec/sdk-surface.json, generated from the
 * Python reference) is ported, marked not applicable, or marked pending in
 * java/parity.json, and every Java name it lists exists. Fix a failure by
 * porting the name or adding an entry with its reason.
 */
class ParityTest {
  private static final String PKG = "io.github.dsouzaanush.agentmemory.";

  @Test
  void javaSdkMatchesThePythonSurface() {
    Map<String, Object> surface = Fixtures.map(Fixtures.json("typescript/spec/sdk-surface.json").get("packages"));
    Map<String, Object> parity = Fixtures.map(Fixtures.json("java/parity.json").get("packages"));
    List<String> gaps = new ArrayList<>();
    for (String pkg : surface.keySet()) {
      if (!parity.containsKey(pkg)) gaps.add("package " + pkg + ": no entry");
    }
    for (String pkg : parity.keySet()) {
      if (!surface.containsKey(pkg)) gaps.add("package " + pkg + ": stale entry (not in the Python surface)");
    }
    for (Map.Entry<String, Object> pkg : parity.entrySet()) {
      Map<String, Object> entry = Fixtures.map(pkg.getValue());
      if (!entry.containsKey("symbols")) {
        if (!hasReason(entry)) gaps.add("package " + pkg.getKey() + ": needs symbols, or an na/pending reason");
        continue;
      }
      Map<String, Object> pySymbols = Fixtures.map(Fixtures.map(surface.get(pkg.getKey())).get("symbols"));
      Map<String, Object> javaSymbols = Fixtures.map(entry.get("symbols"));
      for (String name : pySymbols.keySet()) {
        if (!javaSymbols.containsKey(name)) gaps.add(pkg.getKey() + "." + name + ": no entry");
      }
      for (Map.Entry<String, Object> symbol : javaSymbols.entrySet()) {
        String where = pkg.getKey() + "." + symbol.getKey();
        if (!pySymbols.containsKey(symbol.getKey())) {
          gaps.add(where + ": stale entry");
          continue;
        }
        checkSymbol(where, Fixtures.map(symbol.getValue()), Fixtures.map(pySymbols.get(symbol.getKey())), gaps);
      }
    }
    assertEquals(List.of(), gaps);
  }

  @SuppressWarnings("unchecked")
  private static void checkSymbol(String where, Map<String, Object> entry, Map<String, Object> py, List<String> gaps) {
    if (!entry.containsKey("java")) {
      if (!hasReason(entry)) gaps.add(where + ": needs java, na or pending");
      return;
    }
    String target = (String) entry.get("java");
    Class<?> type = resolveClass(target);
    if (type == null) {
      if (!memberExists(target)) gaps.add(where + ": " + target + " not found");
      return;
    }
    Map<String, Object> overrides = entry.containsKey("methods") ? Fixtures.map(entry.get("methods")) : Map.of();
    for (String method : (List<String>) py.getOrDefault("methods", List.of())) {
      Map<String, Object> override = overrides.containsKey(method) ? Fixtures.map(overrides.get(method)) : Map.of();
      if (hasReason(override)) continue;
      String name = override.containsKey("java") ? (String) override.get("java") : camel(method);
      if (!hasMethod(type, name)) gaps.add(where + "." + method + ": " + type.getSimpleName() + "." + name + "() not found");
    }
    for (String method : overrides.keySet()) {
      if (!((List<String>) py.getOrDefault("methods", List.of())).contains(method)) gaps.add(where + "." + method + ": stale method entry");
    }
  }

  private static boolean hasReason(Map<String, Object> entry) {
    Object na = entry.get("na");
    Object pending = entry.get("pending");
    return (na instanceof String s && !s.isBlank()) || (pending instanceof String p && !p.isBlank());
  }

  /** {@code Class} or {@code Outer.Inner}; null when the last segment is a member. */
  private static Class<?> resolveClass(String name) {
    try {
      return Class.forName(PKG + name.replace('.', '$'));
    } catch (ClassNotFoundException e) {
      return null;
    }
  }

  /** {@code Class.member}: a public static field or method. */
  private static boolean memberExists(String target) {
    int dot = target.lastIndexOf('.');
    if (dot < 0) return false;
    Class<?> owner = resolveClass(target.substring(0, dot));
    String member = target.substring(dot + 1);
    if (owner == null) return false;
    for (Field field : owner.getFields()) {
      if (field.getName().equals(member) && Modifier.isStatic(field.getModifiers())) return true;
    }
    for (Method method : owner.getMethods()) {
      if (method.getName().equals(member) && Modifier.isStatic(method.getModifiers())) return true;
    }
    return false;
  }

  private static boolean hasMethod(Class<?> type, String name) {
    for (Method method : type.getMethods()) {
      if (method.getName().equals(name)) return true;
    }
    return false;
  }

  static String camel(String snake) {
    StringBuilder out = new StringBuilder();
    boolean upper = false;
    for (char c : snake.toCharArray()) {
      if (c == '_') {
        upper = out.length() > 0;
        continue;
      }
      out.append(upper ? Character.toUpperCase(c) : c);
      upper = false;
    }
    return out.toString();
  }
}
