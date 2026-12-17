// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

import { generateKeyPairSync } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiKeyAuth, ContextAuth, SECRET_SERVER_URL_ENV, UserContextAuth } from '../src/auth.ts';
import { stubFetch, type Sent } from './stub-fetch.ts';

const PEM = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const ORG = 'https://acme.my.salesforce.com';
const CDP = { access_token: 'cdp-tok', instance_url: 'https://acme.c360a.salesforce.com', expires_in: 7200 };
const API_KEY = 'ak_live_secret_value';
const BUNDLE = { privateKey: PEM, consumerKey: '3MVG-key', subject: 'svc@acme.com', loginUrl: 'login.salesforce.com', agentId: 'support_bot' };

/** Login + a360 + secret-server double. */
function salesforce(opts: { core?: Record<string, unknown>; secret?: unknown; secretStatus?: number } = {}) {
  let cores = 0;
  return stubFetch((r) => {
    if (r.url.pathname === '/services/oauth2/token') {
      cores++;
      return { body: { access_token: `core-tok-${cores}`, instance_url: ORG, id: 'https://login.salesforce.com/id/00Dxx/005USER', ...opts.core } };
    }
    if (r.url.pathname === '/services/a360/token') return { body: CDP };
    if (r.url.pathname === '/api/secret') return { status: opts.secretStatus ?? 200, body: opts.secret ?? { secret: BUNDLE } };
    return { status: 404 };
  });
}

const form = (s: Sent) => Object.fromEntries(new URLSearchParams(s.body as string));

afterEach(() => vi.unstubAllEnvs());

describe('ContextAuth core credentials', () => {
  it('keeps the leg-1 token and instance URL, refreshed together with the Beacon token', async () => {
    const sf = salesforce();
    const auth = new ContextAuth({
      aid: 'support-bot',
      xid: 'alice',
      privateKey: PEM,
      consumerKey: 'k',
      subject: 's',
      loginUrl: 'login.salesforce.com',
      fetch: sf.fetchImpl,
    });
    expect(await auth.getCoreCreds()).toEqual({ accessToken: 'core-tok-1', instanceUrl: ORG });
    expect(await auth.getToken()).toBe('cdp-tok');
    auth.invalidate();
    expect((await auth.getCoreCreds()).accessToken).toBe('core-tok-2');
    expect(sf.sent.every((s) => s.redirect === 'error')).toBe(true);
  });
});

describe('UserContextAuth', () => {
  it('trades the refresh token and pins the logged-in user as xid', async () => {
    const sf = salesforce();
    const auth = new UserContextAuth({
      refreshToken: 'rt',
      consumerKey: 'ck',
      consumerSecret: 'cs',
      loginUrl: 'login.salesforce.com',
      aid: 'bot',
      fetch: sf.fetchImpl,
    });
    expect(auth.userId).toBe('');
    expect(await auth.getToken()).toBe('cdp-tok');
    expect(await auth.getBaseUrl()).toBe('https://acme.c360a.salesforce.com');
    expect(auth.userId).toBe('005USER');
    const [leg1, leg2] = sf.sent;
    expect(leg1!.url.href).toBe('https://login.salesforce.com/services/oauth2/token');
    expect(form(leg1!)).toEqual({ grant_type: 'refresh_token', refresh_token: 'rt', client_id: 'ck', client_secret: 'cs' });
    expect(leg2!.url.href).toBe(`${ORG}/services/a360/token`);
    expect(form(leg2!)).toMatchObject({ subject_token: 'core-tok-1', aid: 'bot', xid: '005USER' });
    expect(await auth.getCoreCreds()).toEqual({ accessToken: 'core-tok-1', instanceUrl: ORG });
  });

  it("sends the signed-in user's id as xid", async () => {
    const sf = salesforce();
    await new UserContextAuth({
      aid: 'support-bot',
      refreshToken: 'rt',
      consumerKey: 'ck',
      consumerSecret: 'cs',
      loginUrl: 'login.salesforce.com',
      fetch: sf.fetchImpl,
    }).getToken();
    expect(form(sf.sent[1]!)).toMatchObject({ aid: 'support-bot', xid: '005USER' });
  });

  it('fails closed on bad input and tampered hosts', async () => {
    const base = { aid: 'support-bot', refreshToken: 'rt', consumerKey: 'ck', consumerSecret: 'cs', loginUrl: 'login.salesforce.com' };
    expect(() => new UserContextAuth({ ...base, refreshToken: '' })).toThrow(/refreshToken/);
    expect(() => new UserContextAuth({ ...base, loginUrl: 'login.salesforce.com.evil.com' })).toThrow(/allowlist/);
    const tampered = salesforce({ core: { instance_url: 'https://evil.example.com' } });
    await expect(new UserContextAuth({ ...base, fetch: tampered.fetchImpl }).getToken()).rejects.toThrow(/core instance_url host outside/);
    expect(tampered.sent).toHaveLength(1); // the core token never left for the tampered host
  });
});

describe('ApiKeyAuth', () => {
  const logger = () => ({ info: vi.fn(), warn: vi.fn() });
  const logged = (l: ReturnType<typeof logger>) => JSON.stringify([...l.info.mock.calls, ...l.warn.mock.calls]);

  it('downloads the bundle once, then behaves like ContextAuth', async () => {
    const sf = salesforce();
    const log = logger();
    const auth = new ApiKeyAuth({
      aid: 'support-bot',
      xid: 'alice',
      apiKey: API_KEY,
      secretServerUrl: 'https://secrets.example.com/',
      fetch: sf.fetchImpl,
      logger: log,
    });
    expect(auth.agentId).toBe('');
    const [token] = await Promise.all([auth.getToken(), auth.getToken(), auth.getBaseUrl()]);
    expect(token).toBe('cdp-tok');
    expect(auth.agentId).toBe('support_bot');
    expect((await auth.getCoreCreds()).instanceUrl).toBe(ORG);

    const secretCalls = sf.sent.filter((s) => s.url.pathname === '/api/secret');
    expect(secretCalls).toHaveLength(1);
    expect(secretCalls[0]!.url.href).toBe('https://secrets.example.com/api/secret'); // the key is never in the URL
    expect(secretCalls[0]!.headers.get('x-api-key')).toBe(API_KEY);
    expect(secretCalls[0]!.redirect).toBe('error');
    expect(sf.sent.find((s) => s.url.pathname === '/services/oauth2/token')!.url.host).toBe('login.salesforce.com');

    expect(log.info).toHaveBeenCalledOnce();
    expect(logged(log)).toMatch(/actor=sha256:[0-9a-f]{12} .*outcome=success agent_id=support_bot/);
    expect(logged(log)).not.toContain(API_KEY);
    expect(logged(log)).not.toContain('PRIVATE KEY');
  });

  it('requires an explicit https secret server, from the option or the env var', () => {
    vi.stubEnv(SECRET_SERVER_URL_ENV, '');
    expect(() => new ApiKeyAuth({ aid: 'support-bot', xid: 'alice', apiKey: API_KEY })).toThrow(/explicit secretServerUrl/);
    expect(() => new ApiKeyAuth({ aid: 'support-bot', xid: 'alice', apiKey: API_KEY, secretServerUrl: 'http://secrets.example.com' })).toThrow(/https/);
    expect(() => new ApiKeyAuth({ aid: 'support-bot', xid: 'alice', apiKey: '', secretServerUrl: 'https://secrets.example.com' })).toThrow(/apiKey/);
    vi.stubEnv(SECRET_SERVER_URL_ENV, 'https://env-secrets.example.com');
    expect(() => new ApiKeyAuth({ aid: 'support-bot', xid: 'alice', apiKey: API_KEY })).not.toThrow();
  });

  it('rejects a bundle whose login host is not Salesforce, before sending any assertion', async () => {
    const sf = salesforce({ secret: { secret: { ...BUNDLE, loginUrl: 'login.evil.example.com' } } });
    const log = logger();
    const auth = new ApiKeyAuth({
      aid: 'support-bot',
      xid: 'alice',
      apiKey: API_KEY,
      secretServerUrl: 'https://secrets.example.com',
      fetch: sf.fetchImpl,
      logger: log,
    });
    await expect(auth.getToken()).rejects.toThrow(/login host outside the allowlist/);
    expect(sf.sent.map((s) => s.url.pathname)).toEqual(['/api/secret']);
    expect(log.warn).toHaveBeenCalledOnce();
    expect(logged(log)).toContain('outcome=rejected');
    expect(logged(log)).not.toContain('evil'); // the crafted host is never echoed
  });

  it('rejects malformed and incomplete bundles', async () => {
    for (const secret of [{}, { secret: 'x' }, { secret: { ...BUNDLE, privateKey: '' } }]) {
      const sf = salesforce({ secret });
      const auth = new ApiKeyAuth({
        aid: 'support-bot',
        xid: 'alice',
        apiKey: API_KEY,
        secretServerUrl: 'https://secrets.example.com',
        fetch: sf.fetchImpl,
        logger: logger(),
      });
      await expect(auth.getToken()).rejects.toThrow(/malformed|incomplete/);
    }
  });

  it('logs a failed download by key fingerprint and status, without the key or body, and retries on the next call', async () => {
    const sf = salesforce({ secretStatus: 403 });
    const log = logger();
    const auth = new ApiKeyAuth({
      aid: 'support-bot',
      xid: 'alice',
      apiKey: API_KEY,
      secretServerUrl: 'https://secrets.example.com',
      fetch: sf.fetchImpl,
      logger: log,
    });
    await expect(auth.getToken()).rejects.toMatchObject({ statusCode: 403 });
    expect(logged(log)).toMatch(/outcome=failure http_status=403/);
    expect(logged(log)).not.toContain(API_KEY);
    await expect(auth.getToken()).rejects.toMatchObject({ statusCode: 403 });
    expect(sf.sent).toHaveLength(2); // a failed download is not cached
  });

  it('invalidate re-exchanges without re-downloading the bundle', async () => {
    const sf = salesforce();
    const auth = new ApiKeyAuth({
      aid: 'support-bot',
      xid: 'alice',
      apiKey: API_KEY,
      secretServerUrl: 'https://secrets.example.com',
      fetch: sf.fetchImpl,
      logger: logger(),
    });
    auth.invalidate(); // no-op before resolution
    await auth.getToken();
    auth.invalidate();
    await auth.getToken();
    expect(sf.sent.filter((s) => s.url.pathname === '/api/secret')).toHaveLength(1);
    expect(sf.sent.filter((s) => s.url.pathname === '/services/oauth2/token')).toHaveLength(2);
  });
});
