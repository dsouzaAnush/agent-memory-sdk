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
 *
 * <p>A package ported in an adapter module names it with {@code "module"} and
 * its Java package with {@code "javaPackage"} (relative to
 * {@code io.github.dsouzaanush.agentmemory}). This test checks only that the
 * entry is well formed, because the adapter's classes aren't on core's class
 * path; the module's own test calls {@link #check(String)} for its symbols.
 */
public class ParityTest {
  private static final String PKG = "io.github.dsouzaanush.agentmemory.";

  /**
   * The gaps in one adapter package's symbols. Names resolve in the entry's
   * {@code javaPackage} first, then in core (for re-exports such as
   * {@code ToolSpecs.CONTEXT_PACK_INSTRUCTION}). Call it from the adapter
   * module's tests, where its classes are on the class path.
   */
  public static List<String> check(String pyPackage) {
    Map<String, Object> surface = Fixtures.map(Fixtures.json("typescript/spec/sdk-surface.json").get("packages"));
    Map<String, Object> entry = Fixtures.map(Fixtures.map(Fixtures.json("java/parity.json").get("packages")).get(pyPackage));
    List<String> gaps = new ArrayList<>();
    if (entry == null || !entry.containsKey("symbols")) {
      gaps.add("package " + pyPackage + ": needs symbols");
      return gaps;
    }
    checkSymbols(pyPackage, entry, Fixtures.map(surface.get(pyPackage)), gaps);
    return gaps;
  }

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
      if (entry.containsKey("module")) {
        if (!(entry.get("module") instanceof String m && !m.isBlank()) || !(entry.get("javaPackage") instanceof String p && !p.isBlank())) {
          gaps.add("package " + pkg.getKey() + ": module entries need module and javaPackage");
        }
        continue; // symbols checked by the module's own test (check(pyPackage))
      }
      checkSymbols(pkg.getKey(), entry, Fixtures.map(surface.get(pkg.getKey())), gaps);
    }
    assertEquals(List.of(), gaps);
  }

  private static void checkSymbols(String pkg, Map<String, Object> entry, Map<String, Object> py, List<String> gaps) {
    String javaPackage = entry.get("javaPackage") instanceof String p ? PKG + p + "." : null;
    Map<String, Object> pySymbols = Fixtures.map(py.get("symbols"));
    Map<String, Object> javaSymbols = Fixtures.map(entry.get("symbols"));
    for (String name : pySymbols.keySet()) {
      if (!javaSymbols.containsKey(name)) gaps.add(pkg + "." + name + ": no entry");
    }
    for (Map.Entry<String, Object> symbol : javaSymbols.entrySet()) {
      String where = pkg + "." + symbol.getKey();
      if (!pySymbols.containsKey(symbol.getKey())) {
        gaps.add(where + ": stale entry");
        continue;
      }
      checkSymbol(where, javaPackage, Fixtures.map(symbol.getValue()), Fixtures.map(pySymbols.get(symbol.getKey())), gaps);
    }
  }

  @SuppressWarnings("unchecked")
  private static void checkSymbol(String where, String javaPackage, Map<String, Object> entry, Map<String, Object> py, List<String> gaps) {
    if (!entry.containsKey("java")) {
      if (!hasReason(entry)) gaps.add(where + ": needs java, na or pending");
      return;
    }
    String target = (String) entry.get("java");
    Class<?> type = resolveClass(javaPackage, target);
    if (type == null) {
      if (!memberExists(javaPackage, target)) gaps.add(where + ": " + target + " not found");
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

  /** {@code Class} or {@code Outer.Inner}, in the adapter package and then core; null when the last segment is a member. */
  private static Class<?> resolveClass(String javaPackage, String name) {
    for (String prefix : javaPackage == null ? List.of(PKG) : List.of(javaPackage, PKG)) {
      try {
        return Class.forName(prefix + name.replace('.', '$'));
      } catch (ClassNotFoundException e) {
        // try the next package
      }
    }
    return null;
  }

  /** {@code Class.member}: a public static field or method. */
  private static boolean memberExists(String javaPackage, String target) {
    int dot = target.lastIndexOf('.');
    if (dot < 0) return false;
    Class<?> owner = resolveClass(javaPackage, target.substring(0, dot));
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
