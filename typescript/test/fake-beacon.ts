// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

import { generateKeyPairSync } from 'node:crypto';
import { createServer, type IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import { checkContract } from './contract.ts';
import { ContextAuth, UserContextAuth, toAceTimestamp, type AceRecord, type IngestionCallbacks } from '../src/index.ts';

interface Seen {
  method: string;
  /** Path without the query string. */
  path: string;
  query: Record<string, string>;
  headers: IncomingHttpHeaders;
  body: any;
}

export interface FakeBeaconOptions {
  /** Status per request; default 200. */
  script?: (req: Seen, n: number) => number;
  /** Context read payload: POST /context without a `context_pack`, or GET /context. */
  context?: Record<string, unknown>;
  /** POST /context with a `context_pack` (pack read) payload. */
  pack?: Record<string, unknown>;
  /** GET /runtime-context-packs payload. */
  packs?: Array<Record<string, unknown>>;
  /** GET /prompts/system/{type} text; 404 when unset. */
  systemPrompt?: string;
}

/** A pack read: `POST /context` naming a `context_pack`. */
export function isPackRead(s: Seen): boolean {
  return s.method === 'POST' && s.path === '/api/v1/agentic/context' && s.body?.context_pack !== undefined;
}

/**
 * A context read: `POST /context` without a `context_pack`, as the SDK sends
 * it, or the published `GET /context` (sent when mode or query is set).
 */
export function isContextRead(s: Seen): boolean {
  return s.path === '/api/v1/agentic/context' && (s.method === 'GET' || (s.method === 'POST' && !isPackRead(s)));
}

/** Minimal Context Service stand-in on a real local port. Mirrors agentic_context/_testing.py. */
export async function startFakeBeacon(opts: FakeBeaconOptions | FakeBeaconOptions['script'] = {}) {
  const { script = () => 200, context = {}, pack = {}, packs = [], systemPrompt } = typeof opts === 'function' ? { script: opts } : opts;
  const seen: Seen[] = [];
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const url = new URL(req.url!, 'http://local');
      const entry: Seen = {
        method: req.method!,
        path: url.pathname,
        query: Object.fromEntries(url.searchParams),
        headers: req.headers,
        body: raw ? JSON.parse(raw) : undefined,
      };
      seen.push(entry);
      checkContract(entry.method, entry.path);
      let status = script(entry, seen.length - 1);
      if (url.pathname.startsWith('/api/v1/agentic/prompts/system/')) {
        if (systemPrompt === undefined && status < 300) status = 404;
        res.writeHead(status, { 'content-type': 'text/plain' });
        res.end(status < 300 ? systemPrompt : 'not found');
        return;
      }
      const body =
        status >= 300
          ? { error: `status ${status}` }
          : url.pathname === '/api/v1/agentic/context'
            ? isPackRead(entry)
              ? pack
              : context
            : url.pathname === '/api/v1/agentic/runtime-context-packs'
              ? { contextPacks: packs, hasMore: false }
              : { ok: true };
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    seen,
    entries: () => seen.filter((s) => s.method === 'POST' && s.path.endsWith('/entries')).flatMap((s) => s.body.entries),
    entryPosts: () => seen.filter((s) => s.method === 'POST' && s.path.endsWith('/entries')),
    /** Context reads (`isContextRead`), not pack reads. */
    contextReads: () => seen.filter(isContextRead),
    /** Pack reads (`isPackRead`). */
    packReads: () => seen.filter(isPackRead),
    close: () => new Promise<void>((r) => server.close(() => r())),
    /** For an adapter's `fetch`: sends the test auths' Beacon host to this server. */
    fetch: beaconFetch(`http://127.0.0.1:${port}`),
  };
}

/** The Beacon host the test auths' token exchange discovers. */
const BEACON_URL = 'https://beacon.test.salesforce.com';

/** A `fetch` that sends `BEACON_URL` requests to `baseUrl` (the local fake). */
function beaconFetch(baseUrl: string): typeof fetch {
  return (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    const target = url.startsWith(BEACON_URL) ? baseUrl + url.slice(BEACON_URL.length) : url;
    return input instanceof Request ? fetch(new Request(target, input), init) : fetch(target, init);
  };
}

const { privateKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
});

/** Answers both token legs: a core token for `userId`, then a CDP token for `BEACON_URL`. */
function tokenFetch(userId: string): typeof fetch {
  return async (input: RequestInfo | URL) => {
    const url = String(input instanceof Request ? input.url : input);
    const body = url.endsWith('/services/a360/token')
      ? { access_token: `cdp-${userId}`, instance_url: BEACON_URL, expires_in: 3600 }
      : {
          access_token: `core-${userId}`,
          instance_url: 'https://org.my.salesforce.com',
          id: `https://login.salesforce.com/id/00Dxx0000001gPFEAY/${userId}`,
        };
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
  };
}

/** A `ContextAuth` for end user `xid` whose token exchange never leaves the process. */
export function testAuth(xid = 'alice', aid = 'support-bot'): ContextAuth {
  return new ContextAuth({
    privateKey,
    consumerKey: 'ck',
    subject: 'svc@example.com',
    loginUrl: 'login.salesforce.com',
    aid,
    xid,
    fetch: tokenFetch('005SVC'),
  });
}

/** A signed-in user's `UserContextAuth` (owner `userId`) whose token exchange never leaves the process. */
export function testUserAuth(userId = '005ALICE', aid = 'support-bot'): UserContextAuth {
  return new UserContextAuth({ refreshToken: 'rt', consumerKey: 'ck', loginUrl: 'login.salesforce.com', aid, fetch: tokenFetch(userId) });
}

export const quietLogger = { info: () => {}, warn: () => {} };

/**
 * Records each successful delivery (one per entries POST) through the SDK's
 * `onSuccess` callback. Beacon assigns entry ids, so tests read event ids
 * here: `posts()` / `entries()` mirror the wire entries plus the record's `id`.
 */
export function deliveryRecorder() {
  const delivered: AceRecord[][] = [];
  const view = (r: AceRecord) => ({
    type: r.event_type,
    id: r.event_id,
    participantId: r.participant_id || r.agent_id,
    interactionId: r.interaction_id ?? undefined,
    timestamp: toAceTimestamp(r.timestamp),
  });
  return {
    delivered,
    callbacks: { onSuccess: (records: AceRecord[]) => void delivered.push(records) } satisfies IngestionCallbacks,
    posts: () => delivered.map((records) => records.map(view)),
    entries: () => delivered.flat().map(view),
  };
}
