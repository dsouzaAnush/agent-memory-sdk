// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

package io.github.dsouzaanush.agentmemory;

import java.math.BigDecimal;
import java.math.BigInteger;
import java.math.MathContext;
import java.math.RoundingMode;
import java.nio.charset.StandardCharsets;
import java.time.Instant;
import java.time.ZoneOffset;
import java.time.format.DateTimeFormatter;
import java.util.ArrayList;
import java.util.Iterator;
import java.util.List;
import java.util.Map;

/**
 * Python's text forms of JSON values, so the text the SDK and its adapters
 * send is byte-identical to what the Python SDK sends: {@code json.dumps}
 * (default separators, {@code ensure_ascii}, optional {@code sort_keys}), the
 * adapters' compact {@code _to_text}, {@code str()} / {@code repr()} and
 * {@code datetime.isoformat()}. Values that are not JSON are written as
 * Python's {@code default=str} would: {@code byte[]} as {@code b'...'}, an
 * {@link Instant} as a UTC datetime.
 */
public final class PyJson {
  private static final DateTimeFormatter SECONDS = DateTimeFormatter.ofPattern("uuuu-MM-dd HH:mm:ss").withZone(ZoneOffset.UTC);
  private static final DateTimeFormatter ISO_SECONDS = DateTimeFormatter.ofPattern("uuuu-MM-dd'T'HH:mm:ss").withZone(ZoneOffset.UTC);

  private PyJson() {}

  private static final char[] HEX = "0123456789abcdef".toCharArray();

  /** Python {@code json.dumps(value)}. */
  public static String dumps(Object value) {
    return dumps(value, false);
  }

  /** Python {@code json.dumps(value, sort_keys=sortKeys, default=str)}: default separators, {@code ensure_ascii}. */
  public static String dumps(Object value, boolean sortKeys) {
    StringBuilder out = new StringBuilder();
    dump(value, sortKeys, ", ", ": ", true, out);
    return out.toString();
  }

  /** Python {@code json.dumps(value, separators=(",", ":"))}: compact, {@code ensure_ascii}. */
  static String dumpsCompact(Object value) {
    StringBuilder out = new StringBuilder();
    dump(value, false, ",", ":", true, out);
    return out.toString();
  }

  /** The adapters' {@code _to_text}: text as is, anything else as compact JSON without {@code ensure_ascii}. */
  public static String toText(Object value) {
    if (value instanceof String s) return s;
    StringBuilder out = new StringBuilder();
    dump(value, false, ",", ":", false, out);
    return out.toString();
  }

  private static void dump(Object value, boolean sortKeys, String itemSep, String keySep, boolean ascii, StringBuilder out) {
    if (value == null) {
      out.append("null");
    } else if (value instanceof Boolean b) {
      out.append(b ? "true" : "false");
    } else if (value instanceof String s) {
      escape(s, ascii, out);
    } else if (value instanceof Double || value instanceof Float || value instanceof BigDecimal) {
      out.append(pyFloat(((Number) value).doubleValue(), "NaN", "Infinity"));
    } else if (value instanceof Number n) {
      out.append(n);
    } else if (value instanceof Map<?, ?> map) {
      List<Map.Entry<?, ?>> entries = new ArrayList<>(map.entrySet());
      if (sortKeys) entries.sort((a, b) -> String.valueOf(a.getKey()).compareTo(String.valueOf(b.getKey())));
      out.append('{');
      Iterator<Map.Entry<?, ?>> it = entries.iterator();
      while (it.hasNext()) {
        Map.Entry<?, ?> e = it.next();
        escape(String.valueOf(e.getKey()), ascii, out);
        out.append(keySep);
        dump(e.getValue(), sortKeys, itemSep, keySep, ascii, out);
        if (it.hasNext()) out.append(itemSep);
      }
      out.append('}');
    } else if (value instanceof List<?> list) {
      out.append('[');
      for (int i = 0; i < list.size(); i++) {
        if (i > 0) out.append(itemSep);
        dump(list.get(i), sortKeys, itemSep, keySep, ascii, out);
      }
      out.append(']');
    } else {
      escape(scalarStr(value), ascii, out);
    }
  }

  /** {@code ensure_ascii}: everything outside printable ASCII as UTF-16 {@code \}{@code uXXXX} units. */
  private static void escape(String value, boolean ascii, StringBuilder out) {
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
          if (c < 0x20 || (ascii && c > 0x7e)) {
            out.append("\\u").append(HEX[c >> 12]).append(HEX[(c >> 8) & 0xf]).append(HEX[(c >> 4) & 0xf]).append(HEX[c & 0xf]);
          }
          else out.append(c);
        }
      }
    }
    out.append('"');
  }

  /**
   * Python {@code str(value)}: text as is, {@code b'...'} for bytes,
   * {@code 2026-11-04 12:00:00+00:00} for an {@link Instant}, otherwise
   * {@link #repr} ({@code {'a': [1, True, None]}}).
   */
  public static String str(Object value) {
    if (value instanceof String s) return s;
    if (value instanceof byte[] || value instanceof Instant) return scalarStr(value);
    return repr(value);
  }

  private static String scalarStr(Object value) {
    if (value instanceof byte[] bytes) return bytesRepr(bytes);
    if (value instanceof Instant at) return isoformat(at.getEpochSecond() * 1_000_000L + at.getNano() / 1000, SECONDS);
    return String.valueOf(value);
  }

  /** Python {@code repr()} of a JSON value: {@code {'a': [1, True, None]}}. */
  public static String repr(Object value) {
    if (value == null) return "None";
    if (value instanceof Boolean b) return b ? "True" : "False";
    if (value instanceof String s) return reprString(s);
    if (value instanceof byte[] bytes) return bytesRepr(bytes);
    if (value instanceof Double || value instanceof Float || value instanceof BigDecimal) {
      return pyFloat(((Number) value).doubleValue(), "nan", "inf");
    }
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

  /** Python string repr: single quotes unless the text has one and no double quote; non-printables escaped. */
  private static String reprString(String s) {
    char quote = s.indexOf('\'') >= 0 && s.indexOf('"') < 0 ? '"' : '\'';
    StringBuilder out = new StringBuilder().append(quote);
    s.codePoints()
        .forEach(
            c -> {
              if (c == quote || c == '\\') out.append('\\').appendCodePoint(c);
              else if (c == '\n') out.append("\\n");
              else if (c == '\r') out.append("\\r");
              else if (c == '\t') out.append("\\t");
              else if (!isPrintable(c)) {
                out.append(c <= 0xff ? String.format("\\x%02x", c) : c <= 0xffff ? String.format("\\u%04x", c) : String.format("\\U%08x", c));
              } else out.appendCodePoint(c);
            });
    return out.append(quote).toString();
  }

  /** Python's {@code str.isprintable} for one code point: not in Cc, Cf, Cs, Co, Cn or Z*, except the space. */
  private static boolean isPrintable(int c) {
    if (c == ' ') return true;
    return switch (Character.getType(c)) {
      case Character.CONTROL,
          Character.FORMAT,
          Character.SURROGATE,
          Character.PRIVATE_USE,
          Character.UNASSIGNED,
          Character.SPACE_SEPARATOR,
          Character.LINE_SEPARATOR,
          Character.PARAGRAPH_SEPARATOR -> false;
      default -> true;
    };
  }

  /** Python's {@code str.strip()}: trims the characters {@code str.isspace} accepts. */
  static String strip(String s) {
    int start = 0;
    int end = s.length();
    while (start < end && isPySpace(s.charAt(start))) start++;
    while (end > start && isPySpace(s.charAt(end - 1))) end--;
    return s.substring(start, end);
  }

  /** Python's {@code str.isspace} (all of it is in the BMP): bidi types WS, B, S, or category Zs. */
  private static boolean isPySpace(char c) {
    if (c >= 0x09 && c <= 0x0d || c >= 0x1c && c <= 0x20 || c == 0x85) return true;
    return Character.getType(c) == Character.SPACE_SEPARATOR || c == 0x2028 || c == 0x2029;
  }

  /** Python {@code repr(bytes)}: {@code b'...'}, double quotes when the bytes hold a single quote and no double quote. */
  public static String bytesRepr(byte[] bytes) {
    boolean single = contains(bytes, (byte) '\'') && !contains(bytes, (byte) '"');
    char quote = single ? '"' : '\'';
    StringBuilder out = new StringBuilder("b").append(quote);
    for (byte raw : bytes) {
      int b = raw & 0xff;
      if (b == '\\') out.append("\\\\");
      else if (b == quote) out.append('\\').append(quote);
      else if (b == '\t') out.append("\\t");
      else if (b == '\n') out.append("\\n");
      else if (b == '\r') out.append("\\r");
      else if (b < 0x20 || b >= 0x7f) out.append(String.format("\\x%02x", b));
      else out.append((char) b);
    }
    return out.append(quote).toString();
  }

  private static boolean contains(byte[] bytes, byte target) {
    for (byte b : bytes) if (b == target) return true;
    return false;
  }

  /** UTF-8 text of {@code byte[]}; anything else as {@code String.valueOf}, null as "". */
  public static String utf8(Object bytes) {
    if (bytes instanceof byte[] raw) return new String(raw, StandardCharsets.UTF_8);
    return bytes == null ? "" : String.valueOf(bytes);
  }

  /** Python's {@code datetime.isoformat()} in UTC of epoch microseconds: six fraction digits unless all zero, then {@code +00:00}. */
  public static String isoformat(long micros) {
    return isoformat(micros, ISO_SECONDS);
  }

  private static String isoformat(long micros, DateTimeFormatter seconds) {
    long fraction = Math.floorMod(micros, 1_000_000L);
    String base = seconds.format(Instant.ofEpochSecond(Math.floorDiv(micros, 1_000_000L)));
    return base + (fraction == 0 ? "" : String.format(".%06d", fraction)) + "+00:00";
  }

  /** Python float repr: shortest round-trip digits, exponent form below 1e-4 or from 1e16. */
  /**
   * The shortest decimal that round-trips to {@code d}, closest to it among
   * those (what Python's repr uses). Not {@code Double.toString}: before JDK 19
   * it is sometimes longer ({@code 1e23} prints as {@code 9.999999999999999E22}).
   */
  private static BigDecimal shortest(double d) {
    BigDecimal exact = new BigDecimal(d);
    for (int digits = 1; digits < 17; digits++) {
      BigDecimal rounded = exact.round(new MathContext(digits, RoundingMode.HALF_EVEN));
      if (rounded.doubleValue() == d) return rounded.stripTrailingZeros();
    }
    return exact.round(new MathContext(17, RoundingMode.HALF_EVEN)).stripTrailingZeros();
  }

  static String pyFloat(double d, String nan, String inf) {
    if (Double.isNaN(d)) return nan;
    if (Double.isInfinite(d)) return d > 0 ? inf : "-" + inf;
    if (d == 0) return (1 / d < 0) ? "-0.0" : "0.0";
    BigDecimal shortest = shortest(d);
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
