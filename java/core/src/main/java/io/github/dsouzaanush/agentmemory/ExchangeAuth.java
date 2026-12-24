// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

package io.github.dsouzaanush.agentmemory;

import java.lang.System.Logger.Level;
import java.time.Duration;
import java.util.List;
import java.util.Map;
import java.util.TreeSet;
import java.util.concurrent.locks.ReentrantLock;

/**
 * The shared two-leg exchange: a subclass supplies leg 1 (a core token), this
 * class runs leg 2 at {@code /services/a360/token}, caches the result as one
 * snapshot (so the Beacon token, base URL and core credentials never tear),
 * refreshes 5 minutes before expiry, and lets one thread refresh while the others
 * keep using a token that is still valid. Thread-safe.
 */
abstract sealed class ExchangeAuth implements PerCallAuth permits ContextAuth, UserContextAuth {
  private static final long REFRESH_BUFFER_MS = Duration.ofMinutes(5).toMillis();
  private static final int A360_RETRIES = 2;
  private static final Duration A360_BACKOFF = Duration.ofMillis(800);
  private static final List<String> A360_DIAG_FIELDS = List.of("error", "error_description", "message", "errorCode", "error_uri");
  private static final System.Logger LOG = System.getLogger(ExchangeAuth.class.getName());

  /** One exchange result; replaced whole, never torn. */
  private record Snapshot(String token, String baseUrl, CoreCredentials core, long expiresAtMillis) {}

  /** Leg 1: the core credentials and the {@code 005...} user id from the response's {@code id} URL. */
  record CoreLeg(CoreCredentials core, String userId) {}

  /** {@code aid} / {@code xid} for leg 2; null leaves the field out. */
  record A360Ids(String aid, String xid) {}

  protected final Transport transport;
  protected final long tokenTtlSeconds;
  private final ReentrantLock lock = new ReentrantLock();
  private volatile Snapshot snapshot;

  ExchangeAuth(Transport transport, Long tokenTtlSeconds) {
    this.transport = transport == null ? Transport.defaultTransport() : transport;
    this.tokenTtlSeconds = tokenTtlSeconds == null ? 3600 : tokenTtlSeconds;
  }

  /** Leg 1: a core access token and its validated instance URL. */
  abstract CoreLeg coreLeg();

  /** {@code aid} / {@code xid} for leg 2, given leg 1's result. */
  abstract A360Ids a360Ids(CoreLeg leg);

  @Override
  public String getToken() {
    return current().token();
  }

  @Override
  public String getBaseUrl() {
    return current().baseUrl();
  }

  @Override
  public CoreCredentials getCoreCreds() {
    return current().core();
  }

  @Override
  public void invalidate() {
    lock.lock();
    try {
      Snapshot s = snapshot;
      if (s != null) snapshot = new Snapshot(s.token(), s.baseUrl(), s.core(), 0);
    } finally {
      lock.unlock();
    }
  }

  private Snapshot current() {
    Snapshot s = snapshot;
    long now = System.currentTimeMillis();
    if (s != null && now < s.expiresAtMillis() - REFRESH_BUFFER_MS) return s;
    if (s != null && now < s.expiresAtMillis()) {
      // Inside the buffer window the old token is still valid: one thread
      // refreshes, the others keep using it instead of waiting.
      if (!lock.tryLock()) return s;
      try {
        Snapshot latest = snapshot;
        if (latest != s) return latest;
        try {
          return refresh();
        } catch (ReauthRequired e) {
          // The grant is gone (Python propagates it too): sign-in must restart now, not when the token expires.
          snapshot = null;
          throw e;
        } catch (RuntimeException e) {
          LOG.log(Level.WARNING, "token refresh failed; using the current token until it expires: {0}", e.getClass().getSimpleName());
          return s;
        }
      } finally {
        lock.unlock();
      }
    }
    lock.lock();
    try {
      Snapshot latest = snapshot;
      if (latest != null && latest != s && System.currentTimeMillis() < latest.expiresAtMillis() - REFRESH_BUFFER_MS) {
        return latest;
      }
      return refresh();
    } finally {
      lock.unlock();
    }
  }

  /** Run the exchange under the lock, with the shared retry policy for transient failures. */
  private Snapshot refresh() {
    for (int attempt = 0; ; attempt++) {
      try {
        Snapshot next = exchange();
        snapshot = next;
        return next;
      } catch (RuntimeException e) {
        if (!Retry.isRetryable(e) || attempt >= Retry.MAX_RETRIES) throw e;
        Retry.sleep(Retry.delay(attempt, e));
      }
    }
  }

  private Snapshot exchange() {
    CoreLeg leg = coreLeg();
    A360Ids ids = a360Ids(leg);
    Map<String, String> body = new java.util.LinkedHashMap<>();
    body.put("grant_type", "urn:salesforce:grant-type:external:cdp");
    body.put("subject_token", leg.core().accessToken());
    body.put("subject_token_type", "urn:ietf:params:oauth:token-type:access_token");
    if (ids.aid() != null && !ids.aid().isEmpty()) body.put("aid", ids.aid());
    if (ids.xid() != null && !ids.xid().isEmpty()) body.put("xid", ids.xid());

    // a360 can answer 200 without a token (a transient glitch or a refusal):
    // retry briefly, then fail with its non-secret diagnostic fields.
    Map<String, Object> last = null;
    for (int attempt = 0; attempt <= A360_RETRIES; attempt++) {
      Map<String, Object> cdp = Http.postForm(transport, leg.core().instanceUrl() + "/services/a360/token", body);
      if (cdp.get("access_token") instanceof String token && !token.isEmpty()) {
        long ttl = cdp.get("expires_in") instanceof Number n ? n.longValue() : parseLong(cdp.get("expires_in"), tokenTtlSeconds);
        return new Snapshot(
            token,
            Secrets.validateInstanceUrl(cdp.get("instance_url"), "CDP instance_url"),
            leg.core(),
            System.currentTimeMillis() + ttl * 1000);
      }
      last = cdp;
      if (attempt < A360_RETRIES) Retry.sleep(A360_BACKOFF);
    }
    throw new IllegalStateException(
        "a360 CDP token exchange returned no access_token after " + (A360_RETRIES + 1) + " attempts (" + a360Diag(last) + ")");
  }

  private static long parseLong(Object value, long fallback) {
    if (value instanceof String s) {
      try {
        return Long.parseLong(s.trim());
      } catch (NumberFormatException e) {
        return fallback;
      }
    }
    return fallback;
  }

  /** Validate a leg-1 OAuth response into core credentials. */
  static CoreLeg coreFrom(Map<String, Object> core) {
    if (!(core.get("access_token") instanceof String accessToken) || accessToken.isEmpty()) {
      throw new IllegalStateException("core token exchange returned no access_token");
    }
    return new CoreLeg(
        new CoreCredentials(accessToken, Secrets.validateInstanceUrl(core.get("instance_url"), "core instance_url")),
        Pkce.userIdFromIdUrl(core.get("id")));
  }

  private static String a360Diag(Map<String, Object> body) {
    if (body == null) return "no response";
    StringBuilder out = new StringBuilder();
    for (String key : A360_DIAG_FIELDS) {
      Object value = body.get(key);
      if (value == null || "".equals(value) || Boolean.FALSE.equals(value)) continue;
      if (out.length() > 0) out.append("; ");
      out.append(key).append("=").append(Json.write(value));
    }
    if (out.length() > 0) return out.toString();
    return "no access_token; response keys: " + (body.isEmpty() ? "<empty>" : String.join(", ", new TreeSet<>(body.keySet())));
  }
}
