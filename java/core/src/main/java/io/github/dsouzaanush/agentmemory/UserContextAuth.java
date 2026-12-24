// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

package io.github.dsouzaanush.agentmemory;

import io.github.dsouzaanush.agentmemory.api.OwnerType;
import java.lang.System.Logger;
import java.time.Duration;
import java.util.ArrayDeque;
import java.util.Deque;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.Objects;
import java.util.function.Consumer;
import java.util.function.Supplier;

/**
 * "Log in with Salesforce" variant of {@link ContextAuth}: the Python
 * {@code UserContextAuth}. Leg 1 is a refresh_token grant from the user's own
 * OAuth login, so the CDP token acts as that user. The user's {@code 005...} id is
 * sent as the a360 {@code xid} and exposed as {@link #userId()}: it is the owner of
 * every call made with this auth. The cached token belongs to one user: build one
 * instance per login session.
 *
 * <p>Two ways to get the refresh token: {@link #login} (local tools: a loopback
 * listener catches the browser callback) or {@link #authorizationRequest} +
 * {@link #redeemCode} (a backend hosts the callback). When Salesforce rejects the
 * refresh token, every token method throws {@link ReauthRequired}.
 */
public final class UserContextAuth extends ExchangeAuth {
  /** Rarely occupied (the AWS CLI uses it too). Must match a callback URL on the ECA. */
  public static final int DEFAULT_LOGIN_PORT = 53682;

  public static final String DEFAULT_LOGIN_SCOPE = Pkce.DEFAULT_LOGIN_SCOPE;

  private static final Logger LOG = System.getLogger(UserContextAuth.class.getName());
  private static final int MAX_RETIRED = 16;

  private final String consumerKey;
  private final String consumerSecret;
  private final String loginUrl;
  private final String aid;
  private final Consumer<String> onRefreshToken;
  private final Supplier<String> loadRefreshToken;
  /** Set by {@link #fromStore}: delete the rejected token (only if still current). */
  private final Consumer<String> onReauth;
  /** Tokens Salesforce already rotated away from; a lagging store may still serve one. */
  private final Deque<String> retired = new ArrayDeque<>();
  private volatile String resolvedUserId = "";
  private String refreshToken;

  private UserContextAuth(Builder b, Consumer<String> onReauth) {
    super(b.transport, b.tokenTtlSeconds);
    if ((b.refreshToken == null || b.refreshToken.isEmpty()) && b.loadRefreshToken == null) {
      throw new IllegalArgumentException("UserContextAuth requires a non-empty refreshToken or a loadRefreshToken");
    }
    ContextAuth.requireText(b.consumerKey, "UserContextAuth requires a consumerKey");
    ContextAuth.requireText(b.aid, "UserContextAuth requires aid (the registered agent id)");
    this.consumerKey = b.consumerKey;
    this.consumerSecret = b.consumerSecret;
    this.loginUrl = Secrets.allowlistedLoginHost(b.loginUrl, "loginUrl");
    this.aid = b.aid;
    this.onRefreshToken = b.onRefreshToken;
    this.loadRefreshToken = b.loadRefreshToken;
    this.onReauth = onReauth;
    this.refreshToken = b.refreshToken == null ? "" : b.refreshToken;
  }

  public static Builder builder() {
    return new Builder();
  }

  /**
   * The auth for one user whose refresh token lives in {@code store}: read before
   * every refresh, rotated tokens written back, and a rejected token deleted (only
   * if still the stored one) just before {@link ReauthRequired} propagates. Save the
   * first token yourself after sign-in:
   * {@code store.save(login.orgId(), login.userId(), login.refreshToken())}.
   * {@code builder} carries the consumer key, login host and aid; its refresh-token
   * settings are replaced by the store.
   */
  public static UserContextAuth fromStore(RefreshTokenStore store, String orgId, String userId, Builder builder) {
    Objects.requireNonNull(store, "store");
    builder.refreshToken = null;
    builder.loadRefreshToken = () -> store.load(orgId, userId).orElse(null);
    builder.onRefreshToken = token -> store.save(orgId, userId, token);
    return new UserContextAuth(builder, rejected -> store.delete(orgId, userId, rejected));
  }

  /**
   * Sign the user in through their browser and return a ready auth. For local
   * tools with no web server: a short-lived listener on {@code 127.0.0.1:port}
   * catches the callback. Public client: consumer key only. The ECA must register
   * {@code http://localhost:<port>/callback} with "Require secret" off.
   */
  public static UserContextAuth login(LoginOptions options) {
    String host = Secrets.allowlistedLoginHost(options.loginUrl, "loginUrl");
    Logger logger = options.logger == null ? LOG : options.logger;
    Map<String, Object> token;
    try {
      token = LoopbackLogin.run(options, host);
    } catch (RuntimeException e) {
      Pkce.auditLogin(logger, "loopback", false, "127.0.0.1", null, null, e);
      throw e;
    }
    String userId = Pkce.userIdFromIdUrl(token.get("id"));
    Pkce.auditLogin(logger, "loopback", true, "127.0.0.1", Pkce.orgIdFromIdUrl(token.get("id")), userId, null);
    String refresh = (String) token.get("refresh_token");
    if (options.onRefreshToken != null) options.onRefreshToken.accept(refresh);
    Builder b =
        builder()
            .refreshToken(refresh)
            .consumerKey(options.consumerKey)
            .loginUrl(host)
            .aid(options.aid);
    if (options.tokenTtlSeconds != null) b.tokenTtlSeconds(options.tokenTtlSeconds);
    if (options.onRefreshToken != null) b.onRefreshToken(options.onRefreshToken);
    if (options.transport != null) b.transport(options.transport);
    UserContextAuth auth = b.build();
    auth.resolvedUserId = userId;
    return auth;
  }

  /**
   * Start a sign-in from your backend's /login route: the authorize URL to 302 to,
   * plus a fresh {@code state} and PKCE {@code codeVerifier} to keep server-side
   * (e.g. in a {@link LoginStateStore}) until the callback. {@code redirectUri}
   * must exactly match a callback URL on the ECA. {@code scope} null means
   * {@link #DEFAULT_LOGIN_SCOPE}.
   */
  public static AuthorizationRequest authorizationRequest(
      String consumerKey, String loginUrl, String redirectUri, String scope) {
    String host = Secrets.allowlistedLoginHost(loginUrl, "loginUrl");
    Pkce.validateRedirectUri(redirectUri);
    String state = Pkce.newState();
    String verifier = Pkce.newVerifier();
    String url =
        Pkce.authorizeUrl(host, consumerKey, redirectUri, scope == null ? DEFAULT_LOGIN_SCOPE : scope, state, verifier);
    return new AuthorizationRequest(url, state, verifier, redirectUri);
  }

  /**
   * Finish a sign-in in your backend's /callback route. {@code code} and
   * {@code state} come from the callback query; {@code saved} is the
   * {@link AuthorizationRequest} kept since /login. Throws on a state mismatch
   * (possible CSRF) and {@link ReauthRequired} when Salesforce rejects the code.
   * Every call writes an {@code audit: user_login} record.
   */
  public static UserLogin redeemCode(RedeemOptions o) {
    Logger logger = o.logger == null ? LOG : o.logger;
    UserLogin login;
    try {
      String host = Secrets.allowlistedLoginHost(o.loginUrl, "loginUrl");
      String expected = o.saved == null ? null : o.saved.state();
      if (expected == null || expected.isEmpty() || !Pkce.sameSecret(o.state == null ? "" : o.state, expected)) {
        throw new IllegalStateException("Salesforce login callback state mismatch; aborting");
      }
      if (o.code == null || o.code.isEmpty()) {
        throw new IllegalStateException("Salesforce login callback carried no authorization code");
      }
      Map<String, Object> token =
          Pkce.redeemAuthorizationCode(
              o.transport == null ? Transport.defaultTransport() : o.transport,
              host,
              o.consumerKey,
              o.consumerSecret,
              o.saved.redirectUri(),
              o.code,
              o.saved.codeVerifier());
      login =
          new UserLogin(
              (String) token.get("refresh_token"),
              Pkce.userIdFromIdUrl(token.get("id")),
              Pkce.orgIdFromIdUrl(token.get("id")),
              Secrets.validateInstanceUrl(token.get("instance_url"), "core instance_url"));
    } catch (RuntimeException e) {
      Pkce.auditLogin(logger, "backend", false, o.clientIp, null, null, e);
      throw e;
    }
    Pkce.auditLogin(logger, "backend", true, o.clientIp, login.orgId(), login.userId(), null);
    return login;
  }

  @Override
  public String aid() {
    return aid;
  }

  /** The logged-in user's {@code 005...} id, or "" before the first exchange. */
  public String userId() {
    return resolvedUserId;
  }

  /** The signed-in employee. */
  @Override
  public OwnerType defaultOwnerType() {
    return OwnerType.EMPLOYEE;
  }

  String loginUrl() {
    return loginUrl;
  }

  String consumerKey() {
    return consumerKey;
  }

  @Override
  CoreLeg coreLeg() {
    reload();
    try {
      return grant();
    } catch (ReauthRequired e) {
      // Another replica may have rotated the shared token since our load.
      if (reload()) {
        try {
          return grant();
        } catch (RuntimeException retry) {
          throw discard(retry);
        }
      }
      throw discard(e);
    } catch (RuntimeException e) {
      throw discard(e);
    }
  }

  @Override
  A360Ids a360Ids(CoreLeg leg) {
    // Resolved from this response, so the first exchange is user-scoped too.
    return new A360Ids(aid, leg.userId().isEmpty() ? null : leg.userId());
  }

  private CoreLeg grant() {
    if (refreshToken.isEmpty()) throw new ReauthRequired("no_refresh_token", "no stored refresh token for this user");
    Map<String, String> form = new LinkedHashMap<>();
    form.put("grant_type", "refresh_token");
    form.put("refresh_token", refreshToken);
    form.put("client_id", consumerKey);
    if (consumerSecret != null && !consumerSecret.isEmpty()) form.put("client_secret", consumerSecret);
    Map<String, Object> core;
    try {
      core = Http.postForm(transport, "https://" + loginUrl + "/services/oauth2/token", form);
    } catch (IngestionError e) {
      ReauthRequired reauth = Pkce.reauthFor(e.statusCode(), e.body());
      throw reauth != null ? reauth : e;
    }
    // With rotation the old token died the moment the grant succeeded: keep the new one before leg 2 can fail.
    if (core.get("refresh_token") instanceof String rotated && !rotated.isEmpty() && !rotated.equals(refreshToken)) {
      retired.addLast(refreshToken);
      if (retired.size() > MAX_RETIRED) retired.removeFirst();
      refreshToken = rotated;
      if (onRefreshToken != null) onRefreshToken.accept(rotated);
    }
    CoreLeg leg = coreFrom(core);
    if (!leg.userId().isEmpty()) resolvedUserId = leg.userId();
    return leg;
  }

  /** Adopt the stored refresh token; true if it replaced ours. */
  private boolean reload() {
    if (loadRefreshToken == null) return false;
    String latest = loadRefreshToken.get();
    if (latest == null || latest.isEmpty() || latest.equals(refreshToken) || retired.contains(latest)) return false;
    refreshToken = latest;
    return true;
  }

  /** On a dead grant, tell the store (best effort; never masks the error). */
  private RuntimeException discard(RuntimeException error) {
    if (error instanceof ReauthRequired && onReauth != null && !refreshToken.isEmpty()) {
      try {
        onReauth.accept(refreshToken);
      } catch (RuntimeException cleanup) {
        LOG.log(Logger.Level.WARNING, "[UserContextAuth] failed to delete dead refresh token: {0}", cleanup.getClass().getSimpleName());
      }
    }
    return error;
  }

  @Override
  public String toString() {
    return "UserContextAuth[loginUrl=" + loginUrl + ", aid=" + aid + ", userId=" + resolvedUserId + "]";
  }

  /** Builder for {@link UserContextAuth}. */
  public static final class Builder {
    private String refreshToken;
    private String consumerKey;
    private String consumerSecret;
    private String loginUrl;
    private String aid;
    private Long tokenTtlSeconds;
    private Consumer<String> onRefreshToken;
    private Supplier<String> loadRefreshToken;
    private Transport transport;

    private Builder() {}

    /** Refresh token from the user's interactive OAuth login. Optional with {@link #loadRefreshToken}. */
    public Builder refreshToken(String value) {
      refreshToken = value;
      return this;
    }

    /** Connected app / ECA client id. */
    public Builder consumerKey(String value) {
      consumerKey = value;
      return this;
    }

    /** ECA client secret for a confidential client. Omit for a public client. */
    public Builder consumerSecret(String value) {
      consumerSecret = value;
      return this;
    }

    /** Bare login host, e.g. {@code login.salesforce.com} (no scheme). */
    public Builder loginUrl(String value) {
      loginUrl = value;
      return this;
    }

    /** Registered agent id, sent to a360 as {@code aid}. Required. */
    public Builder aid(String value) {
      aid = value;
      return this;
    }

    /** Fallback lifetime in seconds when a360 omits {@code expires_in}. */
    public Builder tokenTtlSeconds(long value) {
      tokenTtlSeconds = value;
      return this;
    }

    /**
     * Called with the new refresh token whenever Salesforce rotates it. Runs
     * before leg 2 and must be durable when it returns: the old token is dead.
     */
    public Builder onRefreshToken(Consumer<String> value) {
      onRefreshToken = value;
      return this;
    }

    /**
     * Returns the latest stored refresh token. Called before every refresh grant,
     * and once more if that grant fails with {@code invalid_grant}, so replicas
     * sharing one user's token pick up a rotation done elsewhere.
     */
    public Builder loadRefreshToken(Supplier<String> value) {
      loadRefreshToken = value;
      return this;
    }

    public Builder transport(Transport value) {
      transport = Objects.requireNonNull(value, "transport");
      return this;
    }

    public UserContextAuth build() {
      return new UserContextAuth(this, null);
    }
  }

  /** Options of {@link #login}. {@code consumerKey}, {@code loginUrl} and {@code aid} are required. */
  public static final class LoginOptions {
    String consumerKey;
    String loginUrl;
    String aid;
    String scope;
    int port = DEFAULT_LOGIN_PORT;
    Duration timeout = Duration.ofMinutes(5);
    Long tokenTtlSeconds;
    Consumer<String> onRefreshToken;
    Consumer<String> openBrowser;
    Logger logger;
    Transport transport;

    public LoginOptions consumerKey(String value) {
      consumerKey = value;
      return this;
    }

    public LoginOptions loginUrl(String value) {
      loginUrl = value;
      return this;
    }

    public LoginOptions aid(String value) {
      aid = value;
      return this;
    }

    /** Default {@link #DEFAULT_LOGIN_SCOPE}. */
    public LoginOptions scope(String value) {
      scope = value;
      return this;
    }

    /** Default {@link #DEFAULT_LOGIN_PORT}. */
    public LoginOptions port(int value) {
      port = value;
      return this;
    }

    /** How long to wait for the browser callback. Default 5 minutes. */
    public LoginOptions timeout(Duration value) {
      timeout = value;
      return this;
    }

    public LoginOptions tokenTtlSeconds(long value) {
      tokenTtlSeconds = value;
      return this;
    }

    public LoginOptions onRefreshToken(Consumer<String> value) {
      onRefreshToken = value;
      return this;
    }

    /** Opens the authorize URL. Default: the platform's {@code open} / {@code start} / {@code xdg-open}. */
    public LoginOptions openBrowser(Consumer<String> value) {
      openBrowser = value;
      return this;
    }

    /** Where the {@code audit: user_login} record goes. */
    public LoginOptions logger(Logger value) {
      logger = value;
      return this;
    }

    public LoginOptions transport(Transport value) {
      transport = value;
      return this;
    }
  }

  /** Options of {@link #redeemCode}. */
  public static final class RedeemOptions {
    String code;
    String state;
    AuthorizationRequest saved;
    String consumerKey;
    String consumerSecret;
    String loginUrl;
    String clientIp;
    Logger logger;
    Transport transport;

    /** {@code code} from the callback query. */
    public RedeemOptions code(String value) {
      code = value;
      return this;
    }

    /** {@code state} from the callback query. */
    public RedeemOptions state(String value) {
      state = value;
      return this;
    }

    /** The request {@link #authorizationRequest} returned, e.g. from {@link LoginStateStore#consume}. */
    public RedeemOptions saved(AuthorizationRequest value) {
      saved = value;
      return this;
    }

    public RedeemOptions consumerKey(String value) {
      consumerKey = value;
      return this;
    }

    public RedeemOptions consumerSecret(String value) {
      consumerSecret = value;
      return this;
    }

    public RedeemOptions loginUrl(String value) {
      loginUrl = value;
      return this;
    }

    /** The browser's address, for the audit record. */
    public RedeemOptions clientIp(String value) {
      clientIp = value;
      return this;
    }

    public RedeemOptions logger(Logger value) {
      logger = value;
      return this;
    }

    public RedeemOptions transport(Transport value) {
      transport = value;
      return this;
    }
  }
}
