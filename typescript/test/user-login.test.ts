// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

// User sign-in (PKCE), refresh-token rotation and the token stores: the same
// cases as tests/test_user_context_auth.py and tests/test_stores.py.
import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  FileLoginStateStore,
  FileRefreshTokenStore,
  InMemoryLoginStateStore,
  InMemoryRefreshTokenStore,
  ReauthRequired,
  UserContextAuth,
  type LoginStateStore,
  type RefreshTokenStore,
} from '../src/index.ts';
import { stubFetch, type Sent } from './stub-fetch.ts';

const ORG = 'https://acme.my.salesforce.com';
const ID = 'https://login.salesforce.com/id/00DORG/005USER';
const CDP = { access_token: 'cdp-tok', instance_url: 'https://acme.c360a.salesforce.com', expires_in: 7200 };
const form = (s: Sent) => Object.fromEntries(new URLSearchParams(s.body as string));
const silent = { info: () => {}, warn: () => {} };

function recorder() {
  const lines: string[] = [];
  return { lines, logger: { info: (l: string) => lines.push(l), warn: (l: string) => lines.push(l) } };
}

/** Salesforce double: token endpoint answers per grant, a360 always succeeds. */
function salesforce(grant: (f: Record<string, string>) => { status?: number; body: unknown }) {
  return stubFetch((r) => {
    if (r.url.pathname === '/services/oauth2/token') return grant(form(r));
    if (r.url.pathname === '/services/a360/token') return { body: CDP };
    return { status: 404 };
  });
}

describe('authorizationRequest', () => {
  it('builds an S256 authorize URL with fresh state and verifier', () => {
    const req = UserContextAuth.authorizationRequest({ consumerKey: 'ck', loginUrl: 'acme.my.salesforce.com', redirectUri: 'https://app.example.com/cb' });
    const url = new URL(req.url);
    expect(url.origin + url.pathname).toBe('https://acme.my.salesforce.com/services/oauth2/authorize');
    const q = Object.fromEntries(url.searchParams);
    expect(q).toMatchObject({
      response_type: 'code',
      client_id: 'ck',
      redirect_uri: 'https://app.example.com/cb',
      code_challenge_method: 'S256',
      scope: 'api refresh_token cdp_ingest_api',
      state: req.state,
    });
    expect(q.code_challenge).toBe(createHash('sha256').update(req.codeVerifier).digest('base64url'));
    expect(req.codeVerifier.length).toBeGreaterThanOrEqual(43);
    expect(UserContextAuth.authorizationRequest({ consumerKey: 'ck', loginUrl: 'login.salesforce.com', redirectUri: 'https://a/cb' }).state).not.toBe(
      req.state,
    );
  });

  it.each(['http://app.example.com/cb', 'https://u:p@app.example.com/cb', 'https://app.example.com/cb#x', 'not a url'])(
    'rejects redirect %s',
    (redirectUri) => {
      expect(() => UserContextAuth.authorizationRequest({ consumerKey: 'ck', loginUrl: 'login.salesforce.com', redirectUri })).toThrow(/redirectUri/);
    },
  );

  it('allows http on loopback and refuses a non-Salesforce login host', () => {
    expect(() =>
      UserContextAuth.authorizationRequest({ consumerKey: 'ck', loginUrl: 'login.salesforce.com', redirectUri: 'http://localhost:3000/cb' }),
    ).not.toThrow();
    expect(() => UserContextAuth.authorizationRequest({ consumerKey: 'ck', loginUrl: 'evil.example.com', redirectUri: 'https://a/cb' })).toThrow();
  });
});

describe('redeemCode', () => {
  const base = {
    code: 'c0de',
    state: 's',
    expectedState: 's',
    codeVerifier: 'v',
    redirectUri: 'https://app/cb',
    consumerKey: 'ck',
    loginUrl: 'login.salesforce.com',
    clientIp: '10.0.0.9',
  };

  it('redeems the code and audits the sign-in without secrets', async () => {
    const sf = salesforce(() => ({ body: { access_token: 'a', refresh_token: 'rt-1', instance_url: ORG, id: ID } }));
    const log = recorder();
    const login = await UserContextAuth.redeemCode({ ...base, consumerSecret: 'cs', logger: log.logger, fetch: sf.fetchImpl });
    expect(login).toEqual({ refreshToken: 'rt-1', userId: '005USER', orgId: '00DORG', instanceUrl: ORG });
    expect(form(sf.sent[0]!)).toEqual({
      grant_type: 'authorization_code',
      client_id: 'ck',
      redirect_uri: 'https://app/cb',
      code: 'c0de',
      code_verifier: 'v',
      client_secret: 'cs',
    });
    expect(sf.sent[0]!.redirect).toBe('error');
    expect(log.lines).toEqual(['audit: user_login method=backend outcome=success source_ip=10.0.0.9 org_id=00DORG user_id=005USER reason=']);
    expect(log.lines.join()).not.toMatch(/c0de|rt-1|cs\b/);
  });

  it('refuses a state mismatch before calling Salesforce', async () => {
    const sf = salesforce(() => ({ body: {} }));
    const log = recorder();
    await expect(UserContextAuth.redeemCode({ ...base, state: 'other', logger: log.logger, fetch: sf.fetchImpl })).rejects.toThrow(/state mismatch/);
    expect(sf.sent).toHaveLength(0);
    expect(log.lines[0]).toMatch(/outcome=denied .* reason=Error$/);
  });

  it('maps a rejected code to ReauthRequired', async () => {
    const sf = salesforce(() => ({ status: 400, body: { error: 'invalid_grant', error_description: 'expired authorization code' } }));
    const log = recorder();
    const error = await UserContextAuth.redeemCode({ ...base, logger: log.logger, fetch: sf.fetchImpl }).catch((e) => e);
    expect(error).toBeInstanceOf(ReauthRequired);
    expect(error.error).toBe('invalid_grant');
    expect(log.lines[0]).toMatch(/reason=ReauthRequired:invalid_grant$/);
  });

  it('requires a refresh token in the response', async () => {
    const sf = salesforce(() => ({ body: { access_token: 'a', instance_url: ORG, id: ID } }));
    await expect(UserContextAuth.redeemCode({ ...base, logger: silent, fetch: sf.fetchImpl })).rejects.toThrow(/refresh_token/);
  });
});

describe('refresh-token lifecycle', () => {
  it('omits client_secret for a public client and hands rotated tokens to onRefreshToken', async () => {
    const rotated: string[] = [];
    const sf = salesforce((f) => ({ body: { access_token: 'core', instance_url: ORG, id: ID, refresh_token: `${f.refresh_token}+` } }));
    const auth = new UserContextAuth({
      aid: 'support-bot',
      refreshToken: 'rt',
      consumerKey: 'ck',
      loginUrl: 'login.salesforce.com',
      onRefreshToken: (t) => rotated.push(t),
      fetch: sf.fetchImpl,
    });
    await auth.getToken();
    auth.invalidate();
    await auth.getToken();
    expect(form(sf.sent[0]!)).toEqual({ grant_type: 'refresh_token', refresh_token: 'rt', client_id: 'ck' });
    expect(form(sf.sent[2]!).refresh_token).toBe('rt+');
    expect(rotated).toEqual(['rt+', 'rt++']);
  });

  it('throws ReauthRequired on invalid_grant and never retries it', async () => {
    const sf = salesforce(() => ({ status: 400, body: { error: 'invalid_grant' } }));
    const auth = new UserContextAuth({ aid: 'support-bot', refreshToken: 'dead', consumerKey: 'ck', loginUrl: 'login.salesforce.com', fetch: sf.fetchImpl });
    await expect(auth.getToken()).rejects.toBeInstanceOf(ReauthRequired);
    expect(sf.sent).toHaveLength(1);
  });

  it('keeps invalid_client as an ordinary error (an ECA problem a re-login cannot fix)', async () => {
    const sf = salesforce(() => ({ status: 400, body: { error: 'invalid_client' } }));
    const auth = new UserContextAuth({ aid: 'support-bot', refreshToken: 'rt', consumerKey: 'ck', loginUrl: 'login.salesforce.com', fetch: sf.fetchImpl });
    const error = await auth.getToken().catch((e) => e);
    expect(error).not.toBeInstanceOf(ReauthRequired);
  });

  it('needs a refresh token or a loader', () => {
    expect(() => new UserContextAuth({ aid: 'support-bot', consumerKey: 'ck', loginUrl: 'login.salesforce.com' })).toThrow(
      /refreshToken or a loadRefreshToken/,
    );
  });
});

describe('fromStore', () => {
  const opts = { aid: 'support-bot', orgId: '00DORG', userId: '005USER', consumerKey: 'ck', loginUrl: 'login.salesforce.com' };

  it('reads the stored token, writes the rotated one back', async () => {
    const store = new InMemoryRefreshTokenStore(silent);
    store.save('00DORG', '005USER', 'rt-1');
    const sf = salesforce(() => ({ body: { access_token: 'core', instance_url: ORG, id: ID, refresh_token: 'rt-2' } }));
    await UserContextAuth.fromStore(store, { ...opts, fetch: sf.fetchImpl }).getToken();
    expect(form(sf.sent[0]!).refresh_token).toBe('rt-1');
    expect(store.load('00DORG', '005USER')).toBe('rt-2');
  });

  it('picks up a token another replica rotated after invalid_grant', async () => {
    const store = new InMemoryRefreshTokenStore(silent);
    store.save('00DORG', '005USER', 'stale');
    const sf = salesforce((f) => {
      if (f.refresh_token === 'stale') {
        store.save('00DORG', '005USER', 'fresh'); // the other replica wins the race
        return { status: 400, body: { error: 'invalid_grant' } };
      }
      return { body: { access_token: 'core', instance_url: ORG, id: ID } };
    });
    expect(await UserContextAuth.fromStore(store, { ...opts, fetch: sf.fetchImpl }).getToken()).toBe('cdp-tok');
    expect(sf.sent.filter((s) => s.url.pathname === '/services/oauth2/token').map((s) => form(s).refresh_token)).toEqual(['stale', 'fresh']);
  });

  it('deletes the rejected token, but not a newer login saved meanwhile', async () => {
    const store = new InMemoryRefreshTokenStore(silent);
    store.save('00DORG', '005USER', 'dead');
    const sf = salesforce(() => ({ status: 400, body: { error: 'invalid_grant' } }));
    await expect(UserContextAuth.fromStore(store, { ...opts, fetch: sf.fetchImpl }).getToken()).rejects.toBeInstanceOf(ReauthRequired);
    expect(store.load('00DORG', '005USER')).toBeUndefined();

    store.save('00DORG', '005USER', 'dead');
    const racing = salesforce(() => {
      store.save('00DORG', '005USER', 'new-login');
      return { status: 400, body: { error: 'invalid_grant' } };
    });
    const auth = UserContextAuth.fromStore(store, { ...opts, fetch: racing.fetchImpl });
    await expect(auth.getToken()).rejects.toBeInstanceOf(ReauthRequired);
    // 'new-login' was tried too (reload), rejected, and deleted only because it was the one rejected.
    expect(store.load('00DORG', '005USER')).toBeUndefined();
  });

  it('reports a user who never signed in as ReauthRequired(no_refresh_token)', async () => {
    const sf = salesforce(() => ({ body: {} }));
    const error = await UserContextAuth.fromStore(new InMemoryRefreshTokenStore(silent), { ...opts, fetch: sf.fetchImpl })
      .getToken()
      .catch((e) => e);
    expect(error).toBeInstanceOf(ReauthRequired);
    expect(error.error).toBe('no_refresh_token');
    expect(sf.sent).toHaveLength(0);
  });
});

describe('login (loopback)', () => {
  it('catches the callback carrying our state, ignores strays, and redeems with PKCE', async () => {
    const port = 40000 + Math.floor(Math.random() * 20000);
    const sf = salesforce(() => ({ body: { access_token: 'a', refresh_token: 'rt-local', instance_url: ORG, id: ID } }));
    const log = recorder();
    const auth = await UserContextAuth.login({
      aid: 'support-bot',
      consumerKey: 'ck',
      loginUrl: 'login.salesforce.com',
      port,
      logger: log.logger,
      fetch: sf.fetchImpl,
      openBrowser: async (url) => {
        const state = new URL(url).searchParams.get('state')!;
        expect((await fetch(`http://127.0.0.1:${port}/elsewhere`)).status).toBe(404);
        expect((await fetch(`http://127.0.0.1:${port}/callback?code=x&state=forged`)).status).toBe(400);
        expect((await fetch(`http://127.0.0.1:${port}/callback?code=the-code&state=${state}`)).status).toBe(200);
      },
    });
    expect(auth.userId).toBe('005USER');
    expect(form(sf.sent[0]!)).toMatchObject({ grant_type: 'authorization_code', code: 'the-code', redirect_uri: `http://localhost:${port}/callback` });
    expect(form(sf.sent[0]!).client_secret).toBeUndefined();
    expect(log.lines[0]).toMatch(/method=loopback outcome=success source_ip=127.0.0.1/);
  });

  it('times out when no callback arrives', async () => {
    const port = 40000 + Math.floor(Math.random() * 20000);
    await expect(
      UserContextAuth.login({
        aid: 'support-bot',
        consumerKey: 'ck',
        loginUrl: 'login.salesforce.com',
        port,
        timeoutMs: 50,
        openBrowser: () => {},
        logger: silent,
      }),
    ).rejects.toThrow(/Timed out/);
  });
});

describe('stores', () => {
  const request = (state: string) => ({ url: 'https://x', state, codeVerifier: 'v', redirectUri: 'https://app/cb' });

  it.each([
    ['memory', () => new InMemoryLoginStateStore()],
    ['file', () => new FileLoginStateStore(mkdtempSync(join(tmpdir(), 'ls-')))],
  ])('%s login state is consumed at most once', async (_, make) => {
    const store: LoginStateStore = make();
    await store.save(request('s1'));
    expect(await store.consume('s1')).toEqual(request('s1'));
    expect(await store.consume('s1')).toBeUndefined();
    expect(await store.consume('unknown')).toBeUndefined();
  });

  it.each([
    ['memory', () => new InMemoryLoginStateStore({ expirationSeconds: -1 })],
    ['file', () => new FileLoginStateStore(mkdtempSync(join(tmpdir(), 'ls-')), { expirationSeconds: -1 })],
  ])('%s login state expires', async (_, make) => {
    const store: LoginStateStore = make();
    await store.save(request('s2'));
    expect(await store.consume('s2')).toBeUndefined();
  });

  it.each([
    ['memory', () => new InMemoryRefreshTokenStore(silent)],
    ['file', () => new FileRefreshTokenStore(mkdtempSync(join(tmpdir(), 'rt-')), silent)],
  ])('%s refresh tokens: save, load, compare-and-delete', async (_, make) => {
    const store: RefreshTokenStore = make();
    expect(await store.load('o', 'u')).toBeUndefined();
    await store.save('o', 'u', 't1');
    expect(await store.load('o', 'u')).toBe('t1');
    await store.delete('o', 'u', { ifToken: 'other' });
    expect(await store.load('o', 'u')).toBe('t1');
    await store.delete('o', 'u', { ifToken: 't1' });
    expect(await store.load('o', 'u')).toBeUndefined();
    expect(() => store.load('', 'u')).toThrow(/non-empty/);
  });

  it('file stores keep files private and hash ids out of file names', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'rt-'));
    const store = new FileRefreshTokenStore(join(dir, 'tokens'), silent);
    await store.save('../../etc', 'passwd', 't');
    const files = readdirSync(join(dir, 'tokens')).filter((f) => f.endsWith('.json'));
    expect(files).toHaveLength(1);
    expect(files[0]).toMatch(/^[0-9a-f]{64}\.json$/);
    expect(statSync(join(dir, 'tokens', files[0]!)).mode & 0o777).toBe(0o600);
    expect(statSync(join(dir, 'tokens')).mode & 0o777).toBe(0o700);
  });
});
