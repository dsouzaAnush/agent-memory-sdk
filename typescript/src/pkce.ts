// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

// OAuth web-server flow with PKCE for `UserContextAuth`. Port of the Python
// `_pkce.py` plus the sign-in pieces of `auth.py`:
//
// - `authorizationRequest` / `redeemCode`: the two halves of a backend-hosted
//   login (build the URL in /login, redeem the code in /callback).
// - `loopbackLogin`: the local public-client path. A listener on 127.0.0.1
//   captures the callback; consumer key only, and the ECA must register
//   http://localhost:<port>/callback with "Require secret" off.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';

export const DEFAULT_LOGIN_SCOPE = 'api refresh_token cdp_ingest_api';
/** Rarely occupied (the AWS CLI uses it too). Must match a callback URL on the ECA. */
export const DEFAULT_LOGIN_PORT = 53682;
const DEFAULT_LOGIN_TIMEOUT_MS = 300_000;

/**
 * The user's Salesforce grant is gone: they must sign in again. Raised when
 * Salesforce rejects a refresh token or an authorization code (`invalid_grant`:
 * expired, revoked, reused, verifier mismatch). Retrying cannot help, so it is
 * never retried. A backend maps it to "send the browser back through login".
 */
export class ReauthRequired extends Error {
  constructor(
    readonly error: string,
    readonly description = '',
  ) {
    super(`Salesforce sign-in required (${error}${description ? `: ${description}` : ''})`);
    this.name = 'ReauthRequired';
  }
}

/**
 * Output of `UserContextAuth.authorizationRequest`. Redirect the browser to
 * `url`. Keep `state` and `codeVerifier` server-side for the callback (an
 * encrypted HttpOnly cookie or a session row), never in a URL or JS-readable storage.
 */
export interface AuthorizationRequest {
  url: string;
  state: string;
  codeVerifier: string;
  redirectUri: string;
}

/**
 * Output of `UserContextAuth.redeemCode`: one user's completed sign-in.
 * Persist `refreshToken` (encrypted) keyed by `(orgId, userId)`.
 */
export interface UserLogin {
  refreshToken: string;
  userId: string;
  orgId: string;
  instanceUrl: string;
}

/** Where sign-in audit records go. Never receives a code, verifier, state or token. */
export type AuditLogger = Pick<Console, 'info' | 'warn'>;

const b64url = (bytes: Buffer) => bytes.toString('base64url');

/** A fresh PKCE code verifier (RFC 7636: 43-128 unreserved characters). */
export const newVerifier = () => b64url(randomBytes(64)).slice(0, 128);
/** A fresh, unguessable OAuth `state` (the CSRF guard for the callback). */
export const newState = () => b64url(randomBytes(32));
const codeChallenge = (verifier: string) => b64url(createHash('sha256').update(verifier, 'ascii').digest());

export function authorizeUrl(o: { loginUrl: string; consumerKey: string; redirectUri: string; scope: string; state: string; verifier: string }): string {
  const query = new URLSearchParams({
    response_type: 'code',
    client_id: o.consumerKey,
    redirect_uri: o.redirectUri,
    code_challenge: codeChallenge(o.verifier),
    code_challenge_method: 'S256',
    scope: o.scope,
    state: o.state,
  });
  return `https://${o.loginUrl}/services/oauth2/authorize?${query}`;
}

/** `https://` callback, or `http://` on loopback only; no userinfo or fragment. */
export function validateRedirectUri(redirectUri: string): void {
  let url: URL | undefined;
  try {
    url = new URL(redirectUri);
  } catch {
    url = undefined;
  }
  const loopback = url && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (!url || !url.hostname || url.hash || url.username || url.password || !(url.protocol === 'https:' || (url.protocol === 'http:' && loopback))) {
    throw new Error(
      'redirectUri must be an absolute https:// URL (http:// only for localhost) with no userinfo or fragment, matching a callback URL on the ECA',
    );
  }
}

export function sameSecret(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/**
 * Throw for a failed leg-1 grant. `invalid_grant` (or a bare 401) means the
 * refresh token or code is dead → `ReauthRequired`. Anything else, notably
 * `invalid_client` (an ECA misconfiguration a re-login cannot fix), is left to
 * the caller's normal error path (returns `undefined`).
 */
export function reauthFor(status: number, body: string): ReauthRequired | undefined {
  if (status !== 400 && status !== 401) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    parsed = undefined;
  }
  const record = parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
  const error = typeof record.error === 'string' ? record.error : '';
  if (error === 'invalid_grant' || (status === 401 && !error)) {
    return new ReauthRequired(error || 'unauthorized', String(record.error_description ?? ''));
  }
  return undefined;
}

export const userIdFromIdUrl = (id: unknown) => (typeof id === 'string' && id ? (id.split('/').pop() ?? '') : '');
export function orgIdFromIdUrl(id: unknown): string {
  const parts = typeof id === 'string' && id ? id.replace(/\/+$/, '').split('/') : [];
  return parts.length >= 3 ? parts[parts.length - 2]! : '';
}

/** POST the authorization_code grant and return the token response. */
export async function redeemAuthorizationCode(
  fetchImpl: typeof fetch,
  o: { loginUrl: string; consumerKey: string; consumerSecret?: string; redirectUri: string; code: string; verifier: string },
): Promise<Record<string, any>> {
  const form: Record<string, string> = {
    grant_type: 'authorization_code',
    client_id: o.consumerKey,
    redirect_uri: o.redirectUri,
    code: o.code,
    code_verifier: o.verifier,
  };
  if (o.consumerSecret) form.client_secret = o.consumerSecret;
  const res = await fetchImpl(`https://${o.loginUrl}/services/oauth2/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(form),
    redirect: 'error', // never replay the code and secret to another host
    signal: AbortSignal.timeout(30_000),
  });
  const text = await res.text();
  if (!res.ok) throw reauthFor(res.status, text) ?? new Error(`Salesforce token endpoint returned ${res.status}: ${text.slice(0, 500)}`);
  const token = JSON.parse(text) as Record<string, any>;
  if (!token.refresh_token) {
    throw new Error("Token response has no refresh_token: the ECA must allow the 'refresh_token' scope and the login must request it");
  }
  return token;
}

/** Audit record for a sign-in result. `reason` is the error class (plus the OAuth code), never its message. */
export function auditLogin(
  logger: AuditLogger,
  method: 'backend' | 'loopback',
  outcome: 'success' | 'denied',
  fields: { sourceIp?: string; orgId?: string; userId?: string; error?: unknown },
): void {
  let reason = '';
  if (fields.error !== undefined) {
    reason = fields.error instanceof Error ? fields.error.name : typeof fields.error;
    if (fields.error instanceof ReauthRequired) reason += `:${fields.error.error}`;
  }
  const line =
    `audit: user_login method=${method} outcome=${outcome} source_ip=${fields.sourceIp || 'unknown'} ` +
    `org_id=${fields.orgId ?? ''} user_id=${fields.userId ?? ''} reason=${reason}`;
  (outcome === 'success' ? logger.info : logger.warn).call(logger, line);
}

/** Open `url` in the user's browser (macOS `open`, Windows `start`, else `xdg-open`). */
async function openInBrowser(url: string): Promise<void> {
  const { spawn } = await import('node:child_process');
  const [cmd, args] =
    process.platform === 'darwin' ? ['open', [url]] : process.platform === 'win32' ? ['cmd', ['/c', 'start', '""', url]] : ['xdg-open', [url]];
  spawn(cmd, args, { stdio: 'ignore', detached: true }).unref();
}

/**
 * Run the interactive loopback login and return the token response. Resolves
 * when the browser callback carrying our `state` arrives, or rejects after
 * `timeoutMs`. Stray requests (wrong path or state) are refused and the
 * listener keeps waiting, so they can neither end the wait nor overwrite a
 * valid callback.
 */
export async function loopbackLogin(o: {
  loginUrl: string;
  consumerKey: string;
  scope?: string;
  port?: number;
  timeoutMs?: number;
  openBrowser?: (url: string) => unknown;
  fetch?: typeof fetch;
}): Promise<Record<string, any>> {
  const port = o.port ?? DEFAULT_LOGIN_PORT;
  const redirectUri = `http://localhost:${port}/callback`;
  const verifier = newVerifier();
  const state = newState();

  const params = await new Promise<URLSearchParams>((resolveParams, reject) => {
    let done = false;
    const server = createServer((req, res) => {
      const url = new URL(req.url ?? '/', redirectUri);
      if (url.pathname !== '/callback') {
        res.writeHead(404).end();
        return;
      }
      if (done || !sameSecret(url.searchParams.get('state') ?? '', state)) {
        res.writeHead(400, { 'content-type': 'text/plain' }).end('Unexpected request.');
        return;
      }
      done = true;
      res.writeHead(200, { 'content-type': 'text/plain' }).end('Authentication complete. You can close this window.');
      finish(() => resolveParams(url.searchParams));
    });
    const timer = setTimeout(
      () => finish(() => reject(new Error('Timed out waiting for the Salesforce login callback'))),
      o.timeoutMs ?? DEFAULT_LOGIN_TIMEOUT_MS,
    );
    function finish(then: () => void) {
      clearTimeout(timer);
      server.close();
      server.closeAllConnections();
      then();
    }
    // No fallback port: the redirect_uri must exactly match a callback URL on the ECA.
    server.once('error', (e: NodeJS.ErrnoException) =>
      finish(() =>
        reject(
          new Error(
            `Cannot listen on 127.0.0.1:${port} for the Salesforce login callback (${e.code ?? e.message}). ` +
              'Free the port, or pass a different port and register http://localhost:<port>/callback on the ECA.',
          ),
        ),
      ),
    );
    server.listen(port, '127.0.0.1', () => {
      const url = authorizeUrl({ loginUrl: o.loginUrl, consumerKey: o.consumerKey, redirectUri, scope: o.scope ?? DEFAULT_LOGIN_SCOPE, state, verifier });
      Promise.resolve((o.openBrowser ?? openInBrowser)(url)).catch((e: unknown) => finish(() => reject(e instanceof Error ? e : new Error(String(e)))));
    });
  });

  if (params.get('error')) {
    throw new Error(`Salesforce login failed: ${params.get('error')}: ${params.get('error_description') ?? ''}`);
  }
  const code = params.get('code');
  if (!code) throw new Error('Salesforce login callback carried no authorization code');
  return redeemAuthorizationCode(o.fetch ?? fetch, { loginUrl: o.loginUrl, consumerKey: o.consumerKey, redirectUri, code, verifier });
}
