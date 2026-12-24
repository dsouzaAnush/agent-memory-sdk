// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

package io.github.dsouzaanush.agentmemory;

import java.math.BigDecimal;
import java.math.BigInteger;
import java.util.Iterator;
import java.util.List;
import java.util.Map;

/**
 * Python's text forms of JSON values, so the catalog block and pack params the
 * model sees are byte-identical to what the Python SDK sends: {@code json.dumps}
 * (default separators, {@code ensure_ascii}) and {@code str()}.
 */
final class PyJson {
  private PyJson() {}

  /** Python {@code json.dumps(value)}. */
  static String dumps(Object value) {
    StringBuilder out = new StringBuilder();
    dump(value, out);
    return out.toString();
  }

  private static void dump(Object value, StringBuilder out) {
    if (value == null) {
      out.append("null");
    } else if (value instanceof Boolean b) {
      out.append(b ? "true" : "false");
    } else if (value instanceof String s) {
      escape(s, out);
    } else if (value instanceof Double || value instanceof Float) {
      out.append(pyFloat(((Number) value).doubleValue(), "NaN", "Infinity"));
    } else if (value instanceof BigDecimal d) {
      out.append(pyFloat(d.doubleValue(), "NaN", "Infinity"));
    } else if (value instanceof Number n) {
      out.append(n.toString());
    } else if (value instanceof Map<?, ?> map) {
      out.append('{');
      Iterator<? extends Map.Entry<?, ?>> it = map.entrySet().iterator();
      while (it.hasNext()) {
        Map.Entry<?, ?> e = it.next();
        escape(String.valueOf(e.getKey()), out);
        out.append(": ");
        dump(e.getValue(), out);
        if (it.hasNext()) out.append(", ");
      }
      out.append('}');
    } else if (value instanceof List<?> list) {
      out.append('[');
      for (int i = 0; i < list.size(); i++) {
        if (i > 0) out.append(", ");
        dump(list.get(i), out);
      }
      out.append(']');
    } else {
      escape(String.valueOf(value), out);
    }
  }

  /** {@code ensure_ascii}: everything outside printable ASCII as UTF-16 {@code \}{@code uXXXX} units. */
  private static void escape(String value, StringBuilder out) {
    out.append('"');
    for (int i = 0; i < value.length(); i++) {
      char c = value.charAt(i);
      switch (c) {
        case '"' -> out.append("\\\"");
        case '\\' -> out.append("\\\\");
        case '\n' -> out.append("\\n");
        case '\r' -> out.append("\\r");
        case '\t' -> out.append("\\t");
        case '\b' -> out.append("\\b");
        case '\f' -> out.append("\\f");
        default -> {
          if (c < 0x20 || c > 0x7e) out.append(String.format("\\u%04x", (int) c));
          else out.append(c);
        }
      }
    }
    out.append('"');
  }

  /** Python {@code str(value)} of a JSON value. */
  static String str(Object value) {
    if (value instanceof String s) return s;
    return repr(value);
  }

  /** Python {@code repr()} of a JSON value: {@code {'a': [1, True, None]}}. */
  static String repr(Object value) {
    if (value == null) return "None";
    if (value instanceof Boolean b) return b ? "True" : "False";
    if (value instanceof String s) return reprString(s);
    if (value instanceof Double || value instanceof Float) return pyFloat(((Number) value).doubleValue(), "nan", "inf");
    if (value instanceof BigDecimal d) return pyFloat(d.doubleValue(), "nan", "inf");
    if (value instanceof Number n) return n.toString();
    if (value instanceof Map<?, ?> map) {
      StringBuilder out = new StringBuilder("{");
      Iterator<? extends Map.Entry<?, ?>> it = map.entrySet().iterator();
      while (it.hasNext()) {
        Map.Entry<?, ?> e = it.next();
        out.append(repr(e.getKey())).append(": ").append(repr(e.getValue()));
        if (it.hasNext()) out.append(", ");
      }
      return out.append('}').toString();
    }
    if (value instanceof List<?> list) {
      StringBuilder out = new StringBuilder("[");
      for (int i = 0; i < list.size(); i++) {
        if (i > 0) out.append(", ");
        out.append(repr(list.get(i)));
      }
      return out.append(']').toString();
    }
    return reprString(String.valueOf(value));
  }

  /** Python string repr: single quotes unless the text has one and no double quote. */
  private static String reprString(String s) {
    char quote = s.indexOf('\'') >= 0 && s.indexOf('"') < 0 ? '"' : '\'';
    StringBuilder out = new StringBuilder().append(quote);
    for (int i = 0; i < s.length(); i++) {
      char c = s.charAt(i);
      if (c == quote || c == '\\') out.append('\\').append(c);
      else if (c == '\n') out.append("\\n");
      else if (c == '\r') out.append("\\r");
      else if (c == '\t') out.append("\\t");
      else if (c < 0x20 || c == 0x7f) out.append(String.format("\\x%02x", (int) c));
      else out.append(c);
    }
    return out.append(quote).toString();
  }

  /** Python float repr: shortest round-trip digits, exponent form below 1e-4 or from 1e16. */
  static String pyFloat(double d, String nan, String inf) {
    if (Double.isNaN(d)) return nan;
    if (Double.isInfinite(d)) return d > 0 ? inf : "-" + inf;
    if (d == 0) return (1 / d < 0) ? "-0.0" : "0.0";
    BigDecimal shortest = new BigDecimal(Double.toString(d)).stripTrailingZeros();
    BigInteger unscaled = shortest.unscaledValue().abs();
    String digits = unscaled.toString();
    int exponent = digits.length() - 1 - shortest.scale(); // decimal exponent of the first digit
    String sign = d < 0 ? "-" : "";
    if (exponent < -4 || exponent >= 16) {
      String mantissa = digits.length() == 1 ? digits : digits.charAt(0) + "." + digits.substring(1);
      return sign + mantissa + "e" + (exponent < 0 ? "-" : "+") + String.format("%02d", Math.abs(exponent));
    }
    String plain = shortest.abs().toPlainString();
    return sign + (plain.contains(".") ? plain : plain + ".0");
  }
}
