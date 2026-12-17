// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

import { afterEach, describe, expect, it, vi } from 'vitest';
import { ContextClient, IngestionError, SessionManager, type AceAuth, type AceRecord } from '../src/index.ts';
import { MAX_RETRIES } from '../src/retry.ts';
import { startFakeBeacon } from './fake-beacon.ts';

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
