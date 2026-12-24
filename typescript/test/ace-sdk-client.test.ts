// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

// Port of tests/test_ace_sdk_client.py against the fake Beacon: the same
// behaviors, checked on the wire instead of on mocked clients.
import { existsSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { AgentContextClient, allocateSessionId } from '../src/index.ts';
import { CONTEXT_PACK_INSTRUCTION } from '../src/tool-specs.ts';
import { quietLogger, startFakeBeacon, testAuth, testUserAuth, type FakeBeaconOptions } from './fake-beacon.ts';

const PACKS = [
  {
    contextPackId: 'ActiveHealthPlanCoverageV2',
    description: 'Coverage',
    dataNeeds: [{ name: 'Plan', description: 'The plan', parameters: [{ name: 'planId' }] }],
  },
];
const CONTEXT = { userContext: [{ sourceType: 'ProfileFact', entry: 'Gold tier' }] };

let stop: (() => Promise<void>) | undefined;
afterEach(() => stop?.());

async function setup(fakeOpts: FakeBeaconOptions = {}) {
  const fake = await startFakeBeacon({ context: CONTEXT, packs: PACKS, pack: { enrollments: [] }, ...fakeOpts });
  stop = fake.close;
  const ace = new AgentContextClient({ fetch: fake.fetch, logger: quietLogger });
  return { fake, ace };
}

type Fake = Awaited<ReturnType<typeof startFakeBeacon>>;
const posts = (fake: Fake, path: string) => fake.seen.filter((s) => s.method === 'POST' && s.path === path);
/** Context reads (GET), not pack reads (POST). */
const contextReads = (fake: Fake) => fake.seen.filter((s) => s.method === 'GET' && s.path === '/api/v1/agentic/context');

it('allocateSessionId is prefix-<12 hex>', () => {
  expect(allocateSessionId()).toMatch(/^ses-[0-9a-f]{12}$/);
  expect(allocateSessionId({ prefix: 'conv' })).toMatch(/^conv-[0-9a-f]{12}$/);
});

it('methods require authenticate', async () => {
  const ace = new AgentContextClient();
  expect(() => ace.allocateSessionId()).toThrow(/authenticate\(\) first/);
  await expect(ace.getContext('c')).rejects.toThrow(/authenticate\(\) first/);
  expect(() => ace.ingest('c', { role: 'user', content: 'hi' })).toThrow(/authenticate\(\) first/);
});

it('runs the ordered happy path on the wire', async () => {
  const { fake, ace } = await setup();
  const step1 = await ace.authenticate({ auth: testAuth('alice', 'TestAgent') });
  expect(step1).toMatchObject({ ok: true, agent_id: 'TestAgent', owner_id: 'alice', owner_type: 'individual', auth_class: 'ContextAuth' });

  const { conversation_id: cid, session_id: sid } = ace.allocateSessionId();
  expect(cid).toBe(sid);

  const step3 = await ace.getInitialContext(cid);
  expect(step3.pack_ids).toEqual(['ActiveHealthPlanCoverageV2']);
  expect(step3.context).toEqual(CONTEXT);
  expect(step3.pack_catalog_text).toBe(
    '[Available context packs]\n' +
      '{"ActiveHealthPlanCoverageV2": {"description": "Coverage", "dataNeeds": [{"name": "Plan", "dataNeedDescription": "The plan", "parameters": [{"name": "planId"}]}]}}',
  );
  expect(step3.system_prompt_suffix).toMatch(/^CONTEXT PACKS/);
  expect(step3.system_prompt_suffix).toContain('## Cross-session memory');

  expect(await ace.openConversation(cid, { title: 't' })).toMatchObject({ ok: true, bound: true, conversation_id: cid });
  expect(posts(fake, '/api/v1/agentic/conversations')[0]!.body).toMatchObject({ conversationId: cid, name: 't', conversationOwnerId: 'alice' });

  const user = ace.ingest(cid, { role: 'user', content: 'hi' });
  expect(user.event_type).toBe('user_message');
  const pack = await ace.getContextPack(cid, 'ActiveHealthPlanCoverageV2', { params: { query: 'coverage' } });
  expect(pack).toMatchObject({ status: 'ok', context_pack_id: 'ActiveHealthPlanCoverageV2', params: { query: 'coverage' }, context: { enrollments: [] } });
  const agent = ace.ingest(cid, { role: 'assistant', content: 'hello' });
  expect(agent.interaction_id).toBe(user.interaction_id);
  await ace.flush();

  // Two ingests are two deliveries in flight at once: compare as a set.
  expect(
    fake
      .entries()
      .map((e: any) => [e.type, e.participantId, e.interactionId])
      .sort(),
  ).toEqual([
    ['agent_response', 'TestAgent', user.interaction_id],
    ['user_message', 'alice', user.interaction_id],
  ]);
  await ace.reset();
});

describe('startConversation', () => {
  it('authenticates, seeds, opens and binds; a second call returns the cached seed', async () => {
    const { fake, ace } = await setup();
    const first = await ace.startConversation('ses-1', { auth: testAuth('alice', 'TestAgent'), title: 'Support' });
    expect(first).toMatchObject({ ok: true, conversation_id: 'ses-1', already_open: false, context: CONTEXT, pack_ids: ['ActiveHealthPlanCoverageV2'] });
    const again = await ace.startConversation('ses-1');
    expect(again).toMatchObject({ already_open: true, context: CONTEXT, system_prompt_suffix: first.system_prompt_suffix });
    expect(contextReads(fake)).toHaveLength(1); // no re-seed
    expect(posts(fake, '/api/v1/agentic/conversations')).toHaveLength(1);
    // Bound: model tools may omit conversation_id.
    expect(await ace.callTool('ace_get_context')).toMatchObject({ status: 'ok', conversation_id: 'ses-1' });
  });

  it('allocates an id when none is given', async () => {
    const { ace } = await setup();
    const out = await ace.startConversation(undefined, { auth: testAuth('alice', 'TestAgent'), prefix: 'conv' });
    expect(out.conversation_id).toMatch(/^conv-[0-9a-f]{12}$/);
  });

  it('rejects another identity once authenticated', async () => {
    const { ace } = await setup();
    const alice = testAuth('alice', 'TestAgent');
    await ace.startConversation('ses-1', { auth: alice });
    await expect(ace.startConversation('ses-2', { ownerId: 'bob' })).rejects.toThrow(/ownerId "bob" does not match the authenticated ownerId "alice"/);
    await expect(ace.startConversation('ses-2', { auth: testAuth('bob', 'TestAgent') })).rejects.toThrow(/auth xid "bob" does not match/);
    await expect(ace.startConversation('ses-2', { auth: testUserAuth() })).rejects.toThrow(
      /auth type UserContextAuth does not match the authenticated ContextAuth/,
    );
    await expect(ace.authenticate({ auth: alice })).rejects.toThrow(/call reset\(\) before authenticate/);
    await ace.reset();
    await expect(ace.authenticate({ auth: testAuth('bob', 'TestAgent') })).resolves.toMatchObject({ owner_id: 'bob' });
  });
});

describe('authenticate', () => {
  it('needs credentials', async () => {
    await expect(new AgentContextClient().authenticate()).rejects.toThrow(/requires either auth/);
  });

  it('ignores ownerId for a ContextAuth: the xid is the owner', async () => {
    const { ace } = await setup();
    expect(await ace.authenticate({ auth: testAuth('alice', 'TestAgent'), ownerId: 'mallory' })).toMatchObject({ owner_id: 'alice' });
  });

  it('a UserContextAuth owns as the signed-in user; ownerId must match', async () => {
    const { ace } = await setup();
    await expect(ace.authenticate({ auth: testUserAuth('005ALICE'), ownerId: '005BOB' })).rejects.toThrow(/doesn't match the signed-in user/);
    expect(await ace.authenticate({ auth: testUserAuth('005ALICE'), ownerId: '005ALICE' })).toMatchObject({
      owner_id: '005ALICE',
      owner_type: 'employee',
      auth_class: 'UserContextAuth',
    });
  });
});

describe('ingest', () => {
  it.each([
    ['user', 'user_message', 'alice'],
    ['human', 'user_message', 'alice'],
    ['assistant', 'agent_response', 'TestAgent'],
    ['ai', 'agent_response', 'TestAgent'],
    ['tool', 'tool_result', 'TestAgent'],
  ])('maps role %s to %s', async (role, type, participant) => {
    const { fake, ace } = await setup();
    await ace.startConversation('ses-1', { auth: testAuth('alice', 'TestAgent') });
    expect(ace.ingest(undefined, { role, content: 'x' }).event_type).toBe(type);
    await ace.flush();
    const [entry] = fake.entries();
    expect(entry).toMatchObject({ type, participantId: participant });
    if (type === 'tool_result') expect(entry.variable).toEqual({ OutputValueText: 'x' });
  });

  it('groups a turn: multi-part agent replies share the user turn, an explicit id wins', async () => {
    const { ace } = await setup();
    await ace.startConversation('ses-1', { auth: testAuth('alice', 'TestAgent') });
    const u = ace.ingestCustomerMessage('hi');
    expect(u.interaction_id).toMatch(/^turn-[0-9a-f]{8}$/);
    expect(ace.ingestAgentMessage('one').interaction_id).toBe(u.interaction_id);
    expect(ace.ingestAgentMessage('two').interaction_id).toBe(u.interaction_id);
    const next = ace.ingestCustomerMessage('again', undefined, { interactionId: 'turn-explicit', eventId: 'e-1', metadata: { k: 1 } });
    expect(next).toMatchObject({ interaction_id: 'turn-explicit', event_id: 'e-1' });
    expect(ace.ingestAgentMessage('reply').interaction_id).toBe('turn-explicit');
    await ace.flush();
  });

  it('requires an open conversation', async () => {
    const { ace } = await setup();
    await ace.authenticate({ auth: testAuth('alice', 'TestAgent') });
    expect(() => ace.ingest('ses-x', { role: 'user', content: 'hi' })).toThrow(/is not open/);
    expect(() => ace.ingest(undefined, { role: 'user', content: 'hi' })).toThrow(/conversationId is required/);
  });
});

describe('lifecycle order', () => {
  it('open needs a seed first, and neither runs twice', async () => {
    const { ace } = await setup();
    await ace.authenticate({ auth: testAuth('alice', 'TestAgent') });
    await expect(ace.openConversation('ses-1')).rejects.toThrow(/call getInitialContext\("ses-1"\) before openConversation/);
    await ace.getInitialContext('ses-1');
    await ace.openConversation('ses-1');
    await expect(ace.openConversation('ses-1')).rejects.toThrow(/already open/);
    await expect(ace.getInitialContext('ses-1')).rejects.toThrow(/already open; use getContext/);
    await expect(ace.getContextPack('ses-2', 'ActiveHealthPlanCoverageV2')).rejects.toThrow(/is not open/);
  });
});

describe('context packs', () => {
  it('rejects a pack outside the catalog without a request', async () => {
    const { fake, ace } = await setup();
    await ace.startConversation('ses-1', { auth: testAuth('alice', 'TestAgent') });
    expect(await ace.getContextPack(undefined, 'Nope')).toEqual({
      status: 'invalid_pack',
      conversation_id: 'ses-1',
      context_pack_id: 'Nope',
      valid_pack_ids: ['ActiveHealthPlanCoverageV2'],
      message: "'Nope' is not an available context pack. Valid pack ids: ActiveHealthPlanCoverageV2.",
    });
    expect(posts(fake, '/api/v1/agentic/context')).toHaveLength(0);
  });

  it('an empty catalog rejects every pack; a failed catalog or includePackList=false checks none', async () => {
    const empty = await setup({ packs: [] });
    await empty.ace.startConversation('ses-1', { auth: testAuth('alice', 'TestAgent') });
    expect(await empty.ace.getContextPack(undefined, 'Any')).toMatchObject({ status: 'invalid_pack', valid_pack_ids: [] });
    await stop?.();

    const failing = await setup({ script: (req) => (req.path === '/api/v1/agentic/runtime-context-packs' ? 404 : 200) });
    const seeded = await failing.ace.startConversation('ses-1', { auth: testAuth('alice', 'TestAgent') });
    expect(seeded.pack_catalog_text).toBe('[Available context packs]\n{}');
    expect(await failing.ace.getContextPack(undefined, 'Any')).toMatchObject({ status: 'ok' });

    await failing.ace.authenticate({ auth: testAuth('bob', 'TestAgent') }).catch(() => undefined);
    const opted = await failing.ace.getInitialContext('ses-2', { includePackList: false });
    expect(opted.pack_ids).toEqual([]);
    expect(failing.fake.seen.filter((s) => s.path === '/api/v1/agentic/runtime-context-packs')).toHaveLength(1);
  });

  it('sends JSON-string params with blanks stripped, and answers not_ready on failure', async () => {
    const { fake, ace } = await setup({
      script: (req) => (req.method === 'POST' && req.path === '/api/v1/agentic/context' && req.body?.context_pack ? 500 : 200),
    });
    await ace.startConversation('ses-1', { auth: testAuth('alice', 'TestAgent') });
    const out = await ace.getContextPack(undefined, 'ActiveHealthPlanCoverageV2', { params: '{"planId": "P1", "blank": " "}' });
    expect(out).toMatchObject({ status: 'not_ready', detail: expect.stringMatching(/^request failed: \w+$/) });
    const sent = posts(fake, '/api/v1/agentic/context').filter((s) => s.body?.context_pack);
    // The wire client adds owner_id, as the Python RetrievalClient does.
    expect(sent[0]!.body.params).toEqual({ planId: 'P1', owner_id: 'alice' });
    expect(out).not.toHaveProperty('params');
  }, 60_000);
});

describe('context pack versions and removal (Python get_context_pack parity)', () => {
  const versioned = () => [{ ...PACKS[0]!, version: 3 }];
  const packPosts = (fake: Fake) => posts(fake, '/api/v1/agentic/context').filter((s) => s.body?.context_pack);

  it('pins reads to the catalog version and stamps it on ok', async () => {
    const { fake, ace } = await setup({ packs: versioned() });
    const seed = await ace.startConversation('ses-1', { auth: testAuth('alice', 'TestAgent') });
    expect(seed.pack_catalog).toMatchObject({ ActiveHealthPlanCoverageV2: { version: 3 } });
    const out = await ace.getContextPack(undefined, 'ActiveHealthPlanCoverageV2');
    expect(out).toMatchObject({ status: 'ok', context_pack_version: 3 });
    expect(JSON.stringify(packPosts(fake)[0]!.body)).toContain('3');
    // An older model-supplied version loses to the known one; a newer one wins.
    expect(await ace.getContextPack(undefined, 'ActiveHealthPlanCoverageV2', { contextPackVersion: '1' })).toMatchObject({ context_pack_version: 3 });
    expect(await ace.getContextPack(undefined, 'ActiveHealthPlanCoverageV2', { contextPackVersion: 5 })).toMatchObject({ context_pack_version: 5 });
  });

  it('answers version_expired from the mismatch envelope and pins the next read to the latest version', async () => {
    const mismatch = { userContext: [{ sourceType: 'contextPack', entry: 'name: ActiveHealthPlanCoverageV2\nversion: 4' }] };
    const { ace } = await setup({ packs: versioned(), pack: mismatch });
    await ace.startConversation('ses-1', { auth: testAuth('alice', 'TestAgent') });
    const out = await ace.getContextPack(undefined, 'ActiveHealthPlanCoverageV2');
    expect(out).toMatchObject({ status: 'version_expired', conversation_id: 'ses-1', requested_version: 3, latest_version: 4 });
    expect(String(out.message)).toContain('ace_get_context_pack');
    // The model tool forwards context_pack_version; the client already knows 4, so 4 is sent.
    const retry = await ace.callTool('ace_get_context_pack', { context_pack_id: 'ActiveHealthPlanCoverageV2', context_pack_version: 2 });
    expect(retry).toMatchObject({ status: 'version_expired', requested_version: 4 });
  });

  it('turns a 404 into pack_removed and stops sending that pack', async () => {
    const { fake, ace } = await setup({
      script: (req) => (req.method === 'POST' && req.path === '/api/v1/agentic/context' && req.body?.context_pack ? 404 : 200),
    });
    await ace.startConversation('ses-1', { auth: testAuth('alice', 'TestAgent') });
    expect(await ace.getContextPack(undefined, 'ActiveHealthPlanCoverageV2')).toMatchObject({
      status: 'pack_removed',
      conversation_id: 'ses-1',
      valid_pack_ids: [],
    });
    expect(await ace.getContextPack(undefined, 'ActiveHealthPlanCoverageV2')).toMatchObject({ status: 'pack_removed' });
    expect(packPosts(fake)).toHaveLength(1);
  }, 60_000);

  it('refreshes the catalog past the TTL: dropped packs are pack_removed, republished ones carry a notice', async () => {
    const packs: Array<Record<string, unknown>> = [
      { ...PACKS[0]!, version: 1 },
      { contextPackId: 'Other', description: 'o', version: 1 },
    ];
    const fake = await startFakeBeacon({ context: CONTEXT, packs, pack: {} });
    stop = fake.close;
    const ace = new AgentContextClient({ fetch: fake.fetch, logger: quietLogger, contextPackCatalogTtlMs: 0 });
    await ace.startConversation('ses-1', { auth: testAuth('alice', 'TestAgent') });
    packs.splice(0, 2, { contextPackId: 'Other', description: 'o', version: 2 });
    expect(await ace.getContextPack(undefined, 'ActiveHealthPlanCoverageV2')).toMatchObject({ status: 'pack_removed', valid_pack_ids: ['Other'] });
    const seed = await ace.startConversation('ses-1', { auth: testAuth('alice', 'TestAgent') });
    expect(seed.pack_ids).toEqual(['Other']);
    expect(String(seed.pack_catalog_text)).toContain('Republished (version 1 -> 2)');
  });

  it('rejects a negative or non-finite TTL', () => {
    expect(() => new AgentContextClient({ contextPackCatalogTtlMs: -1 })).toThrow(/contextPackCatalogTtlMs/);
    expect(() => new AgentContextClient({ contextPackCatalogTtlMs: Number.NaN })).toThrow(/contextPackCatalogTtlMs/);
  });
});

describe('getContext', () => {
  it('always hits Beacon, and answers not_ready instead of throwing', async () => {
    const { fake, ace } = await setup({ script: (req) => (fake.seen.length > 6 && req.path === '/api/v1/agentic/context' ? 500 : 200) });
    await ace.startConversation('ses-1', { auth: testAuth('alice', 'TestAgent') });
    expect(await ace.getContext()).toEqual({ status: 'ok', conversation_id: 'ses-1', context: CONTEXT });
    expect(await ace.getContext()).toMatchObject({ status: 'not_ready', detail: expect.stringMatching(/^request failed: /) });
  }, 60_000);
});

describe('model tools', () => {
  it('toolSpecs is the two model tools, a deep copy', async () => {
    const ace = new AgentContextClient();
    const specs = ace.toolSpecs();
    expect(specs.map((s) => s.name)).toEqual(['ace_get_context', 'ace_get_context_pack']);
    specs[0]!.name = 'mutated';
    expect(ace.toolSpecs()[0]!.name).toBe('ace_get_context');
    expect(JSON.stringify(specs)).not.toMatch(/owner_id|agent_id|langgraph|claude/i);
  });

  it('callTool normalizes gateway keys, strips identity keys and validates required args', async () => {
    const { fake, ace } = await setup();
    await ace.startConversation('ses-1', { auth: testAuth('alice', 'TestAgent') });
    const out = await ace.callTool('ace_get_context_pack', { packId: 'ActiveHealthPlanCoverageV2', ownerId: 'mallory', params: { planId: 'P1' } });
    expect(out).toMatchObject({ status: 'ok', conversation_id: 'ses-1', context_pack_id: 'ActiveHealthPlanCoverageV2' });
    const sent = posts(fake, '/api/v1/agentic/context').find((s) => s.body?.context_pack)!;
    expect(sent.body).toMatchObject({ owner_id: 'alice', params: { planId: 'P1' } });
    await expect(ace.callTool('ace_get_context_pack', {})).rejects.toThrow(/missing required argument "context_pack_id"/);
    await expect(ace.callTool('start_conversation')).rejects.toThrow(/unknown model tool/);
  });

  it('the skill ships beside the specs', () => {
    expect(AgentContextClient.toolSkillName()).toBe('ace-mid-turn-tools');
    expect(existsSync(`${AgentContextClient.toolSkillDir()}SKILL.md`)).toBe(true);
  });
});

it('reset drains deliveries and forgets the identity', async () => {
  const { fake, ace } = await setup();
  await ace.startConversation('ses-1', { auth: testAuth('alice', 'TestAgent') });
  ace.ingestCustomerMessage('hi');
  expect(await ace.reset()).toEqual({ ok: true, closed_conversations: ['ses-1'] });
  expect(fake.entries()).toHaveLength(1);
  expect(() => ace.allocateSessionId()).toThrow(/authenticate\(\) first/);
  expect(CONTEXT_PACK_INSTRUCTION).toBeTruthy();
});
