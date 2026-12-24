// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

package io.github.dsouzaanush.agentmemory;

import io.github.dsouzaanush.agentmemory.api.OwnerType;
import java.lang.System.Logger;
import java.lang.System.Logger.Level;
import java.net.URI;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.util.Map;
import java.util.Objects;

/**
 * Demo / onboarding auth: one {@code apiKey} instead of the four connected-app
 * credentials. The Python {@code ApiKeyAuth}. On first use it downloads the
 * credential bundle from {@code GET {secretServerUrl}/api/secret}, builds an inner
 * {@link ContextAuth} and delegates to it, so it is interchangeable with
 * {@code ContextAuth}. Production should pass credentials to {@code ContextAuth}.
 *
 * <p>Fails closed: no default secret server, https only, redirects refused (they
 * would carry {@code x-api-key} to another host), and the bundle's login host
 * must be a {@code *.salesforce.com} host before any assertion is sent to it.
 */
public final class ApiKeyAuth implements PerCallAuth {
  /** Env var supplying the secret-server base URL when {@code secretServerUrl} is not set. */
  public static final String SECRET_SERVER_URL_ENV = "AGENTIC_CONTEXT_SECRET_SERVER_URL";

  private final String apiKey;
  private final String aid;
  private final String xid;
  private final String secretServerUrl;
  private final Long tokenTtlSeconds;
  private final Transport transport;
  private final Logger log;
  private volatile ContextAuth inner;
  private volatile String resolvedAgentId = "";

  private ApiKeyAuth(Builder b) {
    ContextAuth.requireText(b.apiKey, "ApiKeyAuth requires a non-empty apiKey");
    ContextAuth.requireText(b.aid, "ApiKeyAuth requires aid (the registered agent id)");
    ContextAuth.requireText(b.xid, "ApiKeyAuth requires xid (the end user's external id)");
    this.apiKey = b.apiKey;
    this.aid = b.aid;
    this.xid = b.xid;
    String url = b.secretServerUrl != null && !b.secretServerUrl.isEmpty() ? b.secretServerUrl : System.getenv(SECRET_SERVER_URL_ENV);
    this.secretServerUrl = requireHttpsSecretUrl(url == null ? "" : url);
    this.tokenTtlSeconds = b.tokenTtlSeconds;
    this.transport = b.transport == null ? Transport.defaultTransport() : b.transport;
    this.log = b.logger == null ? System.getLogger(ApiKeyAuth.class.getName()) : b.logger;
  }

  public static Builder builder() {
    return new Builder();
  }

  @Override
  public String aid() {
    return aid;
  }

  /** The end user's external id: the owner of every call made with this auth. */
  public String xid() {
    return xid;
  }

  /** The bundle's {@code agentId}, or "" before the first token fetch (or when the bundle has none). */
  public String agentId() {
    return resolvedAgentId;
  }

  @Override
  public OwnerType defaultOwnerType() {
    return OwnerType.INDIVIDUAL;
  }

  @Override
  public String getToken() {
    return resolve().getToken();
  }

  @Override
  public String getBaseUrl() {
    return resolve().getBaseUrl();
  }

  @Override
  public CoreCredentials getCoreCreds() {
    return resolve().getCoreCreds();
  }

  /** Drops the cached token. The bundle is not downloaded again: the secret server is not the source of 401s. */
  @Override
  public void invalidate() {
    ContextAuth current = inner;
    if (current != null) current.invalidate();
  }

  /** Download the bundle once; concurrent callers share the download, and a failure is retried on the next call. */
  private ContextAuth resolve() {
    ContextAuth current = inner;
    if (current != null) return current;
    synchronized (this) {
      if (inner != null) return inner;
      Bundle bundle = download();
      ContextAuth.Builder b =
          ContextAuth.builder()
              .privateKey(bundle.privateKey)
              .consumerKey(bundle.consumerKey)
              .subject(bundle.subject)
              .loginUrl(bundle.loginUrl)
              .aid(aid)
              .xid(xid)
              .transport(transport);
      if (tokenTtlSeconds != null) b.tokenTtlSeconds(tokenTtlSeconds);
      inner = b.build();
      resolvedAgentId = bundle.agentId;
      log.log(
          Level.INFO,
          "[ApiKeyAuth] credential bundle loaded from secret server: actor={0} target={1} outcome=success agent_id={2}",
          Secrets.keyHint(apiKey),
          secretServerUrl,
          bundle.agentId.isEmpty() ? "<none>" : bundle.agentId);
      return inner;
    }
  }

  private Bundle download() {
    String url = secretServerUrl + "/api/secret";
    for (int attempt = 0; ; attempt++) {
      try {
        HttpRequest request =
            HttpRequest.newBuilder(URI.create(url)).timeout(Http.AUTH_TIMEOUT).header("x-api-key", apiKey).GET().build();
        HttpResponse<String> response = Http.send(transport, request);
        if (!Http.ok(response)) {
          // The body is withheld: it comes from outside Salesforce and is not ours to echo.
          IngestionError error = new IngestionError(response.statusCode(), "<secret server response withheld>");
          if (attempt >= Retry.MAX_RETRIES || !Retry.isRetryable(error)) {
            log.log(
                Level.WARNING,
                "[ApiKeyAuth] credential bundle download failed: actor={0} target={1} outcome=failure http_status={2}",
                Secrets.keyHint(apiKey),
                url,
                response.statusCode());
          }
          throw error;
        }
        try {
          return parseSecretResponse(Json.objectOrNull(response.body()));
        } catch (IllegalStateException e) {
          // Logged without the bundle or its (possibly crafted) login host.
          log.log(
              Level.WARNING,
              "[ApiKeyAuth] credential bundle rejected: actor={0} target={1} outcome=rejected reason=invalid_bundle",
              Secrets.keyHint(apiKey),
              url);
          throw e;
        }
      } catch (RuntimeException e) {
        if (!Retry.isRetryable(e) || attempt >= Retry.MAX_RETRIES) throw e;
        Retry.sleep(Retry.delay(attempt, e));
      }
    }
  }

  private record Bundle(String privateKey, String consumerKey, String subject, String loginUrl, String agentId) {
    @Override
    public String toString() {
      return "Bundle[<redacted>]";
    }
  }

  /** Validate a {@code GET /api/secret} body. Never echoes it: it may be attacker-crafted. */
  static Bundle parseSecretResponse(Map<String, Object> payload) {
    Object secret = payload == null ? null : payload.get("secret");
    if (!(secret instanceof Map<?, ?> s)) {
      throw new IllegalStateException(
          "secret server returned a malformed credential bundle (expected a JSON object with a 'secret' field)");
    }
    // The server labels the login host "loginUrl", falling back to "aud".
    String loginUrl = str(s.get("loginUrl"));
    if (loginUrl.isEmpty()) loginUrl = str(s.get("aud"));
    loginUrl = loginUrl.replaceAll("/+$", "");
    if (str(s.get("privateKey")).isEmpty() || str(s.get("consumerKey")).isEmpty() || str(s.get("subject")).isEmpty() || loginUrl.isEmpty()) {
      throw new IllegalStateException(
          "secret server returned an incomplete credential bundle (missing privateKey/consumerKey/subject/loginUrl)");
    }
    // The signed assertion (consumer key + subject) is posted to this host.
    if (!Secrets.ALLOWED_HOST.matcher(loginUrl).matches()) {
      throw new IllegalStateException(
          "secret server returned a login host outside the allowlist (expected a *.salesforce.com host)");
    }
    return new Bundle(str(s.get("privateKey")), str(s.get("consumerKey")), str(s.get("subject")), loginUrl, str(s.get("agentId")));
  }

  private static String str(Object value) {
    return value instanceof String s ? s : "";
  }

  private static String requireHttpsSecretUrl(String value) {
    if (value.isEmpty()) {
      throw new IllegalArgumentException(
          "ApiKeyAuth requires an explicit secretServerUrl (or the " + SECRET_SERVER_URL_ENV + " env var); no default secret server is built in");
    }
    if (!value.startsWith("https://")) {
      throw new IllegalArgumentException(
          "secretServerUrl must be https:// (refusing to send the api key over an unencrypted connection)");
    }
    return value.replaceAll("/+$", "");
  }

  @Override
  public String toString() {
    return "ApiKeyAuth[actor=" + Secrets.keyHint(apiKey) + ", aid=" + aid + "]";
  }

  /** Builder for {@link ApiKeyAuth}. */
  public static final class Builder {
    private String apiKey;
    private String aid;
    private String xid;
    private String secretServerUrl;
    private Long tokenTtlSeconds;
    private Transport transport;
    private Logger logger;

    private Builder() {}

    /** Portal-minted key. Sent only as the {@code x-api-key} header, never in a URL. */
    public Builder apiKey(String value) {
      apiKey = value;
      return this;
    }

    public Builder aid(String value) {
      aid = value;
      return this;
    }

    public Builder xid(String value) {
      xid = value;
      return this;
    }

    /** Secret-server base URL (https only). Falls back to {@link #SECRET_SERVER_URL_ENV}. */
    public Builder secretServerUrl(String value) {
      secretServerUrl = value;
      return this;
    }

    public Builder tokenTtlSeconds(long value) {
      tokenTtlSeconds = value;
      return this;
    }

    public Builder transport(Transport value) {
      transport = Objects.requireNonNull(value, "transport");
      return this;
    }

    /** Audit records (key fingerprint, host, outcome; never the key or bundle). */
    public Builder logger(Logger value) {
      logger = value;
      return this;
    }

    public ApiKeyAuth build() {
      return new ApiKeyAuth(this);
    }
  }
}
