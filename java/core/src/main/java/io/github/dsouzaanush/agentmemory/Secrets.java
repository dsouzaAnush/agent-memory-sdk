// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

package io.github.dsouzaanush.agentmemory;

import java.net.URI;
import java.net.URISyntaxException;
import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.security.KeyFactory;
import java.security.MessageDigest;
import java.security.PrivateKey;
import java.security.Signature;
import java.security.spec.PKCS8EncodedKeySpec;
import java.util.Base64;
import java.util.HexFormat;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.regex.Pattern;

/** Host allowlisting, JWT signing and key fingerprints, as in {@code auth.py}. */
final class Secrets {
  /**
   * Bare {@code *.salesforce.com} hosts only, so a tampered login host or
   * instance_url can never receive credentials or a bearer token.
   */
  static final Pattern ALLOWED_HOST = Pattern.compile("^[A-Za-z0-9][A-Za-z0-9.-]*\\.salesforce\\.com$");

  private static final Base64.Encoder B64URL = Base64.getUrlEncoder().withoutPadding();

  private Secrets() {}

  /** Non-reversible fingerprint of an api key for audit logs (never the raw key). */
  static String keyHint(String apiKey) {
    if (apiKey == null || apiKey.isEmpty()) return "none";
    return "sha256:" + HexFormat.of().formatHex(sha256(apiKey.getBytes(StandardCharsets.UTF_8))).substring(0, 12);
  }

  static byte[] sha256(byte[] data) {
    try {
      return MessageDigest.getInstance("SHA-256").digest(data);
    } catch (GeneralSecurityException e) {
      throw new IllegalStateException(e);
    }
  }

  static String b64url(byte[] data) {
    return B64URL.encodeToString(data);
  }

  /** Fail closed before posting OAuth credentials to {@code value}. */
  static String allowlistedLoginHost(String value, String field) {
    String host = value == null ? "" : value.replaceAll("/+$", "");
    if (!ALLOWED_HOST.matcher(host).matches()) {
      throw new IllegalArgumentException(
          field + " is outside the allowlist (expected a bare *.salesforce.com host with no scheme, path, port, or userinfo)");
    }
    return host;
  }

  /**
   * Rebuild {@code https://{host}} from an upstream {@code instance_url} after
   * allowlisting it. Never echoes the input: it may be attacker-crafted.
   */
  static String validateInstanceUrl(Object value, String field) {
    if (!(value instanceof String url) || url.isEmpty()) {
      throw new IllegalStateException("OAuth response returned empty " + field);
    }
    if (url.startsWith("http://")) {
      throw new IllegalStateException(
          "OAuth response returned insecure http:// " + field + " (transport downgrade — expected https://)");
    }
    URI uri;
    try {
      uri = new URI(url.startsWith("https://") ? url : "https://" + url);
    } catch (URISyntaxException e) {
      throw new IllegalStateException("OAuth response returned an unparseable " + field);
    }
    String host = uri.getHost() == null ? "" : uri.getHost();
    if (!ALLOWED_HOST.matcher(host).matches()) {
      throw new IllegalStateException(
          "OAuth response returned " + field + " host outside the allowlist (expected a *.salesforce.com host)");
    }
    String path = uri.getRawPath() == null ? "" : uri.getRawPath().replace("/", "");
    if (uri.getRawUserInfo() != null
        || uri.getPort() != -1
        || !path.isEmpty()
        || uri.getRawQuery() != null
        || uri.getRawFragment() != null) {
      throw new IllegalStateException(
          "OAuth response returned " + field + " with unexpected URL components (expected scheme + host only)");
    }
    return "https://" + host;
  }

  /** An RS256 JWT of {@code claims}, signed with a PEM RSA key (PKCS#8 or PKCS#1). */
  static String signJwt(Map<String, Object> claims, String privateKeyPem) {
    Map<String, Object> header = new LinkedHashMap<>();
    header.put("alg", "RS256");
    header.put("typ", "JWT");
    String input =
        b64url(Json.write(header).getBytes(StandardCharsets.UTF_8))
            + "."
            + b64url(Json.write(claims).getBytes(StandardCharsets.UTF_8));
    try {
      Signature signer = Signature.getInstance("SHA256withRSA");
      signer.initSign(rsaPrivateKey(privateKeyPem));
      signer.update(input.getBytes(StandardCharsets.US_ASCII));
      return input + "." + b64url(signer.sign());
    } catch (GeneralSecurityException e) {
      throw new IllegalArgumentException("privateKey is not a usable RSA private key", e);
    }
  }

  static PrivateKey rsaPrivateKey(String pem) throws GeneralSecurityException {
    boolean pkcs1 = pem.contains("BEGIN RSA PRIVATE KEY");
    String base64 = pem.replaceAll("-----(BEGIN|END) [A-Z ]+-----", "").replaceAll("\\s", "");
    byte[] der;
    try {
      der = Base64.getMimeDecoder().decode(base64);
    } catch (IllegalArgumentException e) {
      throw new GeneralSecurityException("privateKey is not PEM", e);
    }
    return KeyFactory.getInstance("RSA").generatePrivate(new PKCS8EncodedKeySpec(pkcs1 ? pkcs1ToPkcs8(der) : der));
  }

  /** Wrap a PKCS#1 RSAPrivateKey in a PKCS#8 PrivateKeyInfo (the JDK reads only the latter). */
  private static byte[] pkcs1ToPkcs8(byte[] pkcs1) {
    byte[] algorithm = {
      0x30, 0x0d, 0x06, 0x09, 0x2a, (byte) 0x86, 0x48, (byte) 0x86, (byte) 0xf7, 0x0d, 0x01, 0x01, 0x01, 0x05, 0x00
    };
    byte[] version = {0x02, 0x01, 0x00};
    byte[] octets = der(0x04, pkcs1);
    byte[] body = new byte[version.length + algorithm.length + octets.length];
    System.arraycopy(version, 0, body, 0, version.length);
    System.arraycopy(algorithm, 0, body, version.length, algorithm.length);
    System.arraycopy(octets, 0, body, version.length + algorithm.length, octets.length);
    return der(0x30, body);
  }

  private static byte[] der(int tag, byte[] content) {
    int n = content.length;
    byte[] length;
    if (n < 0x80) {
      length = new byte[] {(byte) n};
    } else if (n < 0x100) {
      length = new byte[] {(byte) 0x81, (byte) n};
    } else if (n < 0x10000) {
      length = new byte[] {(byte) 0x82, (byte) (n >> 8), (byte) n};
    } else {
      length = new byte[] {(byte) 0x83, (byte) (n >> 16), (byte) (n >> 8), (byte) n};
    }
    byte[] out = new byte[1 + length.length + n];
    out[0] = (byte) tag;
    System.arraycopy(length, 0, out, 1, length.length);
    System.arraycopy(content, 0, out, 1 + length.length, n);
    return out;
  }
}
