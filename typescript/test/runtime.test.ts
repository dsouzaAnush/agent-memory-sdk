// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

// The shared runtime every adapter delegates to: per-call auth, one owner per
// session, lifecycle, dedupe, context modes and the pack tool's statuses.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ContextRuntime, type AceRecord, type AdapterOptions } from '../src/index.ts';
import { quietLogger, startFakeBeacon, testAuth, type FakeBeaconOptions, isContextRead, isPackRead } from './fake-beacon.ts';

const CONTEXT = { userContext: [{ sourceType: 'ProfileFact', entry: 'Prefers email' }] };
const record: AceRecord = {
  event_id: 'e1',
  session_id: 'ses-1',
  agent_id: 'bot',
  event_type: 'user_message',
  content: 'hi',
  timestamp: '2026-01-01T00:00:00Z',
};

let stop: (() => Promise<void>) | undefined;
afterEach(() => {
  vi.restoreAllMocks();
  return stop?.();
});

async function setup(fakeOpts: FakeBeaconOptions = {}, opts: Partial<AdapterOptions> = {}) {
  const fake = await startFakeBeacon(fakeOpts);
  stop = fake.close;
  const rt = new ContextRuntime('Test', 'Test', { agentId: 'bot', fetch: fake.fetch, logger: quietLogger, ...opts });
  return { fake, rt };
}

describe('per-call auth', () => {
  it('creates the lifecycle once, as the auth’s owner, and refuses another owner', async () => {
    const { fake, rt } = await setup();
    const alice = testAuth('alice');
    await rt.ingest('ses-1', [record], { auth: alice });
    await rt.ingest('ses-1', [{ ...record, event_id: 'e2' }], { auth: alice });
    await expect(rt.ingest('ses-1', [{ ...record, event_id: 'e3' }], { auth: testAuth('mallory') })).rejects.toThrow(/belongs to another owner/);
    await rt.close();
    expect(fake.seen.filter((s) => s.path === '/api/v1/agentic/conversations' && s.method === 'POST')).toHaveLength(1);
    expect(fake.entryPosts().map((s) => s.headers.owner_id)).toEqual(['alice', 'alice']);
    // A user record without a participant is the owner's.
    expect(fake.entries()[0]).toMatchObject({ participantId: 'alice', role: 'owner' });
  });

  it('requires auth, and a released auth is final', async () => {
    const { rt } = await setup();
    const alice = testAuth('alice');
    await expect(rt.ingest('ses-1', [record], {})).rejects.toThrow(/Test: auth is required/);
    await rt.release(alice);
    await expect(rt.ingest('ses-1', [record], { auth: alice })).rejects.toThrow(/released/);
    expect(() => rt.bindAuth(alice)).toThrow(/released/);
    await rt.close();
    await expect(rt.ingest('ses-1', [record], { auth: testAuth('alice') })).rejects.toThrow(/closed/);
  });

  it('a call without a session goes to the owner’s last-written session', async () => {
    const { rt } = await setup();
    const alice = testAuth('alice');
    await expect(rt.ingest(undefined, [record], { auth: alice })).rejects.toThrow(/no session yet/);
    // A manager is bound to one session, so each record names the session it is sent to.
    await rt.ingest('ses-a', [{ ...record, session_id: 'ses-a' }], { auth: alice });
    await rt.ingest('ses-b', [{ ...record, session_id: 'ses-b' }], { auth: alice });
    expect((await rt.resolve(undefined, { auth: testAuth('alice') })).sessionId).toBe('ses-b');
    expect((await rt.resolve(undefined, { auth: testAuth('bob') })).sessionId).toBeUndefined();
    // endSession forgets it as the owner's last session and frees the id for another owner.
    await rt.endSession('ses-b');
    expect((await rt.resolve(undefined, { auth: alice })).sessionId).toBeUndefined();
    await rt.ingest('ses-b', [{ ...record, session_id: 'ses-b' }], { auth: testAuth('bob') });
    await rt.close();
  });
});

describe('delivery', () => {
  it('does not send records a conversation already sent', async () => {
    // Entries carry no id on the wire, so Beacon can't dedupe a re-send.
    const { fake, rt } = await setup();
    const call = { auth: testAuth('alice') };
    const e2 = { ...record, event_id: 'e2' };
    const e3 = { ...record, event_id: 'e3' };
    expect(await rt.ingest('ses-1', [record, e2], call)).toHaveLength(2);
    expect(await rt.ingest('ses-1', [record, e2, e3], call)).toEqual([{ ...e3, participant_id: 'alice' }]);
    expect(await rt.ingest('ses-1', [record], call)).toEqual([]);
    await rt.endSession('ses-1'); // a forgotten conversation starts over
    expect(await rt.ingest('ses-1', [record], call)).toHaveLength(1);
    await rt.close();
    expect(fake.entryPosts().map((s) => s.body.entries.length)).toEqual([2, 1, 1]);
  });

  it('sends a reused id with new content', async () => {
    const { fake, rt } = await setup();
    const call = { auth: testAuth('alice') };
    await rt.ingest('ses-1', [record], call);
    expect(await rt.ingest('ses-1', [{ ...record, content: 'and the refund?' }], call)).toHaveLength(1);
    await rt.close();
    expect(fake.entryPosts().map((s) => s.body.entries.length)).toEqual([1, 1]);
  });

  it('ingestTurn never throws: a bad auth is logged and reported', async () => {
    const errors: unknown[] = [];
    const { rt } = await setup({}, { callbacks: { onError: (_records, error) => void errors.push(error) } });
    expect(await rt.ingestTurn('ses-1', () => [record], {})).toEqual([]);
    expect(String(errors[0])).toMatch(/auth is required/);
  });

  it('startSession creates the lifecycle eagerly and only once', async () => {
    const { fake, rt } = await setup();
    const call = { auth: testAuth('alice') };
    expect(await rt.startSession('ses-1', call)).toEqual({ conversationId: 'ses-1', sessionId: 'ses-1' });
    await rt.startSession('ses-1', call);
    await rt.ingest('ses-1', [record], call);
    await rt.close();
    const posts = fake.seen.filter((s) => s.method === 'POST' && !s.path.endsWith('/entries'));
    expect(posts.map((s) => s.path)).toEqual([
      '/api/v1/agentic/conversations',
      '/api/v1/agentic/conversations/ses-1/sessions',
      '/api/v1/agentic/conversations/ses-1/sessions/ses-1/participants',
    ]);
  });
});

describe('context modes', () => {
  it('seeds context once in auto mode and never in manual', async () => {
    const { fake, rt } = await setup({ context: CONTEXT });
    const resolved = await rt.resolve('ses-1', { auth: testAuth('alice') });
    expect(await rt.seedContext(resolved)).toContain('Prefers email');
    expect(await rt.seedContext(resolved)).toBe('');
    rt.setContextMode('manual');
    expect(await rt.seedContext(await rt.resolve('ses-2', { auth: testAuth('alice') }))).toBe('');
    expect(() => rt.setContextMode('sometimes' as never)).toThrow(/must be one of/);
    await rt.close();
    expect(fake.seen.filter((s) => s.path === '/api/v1/agentic/context')).toHaveLength(1);
  });

  it('seededContext is one shared read returned every turn', async () => {
    const { fake, rt } = await setup({ context: CONTEXT });
    const resolved = await rt.resolve('ses-1', { auth: testAuth('alice') });
    const [a, b] = await Promise.all([rt.seededContext(resolved), rt.seededContext(resolved)]);
    expect(a).toBe(b);
    expect(await rt.seededContext(resolved)).toBe(a);
    await rt.close();
    expect(fake.seen.filter((s) => s.path === '/api/v1/agentic/context')).toHaveLength(1);
  });

  it('recall reads the owner’s context, or answers not_ready', async () => {
    const { fake, rt } = await setup({ context: CONTEXT });
    const alice = testAuth('alice');
    expect(await rt.recall(undefined, { auth: alice }, 'tier')).toMatchObject({ status: 'not_ready' });
    expect(await rt.recall(undefined, { auth: alice }, 'tier', { onMiss: 'empty' })).toEqual({ userContext: [] });
    expect(await rt.recall('ses-1', { auth: alice }, 'tier')).toEqual(CONTEXT);
    await rt.close();
    expect(fake.seen.find(isContextRead)!.body).toMatchObject({ conversation_id: 'ses-1', owner_id: 'alice', agent_id: 'bot' });
  });
});

describe('context packs', () => {
  it('answers ok, invalid_pack, invalid_version and not_ready', async () => {
    const { fake, rt } = await setup({ pack: { rules: ['30 days'] } });
    rt.pinPacks(['PlanRules'], 'Test');
    const call = { auth: testAuth('alice') };
    expect(await rt.getContextPack('ses-1', call, 'PlanRules', { params: '{"plan": "gold", "blank": ""}' })).toEqual({
      status: 'ok',
      context_pack_id: 'PlanRules',
      context: { rules: ['30 days'] },
    });
    expect(await rt.getContextPack('ses-1', call, 'Nope')).toMatchObject({ status: 'invalid_pack', valid_pack_ids: ['PlanRules'] });
    expect(await rt.getContextPack('ses-1', call, 'PlanRules', { version: 1.5 })).toMatchObject({ status: 'invalid_version' });
    expect(await rt.getContextPack('ses-1', {}, 'PlanRules')).toMatchObject({ status: 'not_ready', detail: 'no open connection for this turn' });
    await rt.close();
    const post = fake.packReads()[0]!;
    expect(post.body).toMatchObject({ context_pack: 'PlanRules', params: { plan: 'gold', owner_id: 'alice' } });
    expect(post.body.params).not.toHaveProperty('blank');
  });

  it('a pack request failure is not_ready with only the error type', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0); // zero-length backoff
    const { rt } = await setup({ script: (req) => (isPackRead(req) ? 500 : 200) });
    rt.pinPacks(['PlanRules'], 'Test');
    const result = await rt.getContextPack('ses-1', { auth: testAuth('alice') }, 'PlanRules', { timeoutMs: 1000 });
    expect(result).toMatchObject({ status: 'not_ready', detail: expect.stringMatching(/^request failed: \w+$/) });
    await rt.close();
  });

  it('skips the instruction once the catalog is known to list no pack', async () => {
    const { fake, rt } = await setup({ packs: [], systemPrompt: 'Use packs.' });
    const call = { auth: testAuth('alice') };
    await rt.contextPackBlock(await rt.resolve('ses-1', call));
    await rt.contextPackBlock(await rt.resolve('ses-2', call));
    await rt.close();
    expect(fake.seen.filter((s) => s.path.includes('/prompts/system/'))).toHaveLength(1);
    expect(fake.seen.filter((s) => s.path.endsWith('/runtime-context-packs'))).toHaveLength(2);
  });
});
