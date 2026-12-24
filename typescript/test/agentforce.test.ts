// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

// Pinned to test/fixtures/frameworks/agentforce.json.
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgentforceAdapter, AgentforceError, recordsFromAgentApi, replyText, type AgentforceAdapterOptions } from '../src/agentforce/index.ts';
import { toEntries, type AceRecord } from '../src/index.ts';
import { quietLogger, startFakeBeacon, testAuth } from './fake-beacon.ts';
import { stubFetch, type Reply, type Sent } from './stub-fetch.ts';

const FIXTURE = JSON.parse(readFileSync(new URL('./fixtures/frameworks/agentforce.json', import.meta.url), 'utf8'));
const CASES: Array<{ name: string; args: Record<string, any>; response: any; entries: any[] }> = FIXTURE.cases;
const [START, TURN1, TURN2, END] = CASES.slice(0, 4).map((c) => c.response);
const AF_ID: string = START.sessionId;
const ORG = 'https://acme.my.salesforce.com';
const CONTEXT = { userContext: [{ sourceType: 'Profile', entry: 'Prefers jasmine tea with no sugar.' }] };

/** The end user's auth, with Salesforce core credentials we can watch: `core-1`, then `core-2` after `invalidate()`. */
function coreAuth(xid = 'u@x.com') {
  const auth = testAuth(xid);
  const state = { token: 'core-1', invalidations: 0 };
  vi.spyOn(auth, 'getCoreCreds').mockImplementation(async () => ({ accessToken: state.token, instanceUrl: ORG }));
  vi.spyOn(auth, 'invalidate').mockImplementation(() => {
    state.invalidations++;
    state.token = 'core-2';
  });
  return Object.assign(auth, { state });
}

/** Agent API double on `api.salesforce.com`; everything else goes to the fake Beacon. */
function agentApi(replies: any[] = [TURN1, TURN2], status: Record<string, number[]> = {}) {
  const route = (req: Sent): Reply => {
    const kind = req.method === 'DELETE' ? 'end' : req.url.pathname.endsWith('/messages') ? 'message' : 'start';
    const code = status[kind]?.shift();
    if (code && code !== 200) return { status: code, body: { errorCode: `E${code}` } };
    return { body: kind === 'start' ? START : kind === 'end' ? END : replies.shift() };
  };
  const stub = stubFetch(route);
  /** Agent API calls to the double, the rest to `beacon` (the fake Beacon). */
  const fetchFor = (beacon: typeof fetch) =>
    ((input: RequestInfo | URL, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input);
      return url.startsWith('https://api.salesforce.com/') ? stub.fetchImpl(input, init) : beacon(input, init);
    }) as typeof fetch;
  const bodies = () => stub.sent.filter((s) => s.method === 'POST').map((s) => s.body);
  return { fetchFor, sent: stub.sent, bodies };
}

let stop: (() => Promise<void>) | undefined;
afterEach(() => stop?.());

async function setup(opts: Partial<AgentforceAdapterOptions> = {}, api = agentApi(), context: Record<string, unknown> = CONTEXT) {
  const fake = await startFakeBeacon({ context });
  stop = fake.close;
  const auth = coreAuth();
  // Records per delivered POST: Beacon assigns entry ids, so the event ids are read here.
  const delivered: AceRecord[][] = [];
  const ace = new AgentforceAdapter({
    callbacks: { onSuccess: (records) => void delivered.push(records) },
    agentId: 'support-bot',
    agentforceAgentId: '0Xxao000000q03xCAA',
    logger: quietLogger,
    fetch: api.fetchFor(fake.fetch),
    ...opts,
  });
  return { fake, ace, api, delivered, auth };
}

describe('recordsFromAgentApi', () => {
  it.each(CASES.map((c) => [c.name, c] as const))('matches the pinned mapping: %s', (_, c) => {
    const a = c.args;
    const records = recordsFromAgentApi(c.response, {
      sessionId: a.session_id,
      agentId: a.agent_id,
      agentforceSessionId: a.agentforce_session_id,
      ownerId: a.owner_id,
      userText: a.user_text,
      sequenceId: a.sequence_id,
      sentAt: a.sent_at,
      receivedAt: a.received_at,
    });
    expect(toEntries(records, a.owner_id || 'default')).toEqual(c.entries);
    for (const r of records) expect(r.metadata).toEqual({ agentforce_session_id: AF_ID });
  });

  it('replyText joins agent text only', () => {
    expect(replyText(END)).toBe('');
    expect(replyText(CASES[4]!.response)).toBe('Your order A1 shipped on Monday.\nDo you want the tracking link?\nAnything else?');
  });
});

it('start, send and end: seeds context, delivers each turn, ends the session', async () => {
  const { fake, ace, api, delivered, auth } = await setup();
  const session = await ace.openSession({ auth });
  expect(session.agentforceSessionId).toBe(AF_ID);
  expect(session.sessionId).toBe(AF_ID);
  expect(session.greeting).toBe('How can I help?');

  const start = api.bodies()[0];
  expect(start.instanceConfig).toEqual({ endpoint: ORG });
  expect(start.bypassUser).toBe(true);
  expect(start.streamingCapabilities).toEqual({ chunkTypes: ['Text'] });
  expect(start.externalSessionKey).toBe(session.externalSessionKey);
  expect(start.variables).toHaveLength(1);
  expect(start.variables[0]).toMatchObject({ name: 'customer_context', type: 'Text' });
  expect(start.variables[0].value).toContain('Prefers jasmine tea with no sugar.');
  expect(api.sent[0]!.url.pathname).toBe('/einstein/ai-agent/v1/agents/0Xxao000000q03xCAA/sessions');
  expect(api.sent[0]!.headers.get('authorization')).toBe('Bearer core-1');
  expect(api.sent[0]!.redirect).toBe('error');
  const reads = fake.seen.filter((s) => s.path === '/api/v1/agentic/context');
  expect(reads).toHaveLength(1);
  expect(reads[0]!.query.conversation_id).toBe(session.externalSessionKey);
  expect(fake.entryPosts()).toHaveLength(0);

  const reply = await ace.sendMessage(session, 'What drink do I prefer?');
  expect(reply.text).toBe(replyText(TURN1));
  expect(reply.sequenceId).toBe(1);
  expect(reply.records.map((r) => r.event_type)).toEqual(['agent_response', 'user_message', 'agent_response']);
  expect(api.bodies()[1]).toEqual({ message: { sequenceId: 1, type: 'Text', text: 'What drink do I prefer?' } });
  expect((await ace.sendMessage(AF_ID, 'And my postal code?')).sequenceId).toBe(2);

  await ace.endSession(session);
  const end = api.sent.at(-1)!;
  expect(end.method).toBe('DELETE');
  expect(end.url.pathname.endsWith(`/sessions/${AF_ID}`)).toBe(true);
  expect(end.headers.get('x-session-end-reason')).toBe('UserRequest');
  expect(ace.liveSessions()).toEqual([]);

  const posts = fake.entryPosts();
  expect(posts).toHaveLength(2);
  for (const p of posts) {
    expect(p.path).toContain(AF_ID);
    expect(p.headers.owner_id).toBe('u@x.com');
  }
  const entries = fake.entries();
  expect(entries.map((e: any) => e.type)).toEqual(['agent_response', 'user_message', 'agent_response', 'user_message', 'agent_response']);
  expect(entries.map((e: any) => [e.participantId, e.role])).toEqual([
    ['support-bot', 'participant'],
    ['u@x.com', 'owner'],
    ['support-bot', 'participant'],
    ['u@x.com', 'owner'],
    ['support-bot', 'participant'],
  ]);
  const records = delivered.flat();
  expect(records[1]!.event_id).toBe(`${AF_ID}-seq-1-user`);
  expect(records[2]!.event_id).toBe(TURN1.messages[0].id);
  await ace.close();
});

it("uses the caller's session id as the Agent Memory session id", async () => {
  const { fake, ace, auth } = await setup();
  const session = await ace.openSession({ sessionId: 'my-conversation', auth });
  await ace.sendMessage(session, 'hi');
  await ace.close();
  expect(session.sessionId).toBe('my-conversation');
  expect(fake.seen.find((s) => s.path === '/api/v1/agentic/context')!.query.conversation_id).toBe('my-conversation');
  for (const p of fake.entryPosts()) expect(p.path).toContain('my-conversation');
});

it('manual mode or empty context sends no context variable', async () => {
  const { fake, ace, api, auth } = await setup({ contextMode: 'manual' });
  await ace.openSession({ auth, variables: { locale: 'en_US', vip: true, tier: 3 } });
  expect(api.bodies()[0].variables).toEqual([
    { name: 'locale', type: 'Text', value: 'en_US' },
    { name: 'vip', type: 'Boolean', value: true },
    { name: 'tier', type: 'Number', value: 3 },
  ]);
  expect(fake.seen.filter((s) => s.path === '/api/v1/agentic/context')).toHaveLength(0);
  await ace.close();
  await stop?.();

  const second = await setup({}, agentApi(), {});
  const session = await second.ace.openSession({ auth: second.auth });
  expect(second.api.bodies()[0].variables).toBeUndefined();
  expect(session.context).toBe('');
  await second.ace.close();
});

it('re-sending a sequence id reuses the event ids', async () => {
  const { fake, ace, delivered, auth } = await setup({}, agentApi([TURN1, TURN1]));
  const session = await ace.openSession({ auth });
  const first = await ace.sendMessage(session, 'hi');
  const again = await ace.sendMessage(session, 'hi', { sequenceId: first.sequenceId });
  expect(again.records.map((r) => r.event_id)).toEqual(first.records.slice(1).map((r) => r.event_id));
  expect(session.nextSequenceId).toBe(2);
  await ace.close();
  // Entries carry no client id on the wire, so the runtime doesn't deliver the re-sent turn again.
  expect(fake.entries()).toHaveLength(3);
  const ids = delivered.flat().map((r) => r.event_id);
  expect(ids).toHaveLength(3);
  expect(new Set(ids).size).toBe(3);
});

it("re-authenticates once after a 401 on the auth's core token", async () => {
  const { ace, api, auth } = await setup({}, agentApi(undefined, { start: [401] }));
  await ace.openSession({ auth });
  expect(auth.state.invalidations).toBe(1);
  expect(api.sent.map((s) => s.headers.get('authorization'))).toEqual(['Bearer core-1', 'Bearer core-2']);
  await ace.close();
});

it('uses an explicit token provider and instance URL, never re-sending on 401', async () => {
  let calls = 0;
  const { ace, api, auth } = await setup(
    { accessToken: async () => (calls++, 'agent-api-token'), instanceUrl: `${ORG}/` },
    agentApi(undefined, { message: [401] }),
  );
  const session = await ace.openSession({ auth });
  expect(api.bodies()[0].instanceConfig).toEqual({ endpoint: ORG });
  expect(api.sent[0]!.headers.get('authorization')).toBe('Bearer agent-api-token');
  await expect(ace.sendMessage(session, 'hi')).rejects.toMatchObject({ name: 'AgentforceError', statusCode: 401 });
  expect(calls).toBe(2);
  expect(auth.state.invalidations).toBe(0);
  await ace.close();
});

it("takes the instance URL from the auth's core credentials when only a token is given", async () => {
  const { ace, api, auth } = await setup({ accessToken: 'tok' });
  await ace.openSession({ auth });
  expect(api.bodies()[0].instanceConfig).toEqual({ endpoint: ORG });
  expect(api.sent[0]!.headers.get('authorization')).toBe('Bearer tok');
  await ace.close();
  expect(() => new AgentforceAdapter({ agentId: 'a', agentforceAgentId: 'x', instanceUrl: 'http://acme.test' })).toThrow(/https/);
});

it('a failed turn throws and ingests nothing', async () => {
  const { fake, ace, auth } = await setup({}, agentApi(undefined, { message: [500] }));
  const session = await ace.openSession({ auth });
  const error = await ace.sendMessage(session, 'hi').catch((e) => e);
  expect(error).toBeInstanceOf(AgentforceError);
  expect(error.message).toContain('send message failed: HTTP 500');
  await ace.close();
  expect(fake.entryPosts()).toHaveLength(0);
});

it('an Agent Memory delivery failure never fails the turn', async () => {
  const errors: unknown[] = [];
  const fake = await startFakeBeacon((req) => (req.path.endsWith('/entries') ? 400 : 200));
  stop = fake.close;
  const ace = new AgentforceAdapter({
    agentId: 'support-bot',
    agentforceAgentId: '0Xx1',
    logger: quietLogger,
    fetch: agentApi().fetchFor(fake.fetch),
    callbacks: { onError: (_records, error) => void errors.push(error) },
  });
  const session = await ace.openSession({ auth: coreAuth() });
  const reply = await ace.sendMessage(session, 'hi');
  await ace.close();
  expect(reply.text).toBe(replyText(TURN1));
  expect(errors.length).toBeGreaterThan(0);
});

it('close() ends live Agentforce sessions', async () => {
  const { ace, api, auth } = await setup();
  await ace.openSession({ auth });
  await ace.close();
  expect(api.sent.map((s) => s.method)).toEqual(['POST', 'DELETE']);
  await expect(ace.sendMessage(AF_ID, 'hi')).rejects.toThrow(/no live Agentforce session/);
});

describe('Python-shaped API (send / start / end / pushMessages)', () => {
  it('send opens one session per (conversation, auth), reuses it, and end closes it', async () => {
    const { fake, ace, api, auth } = await setup();
    const turn = await ace.send('What drink do I prefer?', { sessionId: 'conv-1', auth });
    expect(turn).toMatchObject({ text: replyText(TURN1), sessionId: 'conv-1', agentforceSessionId: AF_ID, ended: false, escalated: false });
    expect(ace.agentforceSessionId('conv-1', { auth })).toBe(AF_ID);
    expect(await ace.start('conv-1', { auth })).toBe(AF_ID);
    await ace.send('And my postal code?', { sessionId: 'conv-1', auth });
    expect(api.sent.filter((s) => s.url.pathname.endsWith('/sessions') && s.method === 'POST')).toHaveLength(1);
    await ace.end('conv-1', { auth, reason: 'Transfer' });
    expect(api.sent.at(-1)!.headers.get('x-session-end-reason')).toBe('Transfer');
    expect(ace.agentforceSessionId('conv-1', { auth })).toBeUndefined();
    await ace.end('conv-1', { auth }); // nothing open: no request
    expect(api.sent.filter((s) => s.method === 'DELETE')).toHaveLength(1);
    await ace.close();
    expect(fake.entryPosts().every((p) => p.path.includes('conv-1'))).toBe(true);
  });

  it('a per-call agentforceToken is used and not re-sent on 401', async () => {
    const { ace, api, auth } = await setup({}, agentApi([TURN1], { message: [401] }));
    await expect(ace.send('hi', { sessionId: 'conv-1', auth, agentforceToken: 'turn-token' })).rejects.toThrow(AgentforceError);
    expect(api.sent.map((s) => s.headers.get('authorization'))).toEqual(['Bearer turn-token', 'Bearer turn-token']);
    expect(auth.state.invalidations).toBe(0);
  });

  it('send needs text; SessionEnded forgets the session', async () => {
    const { ace, auth } = await setup({}, agentApi([{ messages: [{ type: 'SessionEnded', id: 'e1' }] }]));
    await expect(ace.send('  ', { sessionId: 'conv-1', auth })).rejects.toThrow(/needs text/);
    const turn = await ace.send('bye', { sessionId: 'conv-1', auth });
    expect(turn.ended).toBe(true);
    expect(ace.agentforceSessionId('conv-1', { auth })).toBeUndefined();
    expect(ace.liveSessions()).toEqual([]);
  });

  it('snapshot is pure and pushMessages posts an exchange you ran yourself', async () => {
    const { fake, ace, auth } = await setup();
    const records = ace.snapshot('conv-9', TURN1.messages, { userText: 'hi', turnId: 't1', ownerId: 'u@x.com' });
    expect(records.map((r) => [r.event_type, r.interaction_id])).toEqual([
      ['user_message', 't1-seq-0'],
      ['agent_response', 't1-seq-0'],
    ]);
    expect(fake.entryPosts()).toHaveLength(0);
    await ace.pushMessages('conv-9', TURN1.messages, { userText: 'hi', turnId: 't1', auth });
    await ace.close();
    expect(fake.entries().map((e: any) => e.type)).toEqual(['user_message', 'agent_response']);
  });

  it('release forgets that user’s sessions without ending them', async () => {
    const { ace, api, auth } = await setup();
    await ace.start('conv-1', { auth });
    await ace.release(auth);
    expect(ace.agentforceSessionId('conv-1', { auth })).toBeUndefined();
    await ace.close();
    expect(api.sent.filter((s) => s.method === 'DELETE')).toHaveLength(0);
  });
});

it('text types follow the Agent API spec, the same set as Python', () => {
  const messages = [
    { type: 'ProgressIndicator', id: 'p', message: 'Looking that up...' },
    { type: 'Inform', id: 'm-1', message: 'Shipped.' },
    { type: 'Inquire', id: 'm-2', message: 'Which order?', collect: [] },
    { type: 'Confirm', id: 'm-3', message: 'Cancel order A1?', confirm: [] },
    { type: 'Failure', id: 'm-4', message: "I couldn't do that.", code: 'ACTION_FAILED' },
    { type: 'Escalate', id: 'm-5', targets: [] },
    { type: 'Inform', id: 'm-6', message: '' },
  ];
  expect(replyText({ messages })).toBe("Shipped.\nWhich order?\nCancel order A1?\nI couldn't do that.");
});
