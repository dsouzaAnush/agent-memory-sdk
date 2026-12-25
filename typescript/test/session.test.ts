// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ContextClient, IngestionError, SessionManager, type AceAuth, type AceRecord } from '../src/index.ts';
import { MAX_RETRIES } from '../src/retry.ts';
import { MAX_PAYLOAD_BYTES, chunkEntries, payloadSize } from '../src/session.ts';
import { startFakeBeacon } from './fake-beacon.ts';
import { RETRY_AFTER_CASES } from './retry-after-cases.ts';
import { stubFetch } from './stub-fetch.ts';

// Generated from session._chunk_entries (scripts/build_fixtures.py).
const CHUNKS: {
  max_bytes: number;
  max_payload_bytes: number;
  cases: Array<{ name: string; entries: Array<Record<string, unknown>>; entry_sizes: number[]; chunk_sizes: number[] }>;
} = JSON.parse(readFileSync(new URL('./fixtures/chunk_entries.json', import.meta.url), 'utf8'));

const rec = (i: number): AceRecord => ({
  event_id: `e${i}`,
  session_id: 'ses-1',
  agent_id: 'bot',
  event_type: 'user_message',
  content: `hi ${i}`,
  timestamp: '2026-01-01T00:00:00Z',
});

let stop: (() => Promise<void>) | undefined;

const manager = (baseUrl: string, auth: AceAuth, extra: Partial<ConstructorParameters<typeof SessionManager>[0]> & { dataspace?: string } = {}) =>
  new SessionManager({
    client: new ContextClient({ baseUrl, auth, dataspace: extra.dataspace }),
    agentId: 'bot',
    ownerId: 'u',
    ...extra,
  });
afterEach(async () => {
  await stop?.();
  vi.restoreAllMocks();
});

describe('SessionManager', () => {
  it('creates lifecycle lazily, treats 409 as success, then posts entries with the right headers', async () => {
    const fake = await startFakeBeacon((r) => (r.path === '/api/v1/agentic/conversations' ? 409 : 200));
    stop = fake.close;
    const mgr = manager(fake.baseUrl, 'tok', { ownerId: 'u@x.com', dataspace: 'ds1' });

    mgr.ingest([rec(0)]);
    expect(fake.seen).toHaveLength(0); // non-blocking: nothing sent synchronously
    await mgr.close();

    expect(fake.seen.map((s) => `${s.method} ${s.path}`)).toEqual([
      'POST /api/v1/agentic/conversations',
      'POST /api/v1/agentic/conversations/ses-1/sessions',
      'POST /api/v1/agentic/conversations/ses-1/sessions/ses-1/participants',
      'POST /api/v1/agentic/conversations/ses-1/entries',
    ]);
    const entries = fake.seen[3]!;
    expect(entries.headers).toMatchObject({ authorization: 'Bearer tok', dataspace: 'ds1', owner_id: 'u@x.com', agent_id: 'bot' });
    expect(entries.body).toEqual({
      sessionId: 'ses-1',
      conversationOwnerId: 'u@x.com',
      // No client id (Beacon assigns it); role is "owner" only for the conversation owner's entries.
      entries: [
        { participantId: 'bot', type: 'user_message', role: 'participant', timestamp: '2026-01-01T00:00:00.000Z', category: 'Message', content: 'hi 0' },
      ],
    });
    expect(fake.seen[0]!.body.variable).toMatchObject({ Name: 'Conversation ses-1', ConversationState: 'ACTIVE', ExternalRecordId: 'ext-ses-1' });
    expect(fake.seen[1]!.body.participants).toEqual([
      { id: 'u@x.com', type: 'individual', role: 'owner', startTime: expect.any(String), endTime: null, orgId: 'default', variable: {} },
    ]);
    expect(fake.seen[2]!.body.participants[0]).toMatchObject({
      id: 'bot',
      type: 'agent',
      role: 'participant',
      endTime: null,
      orgId: 'default',
      variable: { AiAgentType: 'Custom', AiAgentApiName: 'bot', AiAgentVersionApiName: 'v1', AiAgentTemplateApiName: 'default' },
    });
  });

  it('creates the lifecycle once across many concurrent ingests', async () => {
    const fake = await startFakeBeacon();
    stop = fake.close;
    const mgr = manager(fake.baseUrl, 'tok');
    for (let i = 0; i < 5; i++) mgr.ingest([rec(i)]);
    await mgr.close();
    expect(fake.seen.filter((s) => s.path.endsWith('/entries'))).toHaveLength(5);
    expect(fake.seen.filter((s) => s.path === '/api/v1/agentic/conversations')).toHaveLength(1);
  });

  it('retries 503 with backoff and reports success', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0); // zero-length backoff
    let entriesCalls = 0;
    const fake = await startFakeBeacon((r) => (r.path.endsWith('/entries') && entriesCalls++ < 2 ? 503 : 200));
    stop = fake.close;
    const onRetry = vi.fn();
    const onSuccess = vi.fn();
    const mgr = manager(fake.baseUrl, 'tok', { callbacks: { onRetry, onSuccess } });
    mgr.ingest([rec(0)]);
    await mgr.close();
    expect(onRetry).toHaveBeenCalledTimes(2);
    expect(onSuccess).toHaveBeenCalledWith([rec(0)], 200);
  });

  it('does not retry a 400 and surfaces it via onError', async () => {
    const fake = await startFakeBeacon((r) => (r.path.endsWith('/entries') ? 400 : 200));
    stop = fake.close;
    const onError = vi.fn();
    const mgr = manager(fake.baseUrl, 'tok', { callbacks: { onError } });
    mgr.ingest([rec(0)]);
    await mgr.close();
    expect(fake.seen.filter((s) => s.path.endsWith('/entries'))).toHaveLength(1);
    const [, error, attempts] = onError.mock.calls[0]!;
    expect(error).toBeInstanceOf(IngestionError);
    expect((error as IngestionError).statusCode).toBe(400);
    expect(attempts).toBe(1);
  });

  it('reports a record it cannot map through onError instead of rejecting', async () => {
    const fake = await startFakeBeacon(() => 200);
    stop = fake.close;
    const onError = vi.fn();
    const mgr = manager(fake.baseUrl, 'tok', { callbacks: { onError } });
    mgr.ingest([{ ...rec(0), timestamp: 'not-a-date' }]);
    await mgr.close();
    expect(fake.seen.filter((s) => s.path.endsWith('/entries'))).toHaveLength(0);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0]![2]).toBe(1);
  });

  it('gives up after MAX_RETRIES retries and reports every attempt', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0); // zero-length backoff
    const fake = await startFakeBeacon((r) => (r.path.endsWith('/entries') ? 503 : 200));
    stop = fake.close;
    const onError = vi.fn();
    const onRetry = vi.fn();
    const mgr = manager(fake.baseUrl, 'tok', { callbacks: { onError, onRetry } });
    mgr.ingest([rec(0)]);
    await mgr.close();
    expect(fake.seen.filter((s) => s.path.endsWith('/entries'))).toHaveLength(MAX_RETRIES + 1);
    expect(onRetry).toHaveBeenCalledTimes(MAX_RETRIES);
    expect(onError.mock.calls[0]![2]).toBe(MAX_RETRIES + 1);
  });

  it('surfaces a non-409 error creating the conversation and posts no entries', async () => {
    const fake = await startFakeBeacon((r) => (r.path === '/api/v1/agentic/conversations' ? 400 : 200));
    stop = fake.close;
    const onError = vi.fn();
    const mgr = manager(fake.baseUrl, 'tok', { callbacks: { onError } });
    mgr.ingest([rec(0)]);
    await mgr.close();
    expect((onError.mock.calls[0]![1] as IngestionError).statusCode).toBe(400);
    expect(fake.seen.filter((s) => s.path.endsWith('/entries'))).toHaveLength(0);
  });

  it('ignores an empty batch', async () => {
    const fake = await startFakeBeacon();
    stop = fake.close;
    const mgr = manager(fake.baseUrl, 'tok');
    mgr.ingest([]);
    await mgr.close();
    expect(fake.seen).toHaveLength(0);
    expect(mgr.sessionId).toBeUndefined();
  });

  it('refreshes the token once on 401', async () => {
    const fake = await startFakeBeacon((r) => (r.headers.authorization === 'Bearer stale' ? 401 : 200));
    stop = fake.close;
    let token = 'stale';
    const auth = { getToken: () => token, invalidate: vi.fn(() => void (token = 'fresh')) };
    const mgr = manager(fake.baseUrl, auth);
    mgr.ingest([rec(0)]);
    await mgr.close();
    expect(auth.invalidate).toHaveBeenCalledTimes(1);
    expect(fake.seen.at(-1)!.headers.authorization).toBe('Bearer fresh');
  });

  it('rejects ingest after close', async () => {
    const mgr = manager('http://127.0.0.1:1', 't');
    await mgr.close();
    expect(() => mgr.ingest([rec(0)])).toThrow('Session already closed');
  });
});

describe('conformance: chunk_entries.json', () => {
  it('payload limit', () => expect(MAX_PAYLOAD_BYTES).toBe(CHUNKS.max_payload_bytes));
  it.each(CHUNKS.cases)('$name', ({ entries, entry_sizes, chunk_sizes }) => {
    expect(entries.map(payloadSize)).toEqual(entry_sizes);
    const chunks = chunkEntries(entries, CHUNKS.max_bytes);
    expect(chunks.map((c) => c.length)).toEqual(chunk_sizes);
    expect(chunks.flat()).toEqual(entries);
  });
});

describe('SessionManager delivery', () => {
  const big = (i: number): AceRecord => ({ ...rec(i), content: `${i}`.repeat(80_000) });

  it('splits a batch over the payload limit into in-order requests and reports one success', async () => {
    const fake = await startFakeBeacon();
    stop = fake.close;
    const onSuccess = vi.fn();
    const onError = vi.fn();
    const mgr = manager(fake.baseUrl, 'tok', { callbacks: { onSuccess, onError } });
    const records = [big(1), big(2), big(3), rec(4)];
    mgr.ingest(records);
    await mgr.close();
    const posts = fake.entryPosts();
    // 80 KB each: two fit under 180 KB, the third starts a new request with the small one.
    expect(posts.map((p) => p.body.entries.length)).toEqual([2, 2]);
    expect(posts.flatMap((p) => p.body.entries.map((e: { content: string }) => e.content.slice(0, 1)))).toEqual(['1', '2', '3', 'h']);
    for (const p of posts) expect(JSON.stringify(p.body.entries).length).toBeLessThan(MAX_PAYLOAD_BYTES);
    expect(onError).not.toHaveBeenCalled();
    expect(onSuccess).toHaveBeenCalledTimes(1);
    expect(onSuccess).toHaveBeenCalledWith(records, 200);
  });

  it('stops at a failed chunk and reports it once through onError', async () => {
    let n = 0;
    const fake = await startFakeBeacon((r) => (r.path.endsWith('/entries') && n++ === 1 ? 400 : 200));
    stop = fake.close;
    const onSuccess = vi.fn();
    const onError = vi.fn();
    const mgr = manager(fake.baseUrl, 'tok', { callbacks: { onSuccess, onError } });
    mgr.ingest([big(1), big(2), big(3), big(4), big(5)]);
    await mgr.close();
    expect(fake.entryPosts()).toHaveLength(2);
    expect(onSuccess).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledTimes(1);
    expect((onError.mock.calls[0]![1] as IngestionError).statusCode).toBe(400);
  });

  it.each(RETRY_AFTER_CASES)('waits a %i delivery failure out for its Retry-After (%s)', async (status, header, waitMs) => {
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    try {
      vi.spyOn(Math, 'random').mockReturnValue(0); // the plain backoff would retry at once
      let entryPosts = 0;
      const stub = stubFetch((r) =>
        r.url.pathname.endsWith('/entries') && entryPosts++ === 0 ? { status, body: { error: 'busy' }, headers: { 'retry-after': header } } : undefined,
      );
      const onRetry = vi.fn();
      const onSuccess = vi.fn();
      const mgr = new SessionManager({
        client: new ContextClient({ baseUrl: 'https://beacon.example.com', auth: 'tok', fetch: stub.fetchImpl }),
        agentId: 'bot',
        ownerId: 'u',
        callbacks: { onRetry, onSuccess },
      });
      mgr.ingest([rec(0)]);
      await vi.advanceTimersByTimeAsync(waitMs - 1);
      expect(onRetry).toHaveBeenCalledTimes(1);
      expect(onRetry.mock.calls[0]![3]).toBe(waitMs);
      expect((onRetry.mock.calls[0]![1] as IngestionError).retryAfter).toBe(Number(header));
      expect(entryPosts).toBe(1);
      await vi.advanceTimersByTimeAsync(1);
      await mgr.flush();
      expect(entryPosts).toBe(2);
      expect(onSuccess).toHaveBeenCalledWith([rec(0)], 200);
    } finally {
      vi.useRealTimers();
    }
  });

  it('rejects a record from another session (Python AsyncSessionManager.ingest)', async () => {
    const fake = await startFakeBeacon();
    stop = fake.close;
    const mgr = manager(fake.baseUrl, 'tok');
    mgr.ingest([rec(0)]);
    expect(() => mgr.ingest([{ ...rec(1), session_id: 'ses-2' }])).toThrow(
      "Record session_id='ses-2' does not match this manager's session_id='ses-1'; managers are bound to a single session.",
    );
    // A manager bound up front checks the first record too.
    const bound = manager(fake.baseUrl, 'tok', { sessionId: 'ses-9' });
    expect(() => bound.ingest([rec(0)])).toThrow(/session_id='ses-1' does not match .* session_id='ses-9'/);
    await Promise.all([mgr.close(), bound.close()]);
    expect(fake.entries()).toHaveLength(1);
  });

  it('close leaves no timer behind, so the process can exit', async () => {
    vi.useFakeTimers();
    try {
      await manager('http://beacon.test', 'tok').close();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
