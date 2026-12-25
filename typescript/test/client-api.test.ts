// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

import { afterEach, describe, expect, it, vi } from 'vitest';
import { ContextClient, ContextRuntime, IngestionError } from '../src/index.ts';
import { quietLogger, testAuth } from './fake-beacon.ts';
import { RETRY_AFTER_CASES } from './retry-after-cases.ts';
import { stubFetch, type Reply, type Sent } from './stub-fetch.ts';

const BASE = 'https://beacon.example.com';
const caller = { ownerId: 'alice', agentId: 'bot' };

function client(route?: (req: Sent, n: number) => Reply, auth: ConstructorParameters<typeof ContextClient>[0]['auth'] = 'tok') {
  const stub = stubFetch(route);
  return { ...stub, client: new ContextClient({ auth, baseUrl: BASE, dataspace: 'ds1', fetch: stub.fetchImpl }) };
}

afterEach(() => vi.restoreAllMocks());

describe('listSessions', () => {
  it('sends the conversation-read headers and filters, encodes the id, and follows nextPageToken', async () => {
    const { client: c, sent } = client((_r, n) => ({
      body:
        n === 0
          ? { conversationId: 'conv/1 a', sessions: [{ id: 's1', status: 'ACTIVE' }], nextPageToken: 'p2' }
          : { conversationId: 'conv/1 a', sessions: [{ id: 's2', status: 'CLOSED' }] },
    }));
    const sessions = await c.listSessions('conv/1 a', caller, {
      status: 'ACTIVE',
      timeRange: 'LAST_7_DAYS',
      fields: ['id', 'status'],
      participantId: 'alice',
    });

    expect(sessions.map((s) => s.id)).toEqual(['s1', 's2']);
    expect(sent).toHaveLength(2);
    const [first, second] = sent;
    expect(first!.method).toBe('GET');
    expect(first!.url.pathname).toBe('/api/v1/agentic/conversations/conv%2F1%20a/sessions');
    expect(first!.headers.get('x-sfdc-dataspace')).toBe('ds1');
    expect(first!.headers.get('agent_id')).toBe('bot');
    expect(first!.headers.get('authorization')).toBe('Bearer tok');
    const q = first!.url.searchParams;
    expect(Object.fromEntries(q)).toMatchObject({
      owner_id: 'alice',
      owner_type: 'individual',
      status: 'ACTIVE',
      time_range: 'LAST_7_DAYS',
      participant_id: 'alice',
    });
    expect(q.getAll('fields')).toEqual(['id', 'status']);
    expect(q.has('page_token')).toBe(false);
    // Page 2 keeps every filter and adds the token.
    expect(second!.url.searchParams.get('page_token')).toBe('p2');
    expect(second!.url.searchParams.getAll('fields')).toEqual(['id', 'status']);
    expect(second!.url.searchParams.get('status')).toBe('ACTIVE');
  });

  it('stops at maxPages against a server that never stops paging', async () => {
    const { client: c, sent } = client(() => ({ body: { sessions: [{ id: 's' }], nextPageToken: 'again' } }));
    expect(await c.listSessions('c1', caller, { maxPages: 3 })).toHaveLength(3);
    expect(sent).toHaveLength(3);
  });

  it('retries a transient read failure', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0); // zero backoff
    const { client: c, sent } = client((_r, n) => (n === 0 ? { status: 503 } : { body: { sessions: [{ id: 's1' }] } }));
    expect(await c.listSessions('c1', caller)).toEqual([{ id: 's1' }]);
    expect(sent).toHaveLength(2);
  });
});

describe('listConversations and getConversation', () => {
  it('flattens every documented response shape across pages', async () => {
    const { client: c, sent } = client((_r, n) => ({
      body: n === 0 ? { conversations: [{ id: 'c1' }], nextPageToken: 't' } : [{ id: 'c2' }],
    }));
    expect(await c.listConversations(caller, { ownerType: 'employee' })).toEqual([{ id: 'c1' }, { id: 'c2' }]);
    expect(sent[0]!.url.pathname).toBe('/api/v1/agentic/conversations');
    expect(Object.fromEntries(sent[0]!.url.searchParams)).toEqual({ owner_id: 'alice', owner_type: 'employee' });
    expect(sent[1]!.url.searchParams.get('page_token')).toBe('t');
  });

  it('sends optional getConversation filters only when given', async () => {
    const { client: c, sent } = client();
    await c.getConversation('c1', caller);
    expect(Object.fromEntries(sent[0]!.url.searchParams)).toEqual({ owner_id: 'alice', scope: 'all' });
    await c.getConversation('c1', caller, 'traces', { ownerType: 'individual', sessionId: 's1', participantId: 'p', pageToken: 'n' });
    expect(Object.fromEntries(sent[1]!.url.searchParams)).toEqual({
      owner_id: 'alice',
      owner_type: 'individual',
      scope: 'traces',
      session_id: 's1',
      participant_id: 'p',
      page_token: 'n',
    });
  });
});

describe('memory', () => {
  it('createMemories posts contents to the profile partition', async () => {
    const { client: c, sent } = client(() => ({ body: { memories: [{ memoryId: 'm1', content: 'Prefers email' }] } }));
    const out = await c.createMemories(caller, ['Prefers email'], { category: 'NOTES' });
    expect(out.memories).toEqual([{ memoryId: 'm1', content: 'Prefers email' }]);
    const [req] = sent;
    expect(req!.method).toBe('POST');
    expect(req!.url.pathname).toBe('/api/v1/agentic/memory');
    expect(Object.fromEntries(req!.url.searchParams)).toEqual({ profile_id: 'alice', profile_type: 'individual', category: 'NOTES' });
    expect(req!.headers.get('agent_id')).toBe('bot');
    expect(req!.headers.get('content-type')).toBe('application/json');
    expect(req!.body).toEqual({ memories: [{ content: 'Prefers email' }] });
  });

  it('updateMemories sends memoryId + content and returns the new ids', async () => {
    const { client: c, sent } = client(() => ({ body: { memories: [{ memoryId: 'm1-v2', content: 'Prefers phone' }] } }));
    const out = await c.updateMemories(caller, [{ memoryId: 'm1', content: 'Prefers phone' }]);
    expect(out.memories?.[0]?.memoryId).toBe('m1-v2');
    expect(sent[0]!.body).toEqual({ memories: [{ memoryId: 'm1', content: 'Prefers phone' }] });
    expect(sent[0]!.url.searchParams.get('category')).toBe('PROFILE_FACT');
  });

  it('refuses an update without a memoryId (it would create a duplicate)', async () => {
    const { client: c, sent } = client();
    await expect(c.updateMemories(caller, [{ memoryId: '', content: 'x' }])).rejects.toThrow(/memoryId/);
    expect(sent).toHaveLength(0);
  });

  it('empty writes and deletes never reach the wire', async () => {
    const { client: c, sent } = client();
    expect(await c.createMemories(caller, [])).toEqual({ memories: [] });
    expect(await c.updateMemories(caller, [])).toEqual({ memories: [] });
    expect(await c.deleteMemory(caller, [])).toEqual({ statusCode: 'deleted', memories: [] });
    expect(sent).toHaveLength(0);
  });

  it('does not retry a memory write after an ambiguous failure', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0);
    const { client: c, sent } = client(() => ({ status: 503 }));
    await expect(c.createMemories(caller, ['x'])).rejects.toBeInstanceOf(IngestionError);
    await expect(c.updateMemories(caller, [{ memoryId: 'm1', content: 'x' }])).rejects.toMatchObject({ statusCode: 503 });
    expect(sent).toHaveLength(2);
  });

  it('re-sends a memory write once after a 401, with a refreshed token', async () => {
    let token = 'old';
    const auth = { getToken: () => token, invalidate: vi.fn(() => (token = 'new')) };
    const { client: c, sent } = client((r) => (r.headers.get('authorization') === 'Bearer old' ? { status: 401 } : undefined), auth);
    await c.createMemories(caller, ['x']);
    expect(auth.invalidate).toHaveBeenCalledOnce();
    expect(sent.map((s) => s.headers.get('authorization'))).toEqual(['Bearer old', 'Bearer new']);
  });

  it('deleteMemory sends explicit ids and is retried like a read', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0);
    const { client: c, sent } = client((_r, n) => (n === 0 ? { status: 500 } : { body: { statusCode: 'deleted', memories: [] } }));
    expect((await c.deleteMemory(caller, ['m1', 'm2'])).statusCode).toBe('deleted');
    expect(sent).toHaveLength(2);
    expect(sent[1]!.method).toBe('DELETE');
    expect(sent[1]!.body).toEqual({ memories: [{ memoryId: 'm1' }, { memoryId: 'm2' }] });
    expect(sent[1]!.headers.get('agent_id')).toBe('bot');
    expect(sent[1]!.headers.has('x-sfdc-dataspace')).toBe(false);
  });

  it('listMemory walks pages with the read headers and paging params', async () => {
    const { client: c, sent } = client((_r, n) => ({
      body: n === 0 ? { memories: [{ memoryId: 'm1' }], nextPageToken: 'p2' } : { memories: [{ memoryId: 'm2' }] },
    }));
    expect((await c.listMemory(caller, { pageSize: 50, includeMetadata: true })).map((m) => m.memoryId)).toEqual(['m1', 'm2']);
    expect(Object.fromEntries(sent[0]!.url.searchParams)).toEqual({
      profile_id: 'alice',
      profile_type: 'individual',
      category: 'PROFILE_FACT',
      page_size: '50',
      is_unified: 'false',
      include_metadata: 'true',
    });
    expect(sent[0]!.headers.get('x-sfdc-dataspace')).toBe('ds1');
    expect(sent[1]!.url.searchParams.get('page_token')).toBe('p2');
  });
});

describe('close', () => {
  it('closeSession and closeConversation post with the ingestion headers and no body', async () => {
    const { client: c, sent } = client();
    await c.closeSession(caller, 'c 1', 's/1');
    await c.closeConversation(caller, 'c 1');
    expect(sent.map((s) => [s.method, s.url.pathname, s.body])).toEqual([
      ['POST', '/api/v1/agentic/conversations/c%201/sessions/s%2F1/close', undefined],
      ['POST', '/api/v1/agentic/conversations/c%201/close', undefined],
    ]);
    expect(sent[0]!.headers.get('dataspace')).toBe('ds1');
    expect(sent[0]!.headers.get('owner_id')).toBe('alice');
    expect(sent[0]!.headers.get('agent_id')).toBe('bot');
  });
});

describe('ContextRuntime session reads', () => {
  it("run on the auth's connection, as its owner, with the adapter's ownerType", async () => {
    const stub = stubFetch((r) => ({ body: r.method === 'GET' && r.url.pathname.endsWith('/conversations') ? { conversations: [{ id: 'ses-1' }] } : {} }));
    const rt = new ContextRuntime('Test', 'Test', { agentId: 'bot', ownerType: 'employee', fetch: stub.fetchImpl, logger: quietLogger });
    const auth = testAuth('alice');
    await rt.startSession('ses-1', { auth });
    expect(await rt.listSessions({ auth })).toEqual([{ id: 'ses-1' }]);
    // Without a session: the owner's last one.
    await rt.getSession(undefined, { auth });
    await expect(rt.getSession('ses-1', { auth: testAuth('mallory') })).rejects.toThrow(/belongs to another owner/);

    const reads = stub.sent.filter((s) => s.method === 'GET');
    expect(reads.map((s) => [s.url.pathname, s.url.searchParams.get('owner_id'), s.url.searchParams.get('owner_type')])).toEqual([
      ['/api/v1/agentic/conversations', 'alice', 'employee'],
      ['/api/v1/agentic/conversations/ses-1', 'alice', 'employee'],
    ]);
    expect(reads.every((s) => s.headers.get('agent_id') === 'bot' && s.headers.get('authorization') === 'Bearer cdp-005SVC')).toBe(true);
    await rt.close();
  });

  it('are best-effort', async () => {
    const stub = stubFetch(() => ({ status: 403 }));
    const rt = new ContextRuntime('Test', 'Test', { agentId: 'bot', fetch: stub.fetchImpl, logger: quietLogger });
    expect(await rt.listSessions({ auth: testAuth('carol') })).toEqual([]);
  });
});

describe('getContextPackList', () => {
  it('follows hasMore with the context headers and returns every pack', async () => {
    const { stubFetch } = await import('./stub-fetch.ts');
    const { ContextClient } = await import('../src/client.ts');
    const sf = stubFetch((r) => {
      const page = Number(r.url.searchParams.get('page'));
      return { body: { contextPacks: [{ contextPackId: `P${page}` }], hasMore: page < 2 } };
    });
    const client = new ContextClient({ auth: 'tok', baseUrl: 'https://beacon.test', fetch: sf.fetchImpl });
    expect(await client.getContextPackList('bot')).toEqual({ contextPacks: [{ contextPackId: 'P1' }, { contextPackId: 'P2' }] });
    expect(sf.sent.map((s) => s.url.pathname + s.url.search)).toEqual([
      '/api/v1/agentic/runtime-context-packs?agentApiName=bot&pageSize=10&page=1',
      '/api/v1/agentic/runtime-context-packs?agentApiName=bot&pageSize=10&page=2',
    ]);
    expect(sf.sent[0]!.headers.get('agent_id')).toBe('bot');
    expect(sf.sent[0]!.headers.get('ctx-dataspace-ds_name')).toBe('default');
  });
});

describe('getContext', () => {
  const query = { conversation_id: 'ses-1', agent_id: 'bot', owner_id: 'alice' };

  it('POSTs the four identifier fields, as Python get_context does', async () => {
    const { client: c, sent } = client(() => ({ body: { userContext: [] } }));
    expect(await c.getContext(query)).toEqual({ userContext: [] });
    expect(sent).toHaveLength(1);
    expect(sent[0]!.method).toBe('POST');
    expect(sent[0]!.url.pathname).toBe('/api/v1/agentic/context');
    expect(sent[0]!.url.search).toBe('');
    expect(sent[0]!.body).toEqual({ conversation_id: 'ses-1', owner_id: 'alice', agent_id: 'bot', owner_type: 'individual' });
    await c.getContext({ ...query, owner_type: 'employee' });
    expect(sent[1]!.body).toEqual({ conversation_id: 'ses-1', owner_id: 'alice', agent_id: 'bot', owner_type: 'employee' });
  });

  it.each([
    ['mode', { mode: 'fast' as const }, { mode: 'fast' }],
    ['latency_sensitivity', { latency_sensitivity: 'low' as const }, { latency_sensitivity: 'low' }],
  ])('sends the published GET when %s is set', async (_name, extra, params) => {
    const { client: c, sent } = client();
    await c.getContext({ ...query, ...extra });
    expect(sent).toHaveLength(1);
    expect(sent[0]!.method).toBe('GET');
    expect(sent[0]!.body).toBeUndefined();
    expect(Object.fromEntries(sent[0]!.url.searchParams)).toMatchObject({ conversation_id: 'ses-1', agent_id: 'bot', owner_id: 'alice', ...params });
  });
});

describe('Retry-After on reads', () => {
  afterEach(() => vi.useRealTimers());

  it.each(RETRY_AFTER_CASES)('a %i waits its Retry-After (%s) before the retry', async (status, header, waitMs) => {
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    vi.spyOn(Math, 'random').mockReturnValue(0); // the plain backoff would retry at once
    const { client: c, sent } = client((_r, n) => (n === 0 ? { status, body: { error: 'busy' }, headers: { 'retry-after': header } } : { body: { ok: 1 } }));
    const read = c.getContext({ conversation_id: 'ses-1', agent_id: 'bot' });
    await vi.advanceTimersByTimeAsync(waitMs - 1);
    expect(sent).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(await read).toEqual({ ok: 1 });
    expect(sent).toHaveLength(2);
  });

  it('IngestionError carries the parsed Retry-After', async () => {
    const { client: c } = client(() => ({ status: 409, body: {}, headers: { 'retry-after': ' 3 ' } }));
    const error = await c.getContext({ conversation_id: 'ses-1', agent_id: 'bot' }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(IngestionError);
    expect((error as IngestionError).retryAfter).toBe(3);
  });
});

describe('getContextPack retries', () => {
  const body = { agent_id: 'bot', conversation_id: 'ses-1', owner_id: 'alice', context_pack: 'PlanRules', params: {} };

  it('does not retry a read that timed out (Python retry_read_timeout=False)', async () => {
    let calls = 0;
    // Never answers: the request ends only when its timeout aborts it.
    const hang = ((input: RequestInfo | URL, init?: RequestInit) => {
      calls++;
      const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
      return new Promise<Response>((_resolve, reject) => signal?.addEventListener('abort', () => reject(signal.reason as Error)));
    }) as typeof fetch;
    const c = new ContextClient({ auth: 'tok', baseUrl: BASE, fetch: hang });
    await expect(c.getContextPack(body, 50)).rejects.toMatchObject({ name: 'TimeoutError' });
    expect(calls).toBe(1);
  });

  it('still retries a 503', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0); // zero-length backoff
    const { client: c, sent } = client((_r, n) => (n === 0 ? { status: 503, body: {} } : { body: { orders: [] } }));
    expect(await c.getContextPack(body)).toEqual({ orders: [] });
    expect(sent).toHaveLength(2);
    expect(sent.map((s) => s.body.context_pack)).toEqual(['PlanRules', 'PlanRules']);
  });
});
