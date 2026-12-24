// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

import type { BetaManagedAgentsSessionEvent, EventListParams, EventSendParams } from '@anthropic-ai/sdk/resources/beta/sessions/events';
import { readFileSync } from 'node:fs';
import { afterEach, expect, it } from 'vitest';
import { ClaudeManagedAgentsAdapter, recordsFromEvents, type ManagedAgentsClient } from '../src/claude-managed-agents/index.ts';
import { toEntries } from '../src/index.ts';
import { quietLogger, startFakeBeacon, testAuth } from './fake-beacon.ts';

const ALICE = testAuth('alice');

const FIXTURE = JSON.parse(readFileSync(new URL('./fixtures/frameworks/managed_agents_events.json', import.meta.url), 'utf8'));

const at = (s: number) => new Date(Date.UTC(2026, 0, 1, 12, 0, s)).toISOString();
const text = (value: string) => [{ type: 'text' as const, text: value }];

const firstTurn = (): BetaManagedAgentsSessionEvent[] => [
  { id: 'sevt_u1', type: 'user.message', content: text('What tier am I?'), processed_at: at(0) },
  { id: 'sevt_th', type: 'agent.thinking', processed_at: at(1) },
  { id: 'sevt_c1', type: 'agent.custom_tool_use', name: 'recall_customer_context', input: { topic: 'tier', query: '' }, processed_at: at(2) },
  { id: 'sevt_r1', type: 'user.custom_tool_result', custom_tool_use_id: 'sevt_c1', content: text('{"userContext":[]}'), processed_at: at(3) },
  { id: 'sevt_m1', type: 'agent.mcp_tool_use', name: 'lookup_order', mcp_server_name: 'crm', input: { order_id: 'A1' }, processed_at: at(4) },
  { id: 'sevt_m2', type: 'agent.mcp_tool_result', mcp_tool_use_id: 'sevt_m1', content: text('shipped'), processed_at: at(5) },
  { id: 'sevt_a1', type: 'agent.message', content: text("You're Gold tier."), processed_at: at(6) },
  { id: 'sevt_i1', type: 'session.status_idle', stop_reason: { type: 'end_turn' }, stop_details: null, processed_at: at(7) },
];

const secondTurn = (): BetaManagedAgentsSessionEvent[] => [
  { id: 'sevt_u2', type: 'user.message', content: text('Run it'), processed_at: at(10) },
  { id: 'sevt_t1', type: 'agent.tool_use', name: 'bash', input: { command: 'ls' }, processed_at: at(11) },
  { id: 'sevt_t2', type: 'agent.tool_result', tool_use_id: 'sevt_t1', content: text('a.txt'), processed_at: at(12) },
];

function fakeClient(events: BetaManagedAgentsSessionEvent[]) {
  const listCalls: Array<EventListParams | undefined> = [];
  const sent: Array<[string, EventSendParams]> = [];
  const client: ManagedAgentsClient = {
    beta: {
      sessions: {
        events: {
          async *list(_sessionId, params) {
            listCalls.push(params);
            const since = params?.['created_at[gte]'];
            for (const event of events) if (!since || Date.parse(event.processed_at!) >= Date.parse(since)) yield event;
          },
          send: async (sessionId, params) => void sent.push([sessionId, params]),
        },
      },
      webhooks: { unwrap: (body) => JSON.parse(body) },
    },
  };
  return { client, events, listCalls, sent };
}

let stop: (() => Promise<void>) | undefined;
afterEach(() => stop?.());

async function setup(
  events: BetaManagedAgentsSessionEvent[] = [],
  beacon: { context?: Record<string, unknown>; pack?: Record<string, unknown>; packs?: Record<string, unknown>[] } = {},
) {
  const fake = await startFakeBeacon(beacon);
  stop = fake.close;
  const double = fakeClient(events);
  const ace = new ClaudeManagedAgentsAdapter({ agentId: 'support-bot', fetch: fake.fetch, logger: quietLogger, client: double.client });
  return { fake, ace, ...double };
}

it('maps a session to records, one interaction per user message', () => {
  const records = recordsFromEvents([...firstTurn(), ...secondTurn()], {
    sessionId: 'sesn_1',
    agentId: 'support-bot',
    ownerParticipantId: 'alice',
    agentParticipantId: 'support-bot',
  });
  expect(records.map((r) => [r.event_type, r.event_id, r.interaction_id])).toEqual([
    ['user_message', 'sevt_u1', 'sevt_u1'],
    ['tool_call', 'sevt_c1', 'sevt_u1'],
    ['tool_result', 'sevt_r1', 'sevt_u1'],
    ['tool_call', 'sevt_m1', 'sevt_u1'],
    ['tool_result', 'sevt_m2', 'sevt_u1'],
    ['agent_response', 'sevt_a1', 'sevt_u1'],
    ['user_message', 'sevt_u2', 'sevt_u2'],
    ['tool_call', 'sevt_t1', 'sevt_u2'],
    ['tool_result', 'sevt_t2', 'sevt_u2'],
  ]);
  expect(records[0]!.participant_id).toBe('alice');
  expect(records[5]!.participant_id).toBe('support-bot');
  expect(records[1]!.variable).toEqual({ Name: 'recall_customer_context', InputValueText: '{"topic":"tier","query":""}' });
  expect(records[4]!.variable).toEqual({ Name: 'lookup_order', OutputValueText: 'shipped' });
  expect(records.slice(0, 3).map((r) => (r.timestamp as Date).toISOString())).toEqual([at(0), at(2), at(3)]);
});

it('maps every event type to the fixture', () => {
  const a = FIXTURE.args;
  const records = recordsFromEvents(FIXTURE.events, {
    sessionId: a.session_id,
    agentId: a.agent_id,
    ownerParticipantId: a.owner_participant_id,
    agentParticipantId: a.agent_participant_id,
    now: new Date(a.now),
  });
  // Byte for byte, key order included.
  expect(JSON.stringify(toEntries(records, a.owner_participant_id))).toBe(JSON.stringify(FIXTURE.entries));
});

it('takes an outcome as the request and subagent exchanges as tool traces (SDK event types)', () => {
  const events: BetaManagedAgentsSessionEvent[] = [
    {
      id: 'o1',
      type: 'user.define_outcome',
      outcome_id: 'outc_1',
      description: 'Summarize refunds.',
      rubric: { type: 'text', content: 'Short.' },
      max_iterations: null,
      processed_at: at(0),
    },
    {
      id: 's1',
      type: 'agent.thread_message_sent',
      to_session_thread_id: 'sthr_1',
      to_agent_name: 'researcher',
      content: text('Find it.'),
      processed_at: at(1),
    },
    { id: 'x1', type: 'agent.custom_tool_use', name: 'lookup', input: {}, session_thread_id: 'sthr_1', processed_at: at(2) },
    {
      id: 'r1',
      type: 'agent.thread_message_received',
      from_session_thread_id: 'sthr_1',
      from_agent_name: 'researcher',
      content: text('30 days.'),
      processed_at: at(3),
    },
  ];
  const records = recordsFromEvents(events, { sessionId: 's', agentId: 'bot', ownerParticipantId: 'o', agentParticipantId: 'bot' });
  expect(records.map((r) => [r.event_id, r.event_type, r.interaction_id, r.content ?? r.variable])).toEqual([
    ['o1', 'user_message', 'o1', 'Summarize refunds.'],
    ['s1', 'tool_call', 'o1', { Name: 'researcher', InputValueText: 'Find it.' }],
    ['r1', 'tool_result', 'o1', { Name: 'researcher', OutputValueText: '30 days.' }],
  ]);
});

it('stamps queued messages with fetch time and never goes backwards', () => {
  const now = new Date(at(100));
  const records = recordsFromEvents(
    [
      { id: 'a', type: 'agent.message', content: text('Hi'), processed_at: at(5) },
      { id: 'q', type: 'user.message', content: text('Queued'), processed_at: null },
      { id: 'b', type: 'agent.message', content: text('Late'), processed_at: at(1) },
    ],
    { sessionId: 's', agentId: 'bot', ownerParticipantId: 'o', agentParticipantId: 'bot', now },
  );
  expect(records.map((r) => (r.timestamp as Date).toISOString())).toEqual([at(5), at(100), at(100)]);
  expect(records[0]!.interaction_id).toBe('s');
});

it('ingestSession sends only events newer than the last ingest', async () => {
  const { fake, ace, events, listCalls } = await setup(firstTurn());
  expect(await ace.ingestSession('sesn_1', { auth: ALICE })).toHaveLength(6);
  expect(await ace.ingestSession('sesn_1', { auth: ALICE })).toHaveLength(0);
  events.push(...secondTurn().slice(0, 2));
  await ace.ingestSession('sesn_1', { auth: ALICE });
  events.push(secondTurn()[2]!);
  const [result] = await ace.ingestSession('sesn_1', { auth: ALICE });
  await ace.close();

  expect(listCalls[1]).toEqual({ order: 'asc', limit: 100, 'created_at[gte]': at(7) });
  // A batch that starts mid-turn keeps the call's name and the turn's interaction.
  expect(result).toMatchObject({ interaction_id: 'sevt_u2', variable: { Name: 'bash', OutputValueText: 'a.txt' } });
  const posts = fake.entryPosts();
  expect(posts).toHaveLength(3);
  expect(posts[1]!.body.entries.map((e: any) => e.type)).toEqual(['user_message', 'tool_call']);
  expect(posts[1]!.body.entries.some((e: any) => 'id' in e)).toBe(false); // Beacon assigns entry ids
  expect(posts[0]!.headers.owner_id).toBe('alice');
});

it('answers our custom tool calls and ignores everything else', async () => {
  const context = { userContext: [{ sourceType: 'ProfileFact', entry: 'Gold tier' }] };
  const { fake, ace, sent } = await setup([], { context });
  const [, , call, , mcpCall] = firstTurn();

  expect(await ace.answerToolUse('sesn_1', call!, { auth: ALICE })).toBe(true);
  expect(await ace.answerToolUse('sesn_1', mcpCall!, { auth: ALICE })).toBe(false);
  expect(sent).toHaveLength(1);
  const [sessionId, { events }] = sent[0]!;
  expect(sessionId).toBe('sesn_1');
  expect(events[0]).toMatchObject({ type: 'user.custom_tool_result', custom_tool_use_id: 'sevt_c1', is_error: false });
  expect(JSON.parse((events[0] as any).content[0].text)).toEqual(context);
  expect(fake.seen.find((s) => s.path === '/api/v1/agentic/context')!.query.owner_id).toBe('alice');
});

it('offers the context-pack tool by default, as the official adapters do', async () => {
  const { ace, sent } = await setup([], { pack: { rules: ['30 days'] } });
  expect(ace.toolDefinitions().map((t) => t.name)).toEqual(['recall_customer_context', 'get_context_pack']);
  expect(ace.toolDefinitions({ contextPackTool: false }).map((t) => t.name)).toEqual(['recall_customer_context']);
  const packs = { validPackIds: ['PlanRules'] };
  expect(ace.toolDefinitions(packs)[1]).toMatchObject({ type: 'custom', name: 'get_context_pack' });

  const call = {
    id: 'sevt_p',
    type: 'agent.custom_tool_use',
    name: 'get_context_pack',
    input: { context_pack_id: 'PlanRules', params: '{}' },
    processed_at: at(0),
  };
  await ace.answerToolUse('sesn_1', call, { auth: ALICE, contextPacks: packs });
  await ace.answerToolUse('sesn_1', call, { auth: ALICE });
  const [ok, unpinned] = sent.map(([, p]) => JSON.parse((p.events[0] as any).content[0].text));
  expect(ok).toEqual({ status: 'ok', context_pack_id: 'PlanRules', context: { rules: ['30 days'] } });
  // The server's catalog has loaded and lists no packs: it is authoritative.
  expect(unpinned.status).toBe('invalid_pack');
});

it('loads the server catalog before a pack call, so the default tool needs no ids', async () => {
  const { fake, ace, sent } = await setup([], {
    pack: { rules: ['30 days'] },
    packs: [{ contextPackId: 'PlanRules', description: 'Plan rules', dataNeeds: [] }],
  });
  const call = {
    id: 'sevt_p',
    type: 'agent.custom_tool_use',
    name: 'get_context_pack',
    input: { context_pack_id: 'PlanRules', params: '{}' },
    processed_at: at(0),
  };
  await ace.answerToolUse('sesn_1', call, { auth: ALICE });
  await ace.answerToolUse('sesn_1', call, { auth: ALICE });
  const results = sent.map(([, p]) => JSON.parse((p.events[0] as any).content[0].text));
  expect(results.map((r) => r.status)).toEqual(['ok', 'ok']);
  // One catalog read for the session, not one per call.
  expect(fake.seen.filter((s) => s.path === '/api/v1/agentic/runtime-context-packs')).toHaveLength(1);
});

it('ingests the session an idle webhook reports', async () => {
  const { fake, ace } = await setup(firstTurn());
  const body = JSON.stringify({
    id: 'wevt_1',
    created_at: at(8),
    type: 'event',
    data: { type: 'session.status_idled', id: 'sesn_1', organization_id: 'o', workspace_id: 'w' },
  });
  expect(await ace.handleWebhook(body.replace('session.status_idled', 'session.created'), {}, { auth: () => ALICE })).toBeUndefined();
  expect(await ace.handleWebhook(body, { 'webhook-id': 'x' }, { auth: () => ALICE })).toBe('sesn_1');
  await ace.close();
  expect(fake.entries()).toHaveLength(6);
  expect(fake.entryPosts()[0]!.headers.owner_id).toBe('alice');
});

it('ingests on thread-idle and terminated webhooks, then forgets a terminated session', async () => {
  const { fake, ace, events } = await setup(firstTurn());
  const webhook = (type: string, extra: Record<string, string> = {}) =>
    JSON.stringify({ id: 'wevt_1', created_at: at(8), type: 'event', data: { type, id: 'sesn_1', organization_id: 'o', workspace_id: 'w', ...extra } });

  expect(await ace.handleWebhook(webhook('session.thread_idled', { session_thread_id: 'sthr_1' }), {}, { auth: () => ALICE })).toBe('sesn_1');
  events.push(...secondTurn());
  expect(await ace.handleWebhook(webhook('session.status_terminated'), {}, { auth: () => ALICE })).toBe('sesn_1');
  await ace.close();

  expect(fake.entryPosts().map((p) => p.body.entries.length)).toEqual([6, 3]);
  expect((ace as any).sessions.size).toBe(0);
});

it('snapshot reads the whole session', async () => {
  const { ace } = await setup(firstTurn());
  const records = await ace.snapshot('sesn_1', 'bob');
  expect(records).toHaveLength(6);
  expect(records[0]!.participant_id).toBe('bob');
});
