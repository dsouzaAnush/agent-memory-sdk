// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

package io.github.dsouzaanush.agentmemory;

import java.lang.System.Logger;
import java.lang.System.Logger.Level;
import java.net.URI;
import java.net.URISyntaxException;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.Set;

/** OAuth web-server flow with PKCE for {@link UserContextAuth}: the Python {@code _pkce.py}. */
final class Pkce {
  static final String DEFAULT_LOGIN_SCOPE = "api refresh_token cdp_ingest_api";
  private static final SecureRandom RANDOM = new SecureRandom();
  private static final Set<String> LOOPBACK = Set.of("localhost", "127.0.0.1", "[::1]");

  private Pkce() {}

  /** A fresh PKCE code verifier (RFC 7636: 43-128 unreserved characters). */
  static String newVerifier() {
    String verifier = Secrets.b64url(randomBytes(64));
    return verifier.length() > 128 ? verifier.substring(0, 128) : verifier;
  }

  /** A fresh, unguessable OAuth {@code state}: the CSRF guard for the callback. */
  static String newState() {
    return Secrets.b64url(randomBytes(32));
  }

  private static byte[] randomBytes(int n) {
    byte[] bytes = new byte[n];
    RANDOM.nextBytes(bytes);
    return bytes;
  }

  static String codeChallenge(String verifier) {
    return Secrets.b64url(Secrets.sha256(verifier.getBytes(StandardCharsets.US_ASCII)));
  }

  static String authorizeUrl(
      String loginUrl, String consumerKey, String redirectUri, String scope, String state, String verifier) {
    Map<String, String> query = new LinkedHashMap<>();
    query.put("response_type", "code");
    query.put("client_id", consumerKey);
    query.put("redirect_uri", redirectUri);
    query.put("code_challenge", codeChallenge(verifier));
    query.put("code_challenge_method", "S256");
    query.put("scope", scope);
    query.put("state", state);
    return "https://" + loginUrl + "/services/oauth2/authorize?" + Http.form(query);
  }

  /** {@code https://} callback, or {@code http://} on loopback only; no userinfo or fragment. */
  static void validateRedirectUri(String redirectUri) {
    URI uri = null;
    try {
      uri = redirectUri == null ? null : new URI(redirectUri);
    } catch (URISyntaxException e) {
      uri = null;
    }
    String host = uri == null ? null : uri.getHost();
    String scheme = uri == null ? null : uri.getScheme();
    boolean valid =
        host != null
            && !host.isEmpty()
            && uri.getRawFragment() == null
            && uri.getRawUserInfo() == null
            && ("https".equals(scheme) || ("http".equals(scheme) && LOOPBACK.contains(host)));
    if (!valid) {
      throw new IllegalArgumentException(
          "redirectUri must be an absolute https:// URL (http:// only for localhost) with no userinfo or fragment, matching a callback URL on the ECA");
    }
  }

  /** Constant-time comparison of two secrets. */
  static boolean sameSecret(String a, String b) {
    return MessageDigest.isEqual(a.getBytes(StandardCharsets.UTF_8), b.getBytes(StandardCharsets.UTF_8));
  }

  /**
   * The {@link ReauthRequired} for a failed grant, or null. {@code invalid_grant}
   * (or a bare 401) means the refresh token or code is dead; anything else,
   * notably {@code invalid_client} (an ECA misconfiguration a re-login cannot
   * fix), takes the normal error path.
   */
  static ReauthRequired reauthFor(int status, String body) {
    if (status != 400 && status != 401) return null;
    Map<String, Object> parsed = Json.objectOrNull(body);
    Object err = parsed == null ? null : parsed.get("error");
    String error = err instanceof String s ? s : "";
    if (error.equals("invalid_grant") || (status == 401 && error.isEmpty())) {
      Object description = parsed == null ? null : parsed.get("error_description");
      return new ReauthRequired(error.isEmpty() ? "unauthorized" : error, description == null ? "" : String.valueOf(description));
    }
    return null;
  }

  static String userIdFromIdUrl(Object id) {
    if (!(id instanceof String s) || s.isEmpty()) return "";
    return s.substring(s.lastIndexOf('/') + 1);
  }

  static String orgIdFromIdUrl(Object id) {
    if (!(id instanceof String s) || s.isEmpty()) return "";
    String[] parts = s.replaceAll("/+$", "").split("/");
    return parts.length >= 3 ? parts[parts.length - 2] : "";
  }

  /** POST the authorization_code grant and return the token response. */
  static Map<String, Object> redeemAuthorizationCode(
      Transport transport,
      String loginUrl,
      String consumerKey,
      String consumerSecret,
      String redirectUri,
      String code,
      String verifier) {
    Map<String, String> form = new LinkedHashMap<>();
    form.put("grant_type", "authorization_code");
    form.put("client_id", consumerKey);
    form.put("redirect_uri", redirectUri);
    form.put("code", code);
    form.put("code_verifier", verifier);
    if (consumerSecret != null && !consumerSecret.isEmpty()) form.put("client_secret", consumerSecret);
    HttpRequest request =
        HttpRequest.newBuilder(URI.create("https://" + loginUrl + "/services/oauth2/token"))
            .timeout(Http.AUTH_TIMEOUT)
            .header("content-type", "application/x-www-form-urlencoded")
            .POST(HttpRequest.BodyPublishers.ofString(Http.form(form)))
            .build();
    HttpResponse<String> response = Http.send(transport, request);
    String text = response.body() == null ? "" : response.body();
    if (!Http.ok(response)) {
      ReauthRequired reauth = reauthFor(response.statusCode(), text);
      if (reauth != null) throw reauth;
      throw new IllegalStateException(
          "Salesforce token endpoint returned " + response.statusCode() + ": " + text.substring(0, Math.min(500, text.length())));
    }
    Map<String, Object> token = Json.objectOrNull(text);
    if (token == null || !(token.get("refresh_token") instanceof String rt) || rt.isEmpty()) {
      throw new IllegalStateException(
          "Token response has no refresh_token: the ECA must allow the 'refresh_token' scope and the login must request it");
    }
    return token;
  }

  /** Audit record for a sign-in result. {@code reason} is the error class (plus the OAuth code), never its message. */
  static void auditLogin(
      Logger logger, String method, boolean success, String sourceIp, String orgId, String userId, Throwable error) {
    String reason = "";
    if (error != null) {
      reason = error.getClass().getSimpleName();
      if (error instanceof ReauthRequired r) reason += ":" + r.error();
    }
    String line =
        "audit: user_login method="
            + method
            + " outcome="
            + (success ? "success" : "denied")
            + " source_ip="
            + (sourceIp == null || sourceIp.isEmpty() ? "unknown" : sourceIp)
            + " org_id="
            + (orgId == null ? "" : orgId)
            + " user_id="
            + (userId == null ? "" : userId)
            + " reason="
            + reason;
    logger.log(success ? Level.INFO : Level.WARNING, line);
  }
}
