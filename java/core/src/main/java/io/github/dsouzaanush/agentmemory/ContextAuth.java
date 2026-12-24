// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

package io.github.dsouzaanush.agentmemory;

import io.github.dsouzaanush.agentmemory.api.OwnerType;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.Objects;

/**
 * Two-leg JWT to CDP bearer exchange with automatic refresh: the Python
 * {@code ContextAuth}. Leg 1 signs an RS256 JWT for a Salesforce core token;
 * leg 2 trades it at {@code /services/a360/token} for the Beacon token and base
 * URL. A backend acts for one end user, {@code xid}: the owner of every call made
 * with this auth.
 *
 * <pre>{@code
 * ContextAuth auth = ContextAuth.builder()
 *     .privateKey(Files.readString(Path.of(System.getenv("SF_PRIVATE_KEY_FILE"))))
 *     .consumerKey(System.getenv("SF_CONSUMER_KEY"))
 *     .subject(System.getenv("SF_INTEGRATION_USER"))
 *     .loginUrl(System.getenv("SF_LOGIN_HOST"))
 *     .aid("support-bot")
 *     .xid(customerId)
 *     .build();
 * }</pre>
 */
public final class ContextAuth extends ExchangeAuth {
  private final String privateKey;
  private final String consumerKey;
  private final String subject;
  private final String loginUrl;
  private final String aid;
  private final String xid;

  private ContextAuth(Builder b) {
    super(b.transport, b.tokenTtlSeconds);
    requireText(b.privateKey, "ContextAuth requires a privateKey (PEM)");
    requireText(b.consumerKey, "ContextAuth requires a consumerKey");
    requireText(b.subject, "ContextAuth requires a subject (the integration user)");
    requireText(b.aid, "ContextAuth requires aid (the registered agent id)");
    requireText(b.xid, "ContextAuth requires xid (the end user's external id)");
    this.privateKey = b.privateKey;
    this.consumerKey = b.consumerKey;
    this.subject = b.subject;
    this.loginUrl = Secrets.allowlistedLoginHost(b.loginUrl, "loginUrl");
    this.aid = b.aid;
    this.xid = b.xid;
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

  /** The service user is an individual's agent. */
  @Override
  public OwnerType defaultOwnerType() {
    return OwnerType.INDIVIDUAL;
  }

  String loginUrl() {
    return loginUrl;
  }

  String consumerKey() {
    return consumerKey;
  }

  String subject() {
    return subject;
  }

  @Override
  CoreLeg coreLeg() {
    Map<String, Object> claims = new LinkedHashMap<>();
    claims.put("sub", subject);
    claims.put("iss", consumerKey);
    claims.put("aud", "https://" + loginUrl);
    claims.put("exp", System.currentTimeMillis() / 1000 + tokenTtlSeconds);
    Map<String, String> form = new LinkedHashMap<>();
    form.put("grant_type", "urn:ietf:params:oauth:grant-type:jwt-bearer");
    form.put("assertion", Secrets.signJwt(claims, privateKey));
    return coreFrom(Http.postForm(transport, "https://" + loginUrl + "/services/oauth2/token", form));
  }

  @Override
  A360Ids a360Ids(CoreLeg leg) {
    return new A360Ids(aid, xid);
  }

  @Override
  public String toString() {
    return "ContextAuth[loginUrl=" + loginUrl + ", aid=" + aid + "]";
  }

  static void requireText(String value, String message) {
    if (value == null || value.isEmpty()) throw new IllegalArgumentException(message);
  }

  /** Builder for {@link ContextAuth}. */
  public static final class Builder {
    private String privateKey;
    private String consumerKey;
    private String subject;
    private String loginUrl;
    private String aid;
    private String xid;
    private Long tokenTtlSeconds;
    private Transport transport;

    private Builder() {}

    /** PEM-encoded RSA private key of the connected app (PKCS#8 or PKCS#1). */
    public Builder privateKey(String value) {
      privateKey = value;
      return this;
    }

    /** OAuth consumer key (client_id) of the connected app. */
    public Builder consumerKey(String value) {
      consumerKey = value;
      return this;
    }

    /** Salesforce username authorized for the JWT bearer flow. */
    public Builder subject(String value) {
      subject = value;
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

    /** The end user's external id, sent to a360 as {@code xid}. Required. */
    public Builder xid(String value) {
      xid = value;
      return this;
    }

    /** Requested JWT lifetime in seconds, and the token lifetime when a360 omits {@code expires_in}. Default 3600. */
    public Builder tokenTtlSeconds(long value) {
      tokenTtlSeconds = value;
      return this;
    }

    public Builder transport(Transport value) {
      transport = Objects.requireNonNull(value, "transport");
      return this;
    }

    public ContextAuth build() {
      return new ContextAuth(this);
    }
  }
}
