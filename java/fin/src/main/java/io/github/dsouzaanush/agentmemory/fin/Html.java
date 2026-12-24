// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

package io.github.dsouzaanush.agentmemory.fin;

import java.math.BigInteger;
import java.util.HashMap;
import java.util.Map;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Python's {@code html.unescape} and {@code str.strip}, for Intercom bodies.
 * Named references cover Latin-1 and the typographic punctuation Intercom
 * uses (as the TypeScript port); any other name is left as written, as an
 * unknown one is in Python. Numeric references follow Python exactly.
 */
final class Html {
  private static final String LATIN1 =
      "nbsp iexcl cent pound curren yen brvbar sect uml copy ordf laquo not shy reg macr deg plusmn sup2 sup3 acute micro para "
          + "middot cedil sup1 ordm raquo frac14 frac12 frac34 iquest Agrave Aacute Acirc Atilde Auml Aring AElig Ccedil Egrave Eacute "
          + "Ecirc Euml Igrave Iacute Icirc Iuml ETH Ntilde Ograve Oacute Ocirc Otilde Ouml times Oslash Ugrave Uacute Ucirc Uuml Yacute "
          + "THORN szlig agrave aacute acirc atilde auml aring aelig ccedil egrave eacute ecirc euml igrave iacute icirc iuml eth ntilde "
          + "ograve oacute ocirc otilde ouml divide oslash ugrave uacute ucirc uuml yacute thorn yuml";
  /** html.unescape's invalid charrefs: NUL, CR and the C1 range read as Windows-1252. */
  private static final String C1 =
      "\u20ac\u0081\u201a\u0192\u201e\u2026\u2020\u2021\u02c6\u2030\u0160\u2039\u0152\u008d\u017d\u008f"
          + "\u0090\u2018\u2019\u201c\u201d\u2022\u2013\u2014\u02dc\u2122\u0161\u203a\u0153\u009d\u017e\u0178";
  private static final Map<String, String> ENTITY = new HashMap<>();

  static {
    Map<String, String> legacy = new HashMap<>();
    for (String[] pair : new String[][] {
      {"amp", "&"}, {"lt", "<"}, {"gt", ">"}, {"quot", "\""}, {"AMP", "&"}, {"LT", "<"}, {"GT", ">"}, {"QUOT", "\""},
      {"COPY", "\u00a9"}, {"REG", "\u00ae"}
    }) {
      legacy.put(pair[0], pair[1]);
    }
    String[] names = LATIN1.split(" ");
    for (int i = 0; i < names.length; i++) legacy.put(names[i], String.valueOf((char) (160 + i)));
    // Legacy names also decode without the semicolon.
    legacy.forEach((name, text) -> {
      ENTITY.put(name + ";", text);
      ENTITY.put(name, text);
    });
    for (String[] pair : new String[][] {
      {"apos", "'"}, {"mdash", "\u2014"}, {"ndash", "\u2013"}, {"hellip", "\u2026"}, {"lsquo", "\u2018"}, {"rsquo", "\u2019"},
      {"ldquo", "\u201c"}, {"rdquo", "\u201d"}, {"bull", "\u2022"}, {"euro", "\u20ac"}, {"trade", "\u2122"}
    }) {
      ENTITY.put(pair[0] + ";", pair[1]);
    }
  }

  private static final Pattern CHARREF = Pattern.compile("&(#[0-9]+;?|#[xX][0-9a-fA-F]+;?|[^\\t\\n\\f <&#;]{1,32};?)");
  private static final String WS = "[\\t\\n\\x0b\\f\\r\\x1c-\\x20\\x85\\xa0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000]";
  private static final Pattern STRIP = Pattern.compile("^" + WS + "+|" + WS + "+$");

  private Html() {}

  static String unescape(String text) {
    if (text.indexOf('&') < 0) return text;
    Matcher m = CHARREF.matcher(text);
    StringBuilder out = new StringBuilder();
    while (m.find()) m.appendReplacement(out, Matcher.quoteReplacement(decode(m.group(1))));
    m.appendTail(out);
    return out.toString();
  }

  /** Python's {@code str.strip()}. */
  static String strip(String text) {
    return STRIP.matcher(text).replaceAll("");
  }

  private static String decode(String ref) {
    if (ref.charAt(0) == '#') {
      boolean hex = ref.length() > 1 && (ref.charAt(1) == 'x' || ref.charAt(1) == 'X');
      String digits = ref.substring(hex ? 2 : 1).replaceAll(";$", "");
      BigInteger big = new BigInteger(digits, hex ? 16 : 10);
      if (big.compareTo(BigInteger.valueOf(0x10FFFF)) > 0) return "\ufffd";
      int n = big.intValue();
      if (n == 0) return "\ufffd";
      if (n == 0x0d) return "\r";
      if (n >= 0x80 && n <= 0x9f) return String.valueOf(C1.charAt(n - 0x80));
      if (n >= 0xd800 && n <= 0xdfff) return "\ufffd";
      if (dropped(n)) return "";
      return new String(Character.toChars(n));
    }
    String exact = ENTITY.get(ref);
    if (exact != null) return exact;
    // The longest legacy name the reference starts with.
    for (int x = ref.length() - 1; x > 1; x--) {
      String prefix = ENTITY.get(ref.substring(0, x));
      if (prefix != null) return prefix + ref.substring(x);
    }
    return "&" + ref;
  }

  /** Code points html.unescape drops: C0/C1 controls (bar tab, LF, FF, CR) and the non-characters. */
  private static boolean dropped(int n) {
    return (n >= 0x01 && n <= 0x08) || n == 0x0b || (n >= 0x0e && n <= 0x1f) || (n >= 0x7f && n <= 0x9f)
        || (n >= 0xfdd0 && n <= 0xfdef) || (n & 0xfffe) == 0xfffe;
  }
}
