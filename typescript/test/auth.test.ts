// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

import { createVerify, generateKeyPairSync } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { ContextAuth } from '../src/index.ts';

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const PEM = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

type Call = { url: string; form: URLSearchParams };

/** Fake login + a360 endpoints. `a360` returns the body for each leg-2 call. */
function fakeSalesforce(a360: (n: number) => Record<string, unknown>, core: Record<string, unknown> = {}) {
  const calls: Call[] = [];
  let a360Calls = 0;
  const fetchImpl = (async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, form: new URLSearchParams(String(init?.body)) });
    const body = url.endsWith('/services/oauth2/token')
      ? { access_token: 'core-tok', instance_url: 'https://acme.my.salesforce.com', ...core }
      : a360(a360Calls++);
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  return { calls, fetchImpl };
}

const auth = (fetchImpl: typeof fetch, extra: Partial<ConstructorParameters<typeof ContextAuth>[0]> = {}) =>
  new ContextAuth({
    aid: 'support-bot',
    xid: 'alice',
    privateKey: PEM,
    consumerKey: '3MVG-key',
    subject: 'svc@acme.com',
    loginUrl: 'login.salesforce.com',
    fetch: fetchImpl,
    ...extra,
  });

const CDP = { access_token: 'cdp-tok', instance_url: 'https://acme.c360a.salesforce.com', expires_in: 7200 };

describe('ContextAuth', () => {
  it('signs an RS256 JWT, exchanges it, and discovers the Beacon base URL', async () => {
    const sf = fakeSalesforce(() => CDP);
    const a = auth(sf.fetchImpl, { aid: 'agent-1' });
    expect(await a.getToken()).toBe('cdp-tok');
    expect(await a.getBaseUrl()).toBe('https://acme.c360a.salesforce.com');

    const [leg1, leg2] = sf.calls;
    expect(leg1!.url).toBe('https://login.salesforce.com/services/oauth2/token');
    const [h, p, sig] = leg1!.form.get('assertion')!.split('.');
    expect(createVerify('RSA-SHA256').update(`${h}.${p}`).verify(publicKey, Buffer.from(sig!, 'base64url'))).toBe(true);
    expect(JSON.parse(Buffer.from(p!, 'base64url').toString())).toMatchObject({
      sub: 'svc@acme.com',
      iss: '3MVG-key',
      aud: 'https://login.salesforce.com',
    });
    expect(leg2!.url).toBe('https://acme.my.salesforce.com/services/a360/token');
    expect(Object.fromEntries(leg2!.form)).toMatchObject({ subject_token: 'core-tok', aid: 'agent-1', xid: 'alice' });
  });

  it('caches the token and re-exchanges after invalidate()', async () => {
    const sf = fakeSalesforce(() => CDP);
    const a = auth(sf.fetchImpl);
    await Promise.all([a.getToken(), a.getToken(), a.getToken()]);
    expect(sf.calls).toHaveLength(2); // one exchange shared by concurrent callers
    a.invalidate();
    await a.getToken();
    expect(sf.calls).toHaveLength(4);
  });

  it('keeps serving a token that is still valid when its background refresh fails', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout'] }); // skip the fixed a360 backoff
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    try {
      // 200 s left is inside the refresh buffer, so the next read refreshes in the background.
      const sf = fakeSalesforce((n) => (n === 0 ? { ...CDP, expires_in: 200 } : { error: 'access_denied' }));
      const a = auth(sf.fetchImpl);
      await a.getToken();
      expect(await a.getToken()).toBe('cdp-tok');
      await vi.runAllTimersAsync();
      await new Promise((resolve) => setImmediate(resolve)); // Node reports unhandled rejections by now
      expect(sf.calls.length).toBeGreaterThan(2);
      expect(unhandled).not.toHaveBeenCalled();

      a.invalidate(); // no valid token left: the failure reaches the caller
      const refused = expect(a.getToken()).rejects.toThrow(/access_denied/);
      await vi.runAllTimersAsync();
      await refused;
    } finally {
      process.off('unhandledRejection', unhandled);
      vi.useRealTimers();
    }
  });

  it('retries a 200-without-token from a360, then reports its diagnostic fields', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout'] }); // skip the fixed a360 backoff
    try {
      const recovers = fakeSalesforce((n) => (n === 0 ? { error: 'temporarily_unavailable' } : CDP));
      const token = auth(recovers.fetchImpl).getToken();
      await vi.runAllTimersAsync();
      expect(await token).toBe('cdp-tok');
      expect(recovers.calls.filter((c) => c.url.endsWith('/services/a360/token'))).toHaveLength(2);

      const refuses = fakeSalesforce(() => ({ error: 'access_denied', error_description: 'unknown aid' }));
      const refused = expect(auth(refuses.fetchImpl).getToken()).rejects.toThrow(/error="access_denied"; error_description="unknown aid"/);
      await vi.runAllTimersAsync();
      await refused;
    } finally {
      vi.useRealTimers();
    }
  });

  it('rejects non-Salesforce hosts before sending credentials or tokens', async () => {
    expect(() => auth(fakeSalesforce(() => CDP).fetchImpl, { loginUrl: 'evil.example.com' })).toThrow(/allowlist/);
    const tampered = fakeSalesforce(() => ({ ...CDP, instance_url: 'https://evil.example.com' }));
    await expect(auth(tampered.fetchImpl).getToken()).rejects.toThrow(/CDP instance_url host outside the allowlist/);
    const downgrade = fakeSalesforce(() => CDP, { instance_url: 'http://acme.my.salesforce.com' });
    await expect(auth(downgrade.fetchImpl).getToken()).rejects.toThrow(/insecure http/);
  });
});
