// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

import { createHash, createSign } from 'node:crypto';
import {
  DEFAULT_LOGIN_SCOPE,
  ReauthRequired,
  auditLogin,
  authorizeUrl,
  loopbackLogin,
  newState,
  newVerifier,
  orgIdFromIdUrl,
  reauthFor,
  redeemAuthorizationCode,
  sameSecret,
  userIdFromIdUrl,
  validateRedirectUri,
  type AuditLogger,
  type AuthorizationRequest,
  type UserLogin,
} from './pkce.ts';
import { IngestionError, MAX_RETRIES, isRetryable, retryDelayMs, statusError } from './retry.ts';
import type { RefreshTokenStore } from './stores.ts';

/** Anything that can mint the Beacon bearer token. `invalidate` is called once on a 401. */
/**
 * @internal Fields that identify an auth without a token fetch (login host,
 * consumer key, subject, xid; '' when unset). `AgentContextClient` compares
 * them before accepting a second auth object for the bound identity.
 */
export interface AuthIdentity {
  loginUrl: string;
  consumerKey: string;
  subject: string;
  xid: string;
}

export interface TokenProvider {
  getToken(): string | Promise<string>;
  invalidate?(): void;
}

/** Leg 1 of the exchange: the Salesforce core token and the org instance URL it is valid on. */
export interface CoreCredentials {
  accessToken: string;
  /** `https://{host}`, allowlisted to *.salesforce.com when it came from an exchange. */
  instanceUrl: string;
}

/**
 * Anything that can hand out core Salesforce credentials, for APIs on the org
 * instance (Agent Configuration, Data Cloud query) rather than Beacon.
 * `ContextAuth`, `UserContextAuth` and `ApiKeyAuth` all implement it.
 */
export interface CoreCredentialsProvider {
  getCoreCreds(): Promise<CoreCredentials>;
  invalidate?(): void;
}

export interface ContextAuthOptions {
  /** PEM-encoded RSA private key of the connected app. */
  privateKey: string;
  /** OAuth consumer key (client_id) of the connected app. */
  consumerKey: string;
  /** Salesforce username authorised for the JWT bearer flow. */
  subject: string;
  /** Bare login host, e.g. "login.salesforce.com" (no scheme). */
  loginUrl: string;
  /** Requested JWT lifetime in seconds. */
  tokenTtl?: number;
  /** Registered agent id, sent to a360 as `aid`. Required. */
  aid: string;
  /** The end user's external id, sent to a360 as `xid`. Required; it is the owner of calls made with this auth. */
  xid: string;
  fetch?: typeof fetch;
}

// Same allowlist as auth.py: bare *.salesforce.com hosts only, so a tampered
// login host or instance_url can never receive credentials or a bearer token.
const ALLOWED_HOST = /^[A-Za-z0-9][A-Za-z0-9.-]*\.salesforce\.com$/;
const REFRESH_BUFFER_MS = 5 * 60_000;
const A360_RETRIES = 2;
const A360_BACKOFF_MS = 800;
const A360_DIAG_FIELDS = ['error', 'error_description', 'message', 'errorCode', 'error_uri'];

interface Snapshot {
  token: string;
  baseUrl: string;
  core: CoreCredentials;
  expiresAt: number;
}

interface CoreLeg {
  core: CoreCredentials;
  /** `005…` parsed from the core response's `id` URL ('' when absent). */
  userId: string;
}

/**
 * The shared two-leg exchange: a subclass supplies leg 1 (a core token), this
 * class runs leg 2 at `/services/a360/token`, caches the result as one
 * snapshot (so the Beacon token, base URL and core credentials never tear),
 * refreshes 5 minutes before expiry, and shares one in-flight exchange
 * between concurrent callers.
 */
abstract class ExchangeAuth implements TokenProvider, CoreCredentialsProvider {
  protected readonly fetchImpl: typeof fetch;
  protected readonly tokenTtl: number;
  private snapshot?: Snapshot;
  private inflight?: Promise<Snapshot>;

  protected constructor(opts: { tokenTtl?: number; fetch?: typeof fetch }) {
    this.tokenTtl = opts.tokenTtl ?? 3600;
    this.fetchImpl = opts.fetch ?? fetch;
  }

  /** Leg 1: obtain a core access token and its validated instance URL. */
  protected abstract coreLeg(): Promise<CoreLeg>;

  /** `aid` / `xid` for leg 2, given leg 1's result. */
  protected abstract a360Ids(leg: CoreLeg): { aid?: string; xid?: string };

  async getToken(): Promise<string> {
    return (await this.current()).token;
  }

  /** Beacon base URL discovered by the exchange. */
  async getBaseUrl(): Promise<string> {
    return (await this.current()).baseUrl;
  }

  /**
   * The leg-1 core token and org instance URL, for APIs on the org itself
   * (Agent Configuration, `/services/data/vXX.X/ssot/...`) that do not accept
   * the Beacon token. Same cache and refresh as `getToken`.
   */
  async getCoreCreds(): Promise<CoreCredentials> {
    return { ...(await this.current()).core };
  }

  invalidate(): void {
    if (this.snapshot) this.snapshot = { ...this.snapshot, expiresAt: 0 };
  }

  private async current(): Promise<Snapshot> {
    const snap = this.snapshot;
    if (snap && Date.now() < snap.expiresAt - REFRESH_BUFFER_MS) return snap;
    this.inflight ??= this.refresh().finally(() => (this.inflight = undefined));
    // Inside the buffer window the old token is still valid; don't make readers wait.
    if (snap && Date.now() < snap.expiresAt) {
      // Nobody awaits this refresh, and Node exits on an unhandled rejection. The next read tries again.
      this.inflight.catch(() => undefined);
      return snap;
    }
    return this.inflight;
  }

  private async refresh(): Promise<Snapshot> {
    for (let attempt = 0; ; attempt++) {
      try {
        this.snapshot = await this.exchange();
        return this.snapshot;
      } catch (error) {
        if (!isRetryable(error) || attempt >= MAX_RETRIES) throw error;
        await new Promise((r) => setTimeout(r, retryDelayMs(attempt, error)));
      }
    }
  }

  private async exchange(): Promise<Snapshot> {
    const leg = await this.coreLeg();
    const { aid, xid } = this.a360Ids(leg);
    const body: Record<string, string> = {
      grant_type: 'urn:salesforce:grant-type:external:cdp',
      subject_token: leg.core.accessToken,
      subject_token_type: 'urn:ietf:params:oauth:token-type:access_token',
    };
    if (aid) body.aid = aid;
    if (xid) body.xid = xid;

    // a360 can answer 200 without a token (transient glitch or a refusal);
    // retry briefly, then fail with its non-secret diagnostic fields.
    let last: unknown;
    for (let attempt = 0; attempt <= A360_RETRIES; attempt++) {
      const cdp = await this.postForm(`${leg.core.instanceUrl}/services/a360/token`, body);
      if (typeof cdp.access_token === 'string' && cdp.access_token) {
        return {
          token: cdp.access_token,
          baseUrl: validateInstanceUrl(cdp.instance_url, 'CDP instance_url'),
          core: leg.core,
          expiresAt: Date.now() + Number(cdp.expires_in ?? this.tokenTtl) * 1000,
        };
      }
      last = cdp;
      if (attempt < A360_RETRIES) await new Promise((r) => setTimeout(r, A360_BACKOFF_MS));
    }
    throw new Error(`a360 CDP token exchange returned no access_token after ${A360_RETRIES + 1} attempts (${a360Diag(last)})`);
  }

  protected async postForm(url: string, form: Record<string, string>): Promise<Record<string, any>> {
    const res = await this.fetchImpl(url, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(form),
      // A 307/308 would replay the assertion / refresh token / client secret to
      // the new host; the Python client (httpx) never follows redirects either.
      redirect: 'error',
      signal: AbortSignal.timeout(30_000),
    });
    // IngestionError so the shared retry policy classifies 5xx/429 as transient.
    if (!res.ok) throw statusError(res, await res.text());
    return (await res.json()) as Record<string, any>;
  }

  /** Validate a leg-1 OAuth response into core credentials. */
  protected coreFrom(core: Record<string, any>): CoreLeg {
    const accessToken = core.access_token;
    if (typeof accessToken !== 'string' || !accessToken) throw new Error('core token exchange returned no access_token');
    return {
      core: { accessToken, instanceUrl: validateInstanceUrl(core.instance_url, 'core instance_url') },
      userId: typeof core.id === 'string' ? (core.id.split('/').pop() ?? '') : '',
    };
  }
}

/**
 * Two-leg JWT → CDP bearer exchange with automatic refresh. Port of the Python
 * `ContextAuth` (src/agentic_context/auth.py): leg 1 signs an RS256 JWT for a
 * Salesforce core token, leg 2 trades it at `/services/a360/token` for the
 * Beacon token and base URL. The CDP token acts as the connected app's
 * service user.
 */
export class ContextAuth extends ExchangeAuth {
  /** The owner type adapters default to with this auth (the service user is an individual). */
  readonly defaultOwnerType = 'individual' as const;
  private readonly opts: Omit<ContextAuthOptions, 'fetch' | 'tokenTtl'>;

  constructor(opts: ContextAuthOptions) {
    super(opts);
    if (!opts.aid) throw new Error('ContextAuth requires aid (the registered agent id)');
    if (!opts.xid) throw new Error("ContextAuth requires xid (the end user's external id)");
    this.opts = { ...opts, loginUrl: allowlistedLoginHost(opts.loginUrl, 'loginUrl') };
  }

  /** The registered agent id. */
  get aid(): string {
    return this.opts.aid;
  }

  /** The end user's external id: the owner of every call made with this auth. */
  get xid(): string {
    return this.opts.xid;
  }

  /** @internal */
  get identity(): AuthIdentity {
    const { loginUrl, consumerKey, subject, xid } = this.opts;
    return { loginUrl, consumerKey, subject, xid };
  }

  protected async coreLeg(): Promise<CoreLeg> {
    const { loginUrl, consumerKey, subject, privateKey } = this.opts;
    const assertion = signJwt({ sub: subject, iss: consumerKey, aud: `https://${loginUrl}`, exp: Math.floor(Date.now() / 1000) + this.tokenTtl }, privateKey);
    return this.coreFrom(
      await this.postForm(`https://${loginUrl}/services/oauth2/token`, {
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        assertion,
      }),
    );
  }

  protected a360Ids() {
    return { aid: this.opts.aid, xid: this.opts.xid };
  }
}

export interface UserContextAuthOptions {
  /** Refresh token from the user's interactive OAuth login. Optional when `loadRefreshToken` is given. */
  refreshToken?: string;
  /** Connected app / ECA client id. */
  consumerKey: string;
  /** ECA client secret for a confidential client. Omit for a public client (consumer key only), e.g. one from `login`. */
  consumerSecret?: string;
  /** Bare login host, e.g. "login.salesforce.com" (no scheme). */
  loginUrl: string;
  /** Registered agent id, sent to a360 as `aid`. Required. */
  aid: string;
  /** Fallback lifetime in seconds when a360 omits `expires_in`. */
  tokenTtl?: number;
  /**
   * Called with the new refresh token whenever Salesforce rotates it. Runs
   * before leg 2 and must be durable when it resolves: the old token is already dead.
   */
  onRefreshToken?: (refreshToken: string) => unknown;
  /**
   * Returns the latest stored refresh token. Called before every refresh grant,
   * and once more if that grant fails with `invalid_grant`, so replicas sharing
   * one user's token pick up a rotation done elsewhere instead of forcing a re-login.
   */
  loadRefreshToken?: () => string | undefined | Promise<string | undefined>;
  fetch?: typeof fetch;
}

/**
 * "Log in with Salesforce" variant of `ContextAuth`. Port of the Python
 * `UserContextAuth`: leg 1 is a refresh_token grant from the user's own OAuth
 * login, so the CDP token acts as that user. The user's `005…` id is sent as
 * the a360 `xid` and exposed as `userId`: it is the owner of every call made
 * with this auth. The cached token belongs to one user: build one instance per
 * login session.
 *
 * Two ways to get the refresh token: `login` (local tools: a loopback listener
 * catches the browser callback) or `authorizationRequest` + `redeemCode` (a
 * backend hosts the callback). When Salesforce rejects the refresh token,
 * every token method throws `ReauthRequired`.
 */
export class UserContextAuth extends ExchangeAuth {
  /** The owner type adapters default to with this auth: the signed-in employee. */
  readonly defaultOwnerType = 'employee' as const;
  private readonly opts: Omit<UserContextAuthOptions, 'fetch' | 'tokenTtl'>;
  private resolvedUserId = '';
  private refreshToken: string;
  /** Tokens Salesforce already rotated away from; a lagging store may still serve one. */
  private readonly retired: string[] = [];
  /** Set by `fromStore`: delete the rejected token (only if still current). */
  private onReauth?: (rejected: string) => unknown;

  constructor(opts: UserContextAuthOptions) {
    super(opts);
    if (!opts.refreshToken && !opts.loadRefreshToken) {
      throw new Error('UserContextAuth requires a non-empty refreshToken or a loadRefreshToken');
    }
    this.opts = { ...opts, loginUrl: allowlistedLoginHost(opts.loginUrl, 'loginUrl') };
    this.refreshToken = opts.refreshToken ?? '';
  }

  /**
   * The auth for one user whose refresh token lives in `store`: read before
   * every refresh, rotated tokens written back, and a rejected token deleted
   * (only if still the stored one) just before `ReauthRequired` propagates.
   * Save the first token yourself after sign-in: `store.save(login.orgId, login.userId, login.refreshToken)`.
   */
  static fromStore(
    store: RefreshTokenStore,
    opts: Omit<UserContextAuthOptions, 'refreshToken' | 'loadRefreshToken' | 'onRefreshToken'> & { orgId: string; userId: string },
  ): UserContextAuth {
    const { orgId, userId, ...rest } = opts;
    const auth = new UserContextAuth({
      ...rest,
      loadRefreshToken: () => store.load(orgId, userId),
      onRefreshToken: (token) => store.save(orgId, userId, token),
    });
    auth.onReauth = (rejected) => store.delete(orgId, userId, { ifToken: rejected });
    return auth;
  }

  /**
   * Sign the user in through their browser and return a ready auth. For local
   * tools with no web server: a short-lived listener on `127.0.0.1:port`
   * catches the callback. Public client: consumer key only. The ECA must
   * register `http://localhost:<port>/callback` with "Require secret" off.
   */
  static async login(opts: {
    consumerKey: string;
    loginUrl: string;
    aid: string;
    scope?: string;
    port?: number;
    timeoutMs?: number;
    tokenTtl?: number;
    onRefreshToken?: (refreshToken: string) => unknown;
    openBrowser?: (url: string) => unknown;
    logger?: AuditLogger;
    fetch?: typeof fetch;
  }): Promise<UserContextAuth> {
    const loginUrl = allowlistedLoginHost(opts.loginUrl, 'loginUrl');
    const logger = opts.logger ?? console;
    let token: Record<string, any>;
    try {
      token = await loopbackLogin({ ...opts, loginUrl });
    } catch (error) {
      auditLogin(logger, 'loopback', 'denied', { sourceIp: '127.0.0.1', error });
      throw error;
    }
    const userId = userIdFromIdUrl(token.id);
    auditLogin(logger, 'loopback', 'success', { sourceIp: '127.0.0.1', orgId: orgIdFromIdUrl(token.id), userId });
    await opts.onRefreshToken?.(token.refresh_token);
    const auth = new UserContextAuth({
      refreshToken: token.refresh_token,
      consumerKey: opts.consumerKey,
      loginUrl,
      aid: opts.aid,
      tokenTtl: opts.tokenTtl,
      onRefreshToken: opts.onRefreshToken,
      fetch: opts.fetch,
    });
    auth.resolvedUserId = userId;
    return auth;
  }

  /**
   * Start a sign-in from your backend's /login route: the authorize URL to
   * 302 to, plus a fresh `state` and PKCE `codeVerifier` to keep server-side
   * (e.g. in a `LoginStateStore`) until the callback. `redirectUri` must
   * exactly match a callback URL on the ECA.
   */
  static authorizationRequest(opts: { consumerKey: string; loginUrl: string; redirectUri: string; scope?: string }): AuthorizationRequest {
    const loginUrl = allowlistedLoginHost(opts.loginUrl, 'loginUrl');
    validateRedirectUri(opts.redirectUri);
    const state = newState();
    const codeVerifier = newVerifier();
    return {
      url: authorizeUrl({
        loginUrl,
        consumerKey: opts.consumerKey,
        redirectUri: opts.redirectUri,
        scope: opts.scope ?? DEFAULT_LOGIN_SCOPE,
        state,
        verifier: codeVerifier,
      }),
      state,
      codeVerifier,
      redirectUri: opts.redirectUri,
    };
  }

  /**
   * Finish a sign-in in your backend's /callback route. `code` and `state`
   * come from the callback query; `expectedState`, `codeVerifier` and
   * `redirectUri` from the saved `AuthorizationRequest`. Throws on a state
   * mismatch (possible CSRF) and `ReauthRequired` when Salesforce rejects the
   * code. Every call writes an `audit: user_login` record; pass `clientIp`.
   */
  static async redeemCode(opts: {
    code: string;
    state: string;
    expectedState: string;
    codeVerifier: string;
    redirectUri: string;
    consumerKey: string;
    consumerSecret?: string;
    loginUrl: string;
    clientIp?: string;
    logger?: AuditLogger;
    fetch?: typeof fetch;
  }): Promise<UserLogin> {
    const logger = opts.logger ?? console;
    let login: UserLogin;
    try {
      const loginUrl = allowlistedLoginHost(opts.loginUrl, 'loginUrl');
      if (!opts.expectedState || !sameSecret(opts.state ?? '', opts.expectedState)) {
        throw new Error('Salesforce login callback state mismatch; aborting');
      }
      if (!opts.code) throw new Error('Salesforce login callback carried no authorization code');
      const token = await redeemAuthorizationCode(opts.fetch ?? fetch, {
        loginUrl,
        consumerKey: opts.consumerKey,
        consumerSecret: opts.consumerSecret,
        redirectUri: opts.redirectUri,
        code: opts.code,
        verifier: opts.codeVerifier,
      });
      login = {
        refreshToken: token.refresh_token,
        userId: userIdFromIdUrl(token.id),
        orgId: orgIdFromIdUrl(token.id),
        instanceUrl: validateInstanceUrl(token.instance_url, 'core instance_url'),
      };
    } catch (error) {
      auditLogin(logger, 'backend', 'denied', { sourceIp: opts.clientIp, error });
      throw error;
    }
    auditLogin(logger, 'backend', 'success', { sourceIp: opts.clientIp, orgId: login.orgId, userId: login.userId });
    return login;
  }

  /** The logged-in user's `005…` id, or "" before the first exchange. */
  /** The registered agent id. */
  get aid(): string {
    return this.opts.aid;
  }

  /** @internal */
  get identity(): AuthIdentity {
    return { loginUrl: this.opts.loginUrl, consumerKey: this.opts.consumerKey, subject: '', xid: '' };
  }

  get userId(): string {
    return this.resolvedUserId;
  }

  protected async coreLeg(): Promise<CoreLeg> {
    await this.reload();
    try {
      return await this.grant();
    } catch (error) {
      // Another replica may have rotated the shared token since our load.
      if (error instanceof ReauthRequired && (await this.reload())) {
        try {
          return await this.grant();
        } catch (retryError) {
          throw await this.discard(retryError);
        }
      }
      throw await this.discard(error);
    }
  }

  protected a360Ids(leg: CoreLeg) {
    // Resolved from this response, so the first exchange is user-scoped too.
    return { aid: this.opts.aid, xid: leg.userId || undefined };
  }

  private async grant(): Promise<CoreLeg> {
    if (!this.refreshToken) throw new ReauthRequired('no_refresh_token', 'no stored refresh token for this user');
    const { loginUrl, consumerKey, consumerSecret } = this.opts;
    const form: Record<string, string> = { grant_type: 'refresh_token', refresh_token: this.refreshToken, client_id: consumerKey };
    if (consumerSecret) form.client_secret = consumerSecret;
    let core: Record<string, any>;
    try {
      core = await this.postForm(`https://${loginUrl}/services/oauth2/token`, form);
    } catch (error) {
      throw (error instanceof IngestionError && reauthFor(error.statusCode, error.body)) || error;
    }
    // With rotation the old token died the moment the grant succeeded: capture the new one before leg 2 can fail.
    if (typeof core.refresh_token === 'string' && core.refresh_token && core.refresh_token !== this.refreshToken) {
      this.retired.push(this.refreshToken);
      if (this.retired.length > 16) this.retired.shift();
      this.refreshToken = core.refresh_token;
      await this.opts.onRefreshToken?.(core.refresh_token);
    }
    const leg = this.coreFrom(core);
    if (leg.userId) this.resolvedUserId = leg.userId;
    return leg;
  }

  /** Adopt the stored refresh token; true if it replaced ours. */
  private async reload(): Promise<boolean> {
    if (!this.opts.loadRefreshToken) return false;
    const latest = await this.opts.loadRefreshToken();
    if (!latest || latest === this.refreshToken || this.retired.includes(latest)) return false;
    this.refreshToken = latest;
    return true;
  }

  /** On a dead grant, tell the store (best effort; never masks the error). */
  private async discard(error: unknown): Promise<unknown> {
    if (error instanceof ReauthRequired && this.onReauth && this.refreshToken) {
      try {
        await this.onReauth(this.refreshToken);
      } catch (cleanup) {
        // eslint-disable-next-line no-console -- auth objects have no logger; this must not mask the original error
        console.warn('[UserContextAuth] failed to delete dead refresh token', cleanup);
      }
    }
    return error;
  }
}

/** Env var supplying the secret-server base URL when `secretServerUrl` is not passed. */
export const SECRET_SERVER_URL_ENV = 'AGENTIC_CONTEXT_SECRET_SERVER_URL';

export interface ApiKeyAuthOptions {
  /** Portal-minted key. Sent only as the `x-api-key` header, never in a URL. */
  apiKey: string;
  /** Registered agent id, forwarded to the inner `ContextAuth`. Required. */
  aid: string;
  /** The end user's external id, forwarded to the inner `ContextAuth`. Required; it is the owner of calls made with this auth. */
  xid: string;
  /**
   * Secret-server base URL (https only). Falls back to
   * `AGENTIC_CONTEXT_SECRET_SERVER_URL`. There is no default host.
   */
  secretServerUrl?: string;
  /** Forwarded to the inner `ContextAuth`. */
  tokenTtl?: number;
  fetch?: typeof fetch;
  /** Audit records (key fingerprint, host, outcome; never the key or bundle). Default `console`. */
  logger?: Pick<Console, 'info' | 'warn'>;
}

/**
 * Demo / onboarding auth: one `apiKey` instead of the four connected-app
 * credentials. Port of the Python `ApiKeyAuth`. On first use it downloads the
 * credential bundle from `GET {secretServerUrl}/api/secret`, builds an inner
 * `ContextAuth` and delegates to it, so it is interchangeable with
 * `ContextAuth`. Production should pass credentials to `ContextAuth` directly.
 *
 * Fails closed: no default secret server, https only, redirects refused (they
 * would carry `x-api-key` to another host), and the bundle's login host must
 * be a *.salesforce.com host before any assertion is sent to it.
 */
export class ApiKeyAuth implements TokenProvider, CoreCredentialsProvider {
  /** The owner type adapters default to with this auth. */
  readonly defaultOwnerType = 'individual' as const;
  private readonly apiKey: string;
  private readonly secretServerUrl: string;
  private readonly tokenTtl?: number;
  private readonly fetchImpl: typeof fetch;
  private readonly log: Pick<Console, 'info' | 'warn'>;
  private inner?: ContextAuth;
  private resolving?: Promise<ContextAuth>;
  private resolvedAgentId = '';
  private readonly ids: { aid: string; xid: string };

  constructor(opts: ApiKeyAuthOptions) {
    if (!opts.apiKey) throw new Error('ApiKeyAuth requires a non-empty apiKey');
    if (!opts.aid) throw new Error('ApiKeyAuth requires aid (the registered agent id)');
    if (!opts.xid) throw new Error("ApiKeyAuth requires xid (the end user's external id)");
    this.apiKey = opts.apiKey;
    this.ids = { aid: opts.aid, xid: opts.xid };
    this.secretServerUrl = requireHttpsSecretUrl(opts.secretServerUrl || process.env[SECRET_SERVER_URL_ENV] || '');
    this.tokenTtl = opts.tokenTtl;
    this.fetchImpl = opts.fetch ?? fetch;
    this.log = opts.logger ?? console;
  }

  /** The registered agent id. */
  get aid(): string {
    return this.ids.aid;
  }

  /** The end user's external id: the owner of every call made with this auth. */
  get xid(): string {
    return this.ids.xid;
  }

  /** @internal */
  get identity(): AuthIdentity {
    return { loginUrl: '', consumerKey: '', subject: '', xid: this.ids.xid };
  }

  /** The bundle's `agentId`, or "" before the first token fetch (or when the bundle has none). */
  get agentId(): string {
    return this.resolvedAgentId;
  }

  async getToken(): Promise<string> {
    return (await this.resolve()).getToken();
  }

  async getBaseUrl(): Promise<string> {
    return (await this.resolve()).getBaseUrl();
  }

  async getCoreCreds(): Promise<CoreCredentials> {
    return (await this.resolve()).getCoreCreds();
  }

  /** Drops the cached token. The bundle is not re-downloaded: the secret server is not the source of 401s. */
  invalidate(): void {
    this.inner?.invalidate();
  }

  /** Download the bundle once; concurrent callers share the download, and a failure is retried on the next call. */
  private resolve(): Promise<ContextAuth> {
    if (this.inner) return Promise.resolve(this.inner);
    this.resolving ??= this.download()
      .then(({ secret, agentId }) => {
        this.inner = new ContextAuth({
          privateKey: secret.privateKey,
          consumerKey: secret.consumerKey,
          subject: secret.subject,
          loginUrl: secret.loginUrl,
          aid: this.ids.aid,
          xid: this.ids.xid,
          tokenTtl: this.tokenTtl,
          fetch: this.fetchImpl,
        });
        this.resolvedAgentId = agentId;
        this.log.info(
          `[ApiKeyAuth] credential bundle loaded from secret server: actor=${keyHint(this.apiKey)} target=${this.secretServerUrl} outcome=success agent_id=${agentId || '<none>'}`,
        );
        return this.inner;
      })
      .finally(() => (this.resolving = undefined));
    return this.resolving;
  }

  private async download(): Promise<{ secret: SecretBundle; agentId: string }> {
    const url = `${this.secretServerUrl}/api/secret`;
    for (let attempt = 0; ; attempt++) {
      try {
        const res = await this.fetchImpl(url, {
          headers: { 'x-api-key': this.apiKey },
          redirect: 'error',
          signal: AbortSignal.timeout(30_000),
        });
        if (!res.ok) {
          // The body is withheld: it comes from outside Salesforce and is not ours to echo.
          const error = statusError(res, '<secret server response withheld>');
          if (attempt >= MAX_RETRIES || !isRetryable(error)) {
            this.log.warn(
              `[ApiKeyAuth] credential bundle download failed: actor=${keyHint(this.apiKey)} target=${url} outcome=failure http_status=${res.status}`,
            );
          }
          throw error;
        }
        try {
          return parseSecretResponse(await res.json());
        } catch (error) {
          // Logged without the bundle or its (possibly crafted) login host.
          this.log.warn(`[ApiKeyAuth] credential bundle rejected: actor=${keyHint(this.apiKey)} target=${url} outcome=rejected reason=invalid_bundle`);
          throw error;
        }
      } catch (error) {
        if (!isRetryable(error) || attempt >= MAX_RETRIES) throw error;
        await new Promise((r) => setTimeout(r, retryDelayMs(attempt, error)));
      }
    }
  }
}

interface SecretBundle {
  privateKey: string;
  consumerKey: string;
  subject: string;
  loginUrl: string;
}

/** Validate a `GET /api/secret` body. Never echoes it: it may be attacker-crafted. */
function parseSecretResponse(payload: unknown): { secret: SecretBundle; agentId: string } {
  const secret = payload && typeof payload === 'object' ? (payload as Record<string, unknown>).secret : undefined;
  if (!secret || typeof secret !== 'object' || Array.isArray(secret)) {
    throw new Error("secret server returned a malformed credential bundle (expected a JSON object with a 'secret' field)");
  }
  const s = secret as Record<string, unknown>;
  const str = (v: unknown) => (typeof v === 'string' ? v : '');
  // The server labels the login host "loginUrl", falling back to "aud".
  const loginUrl = str(s.loginUrl || s.aud).replace(/\/+$/, '');
  if (!str(s.privateKey) || !str(s.consumerKey) || !str(s.subject) || !loginUrl) {
    throw new Error('secret server returned an incomplete credential bundle (missing privateKey/consumerKey/subject/loginUrl)');
  }
  // The signed assertion (consumer key + subject) is POSTed to this host.
  if (!ALLOWED_HOST.test(loginUrl)) {
    throw new Error('secret server returned a login host outside the allowlist (expected a *.salesforce.com host)');
  }
  return {
    secret: { privateKey: str(s.privateKey), consumerKey: str(s.consumerKey), subject: str(s.subject), loginUrl },
    agentId: str(s.agentId),
  };
}

function requireHttpsSecretUrl(value: string): string {
  if (!value) {
    throw new Error(`ApiKeyAuth requires an explicit secretServerUrl (or the ${SECRET_SERVER_URL_ENV} env var); no default secret server is built in`);
  }
  if (!value.startsWith('https://')) {
    throw new Error('secretServerUrl must be https:// (refusing to send the api key over an unencrypted connection)');
  }
  return value.replace(/\/+$/, '');
}

/** Non-reversible fingerprint of an api key for audit logs (never the raw key). */
function keyHint(apiKey: string): string {
  return `sha256:${createHash('sha256').update(apiKey).digest('hex').slice(0, 12)}`;
}

function allowlistedLoginHost(value: string, field: string): string {
  const host = value.replace(/\/+$/, '');
  if (!ALLOWED_HOST.test(host)) {
    throw new Error(`${field} is outside the allowlist (expected a bare *.salesforce.com host with no scheme, path, port, or userinfo)`);
  }
  return host;
}

function b64url(data: string | Buffer): string {
  return Buffer.from(data).toString('base64url');
}

function signJwt(claims: Record<string, unknown>, privateKeyPem: string): string {
  const input = `${b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }))}.${b64url(JSON.stringify(claims))}`;
  const signature = createSign('RSA-SHA256').update(input).sign(privateKeyPem);
  return `${input}.${b64url(signature)}`;
}

/** Rebuild `https://{host}` from an upstream instance_url after allowlisting it. Never echoes the input. */
function validateInstanceUrl(value: unknown, field: string): string {
  if (typeof value !== 'string' || !value) throw new Error(`OAuth response returned empty ${field}`);
  if (value.startsWith('http://')) throw new Error(`OAuth response returned insecure http:// ${field}`);
  let url: URL;
  try {
    url = new URL(value.startsWith('https://') ? value : `https://${value}`);
  } catch {
    throw new Error(`OAuth response returned an unparseable ${field}`);
  }
  if (!ALLOWED_HOST.test(url.hostname)) {
    throw new Error(`OAuth response returned ${field} host outside the allowlist (expected a *.salesforce.com host)`);
  }
  if (url.username || url.password || url.port || url.pathname.replace(/\//g, '') || url.search || url.hash) {
    throw new Error(`OAuth response returned ${field} with unexpected URL components`);
  }
  return `https://${url.hostname}`;
}

function a360Diag(body: unknown): string {
  if (body && typeof body === 'object') {
    const obj = body as Record<string, unknown>;
    const parts = A360_DIAG_FIELDS.filter((k) => obj[k]).map((k) => `${k}=${JSON.stringify(obj[k])}`);
    return parts.length ? parts.join('; ') : `no access_token; response keys: ${Object.keys(obj).sort().join(', ') || '<empty>'}`;
  }
  return `non-object a360 response (${typeof body})`;
}
