// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

// Port of tests/test_lineage.py (the event model and wire mapping), plus
// AgentContextClient.ingestLineage on the fake Beacon.
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AgentContextClient,
  LINEAGE_ATTRIBUTE_KEY,
  SessionManager,
  lineageEntryId,
  lineageEvent,
  toEntries,
  type AceRecord,
  type LineageEvent,
} from '../src/index.ts';
import { quietLogger, startFakeBeacon, testAuth } from './fake-beacon.ts';

const coverage = () =>
  lineageEvent({
    kind: 'coverage',
    boundary: 'sdk',
    configDigest: 'a'.repeat(64),
    runId: 'a'.repeat(32),
    requestId: 'b'.repeat(32),
    attemptId: 'c'.repeat(32),
    complete: false,
    lostCount: 0,
  });

const record = (event: LineageEvent | null, overrides: Partial<AceRecord> = {}): AceRecord => ({
  event_id: 'legacy-adapter-fallback',
  session_id: 'session',
  agent_id: 'agent',
  category: 'Trace',
  interaction_id: 'turn',
  event_type: 'context_lineage',
  timestamp: new Date(),
  lineage: event,
  ...overrides,
});

let stop: (() => Promise<void>) | undefined;
afterEach(() => stop?.());

describe('lineage event', () => {
  it('defaults like Python and serializes with sorted keys', () => {
    const event = coverage();
    expect(event).toMatchObject({ schema: 'ace-context-lineage.v1', revision: 1, state: 'observed', units: [], citations: [] });
    expect(event.eventId).toMatch(/^[a-f0-9]{32}$/);
    expect(lineageEntryId(event)).toBe(`ace-ln-${event.eventId}-r1`);
    expect(Object.isFrozen(event)).toBe(true);
  });

  it.each([
    [{ boundary: 'client_request' }, /boundary mismatch/],
    [
      {
        kind: 'assembly',
        boundary: 'assembly_response',
        lostCount: undefined,
        units: [{ unitId: 'a'.repeat(64), contentDigest: 'b'.repeat(64), path: '/items/0', disposition: 'admitted' }],
      },
      /disposition mismatch/,
    ],
    [{ citations: [{ referenceDigest: 'a'.repeat(64), state: 'malformed' }] }, /evidence kind mismatch/],
    [{ state: 'deleted' }, /tombstone/],
    [{ runId: 'nothex' }, /runId/],
    [{ revision: 0 }, /revision/],
    [{ extra: 1 }, /unknown lineage event field/],
  ])('rejects what Python rejects: %j', (overrides, error) => {
    const base = {
      kind: 'coverage',
      boundary: 'sdk',
      configDigest: 'a'.repeat(64),
      runId: 'a'.repeat(32),
      requestId: 'b'.repeat(32),
      attemptId: 'c'.repeat(32),
      lostCount: 0,
    };
    expect(() => lineageEvent({ ...base, ...overrides } as never)).toThrow(error);
  });

  it('rejects duplicate units', () => {
    const unit = { unitId: 'a'.repeat(64), contentDigest: 'b'.repeat(64), path: '/items/0', disposition: 'returned' } as const;
    expect(() =>
      lineageEvent({
        kind: 'assembly',
        boundary: 'assembly_response',
        configDigest: 'a'.repeat(64),
        runId: 'a'.repeat(32),
        requestId: 'b'.repeat(32),
        attemptId: 'c'.repeat(32),
        units: [unit, unit],
      }),
    ).toThrow(/duplicate lineage unit/);
  });
});

describe('wire mapping', () => {
  it('AttributeText keeps existing values byte for byte, and the retry identity is stable', () => {
    const old = '{"test_probe":{"precise":0.1234567890123456789,"items":[null,true,1]}}';
    const r = record(coverage(), { variable: { AttributeText: old, Name: 'trace' }, metadata: { internal: 'never-export-this' } });
    const [first] = toEntries([r], 'owner');
    const [second] = toEntries([r], 'owner');
    expect(first).toEqual(second);
    expect(first!.id).toBe(lineageEntryId(r.lineage!));
    const text = String(first!.variable!.AttributeText);
    expect(text).toContain('0.1234567890123456789');
    const attrs = JSON.parse(text);
    expect(attrs.test_probe.items).toEqual([null, true, 1]);
    expect(attrs[LINEAGE_ATTRIBUTE_KEY]).toMatchObject({ complete: false, lostCount: 0, eventId: r.lineage!.eventId });
    expect(JSON.stringify(first)).not.toContain('never-export-this');
    expect(toEntries([record(coverage())], 'owner')[0]!.id).not.toBe(first!.id);
    expect(toEntries([record(null)], 'owner')[0]).not.toHaveProperty('id');
  });

  it('the envelope matches Python byte for byte', () => {
    const event = lineageEvent({ ...coverage(), eventId: 'd'.repeat(32) });
    const [entry] = toEntries([record(event)], 'owner');
    expect(entry!.variable!.AttributeText).toBe(
      '{"ace.context_lineage":{"attemptId":"' +
        'c'.repeat(32) +
        '","boundary":"sdk","citations":[],"complete":false,"configDigest":"' +
        'a'.repeat(64) +
        '","eventId":"' +
        'd'.repeat(32) +
        '","kind":"coverage","lostCount":0,"requestId":"' +
        'b'.repeat(32) +
        '","revision":1,"runId":"' +
        'a'.repeat(32) +
        '","schema":"ace-context-lineage.v1","state":"observed","units":[]}}',
    );
  });

  it.each(['[]', '{"x":NaN}', '{"x":0,"x":1}', '{"ace.context_lineage":null}', 'invalid', ' '.repeat(8193)])(
    'refuses ambiguous or occupied AttributeText: %j',
    (existing) => {
      const manager = new SessionManager({ client: { addEntries: vi.fn() } as never, agentId: 'agent', ownerId: 'owner' });
      expect(() => manager.ingest([record(coverage(), { variable: { AttributeText: existing } })])).toThrow();
    },
  );

  it('scope and carrier fail before the network', () => {
    const client = { addEntries: vi.fn() };
    const manager = new SessionManager({ client: client as never, agentId: 'agent', ownerId: 'owner' });
    expect(() => manager.ingest([record(coverage(), { agent_id: 'other' })])).toThrow(/bound agent and session/);
    expect(manager.sessionId).toBeUndefined();
    expect(() => manager.ingest([record(coverage(), { category: 'Message' })])).toThrow(/requires a Trace/);
    expect(client.addEntries).not.toHaveBeenCalled();
  });
});

describe('AgentContextClient.ingestLineage', () => {
  it('sends a context_lineage Trace with the revision id and returns it', async () => {
    const fake = await startFakeBeacon({ context: {}, packs: [] });
    stop = fake.close;
    const ace = new AgentContextClient({ fetch: fake.fetch, logger: quietLogger });
    expect(() => ace.ingestLineage(coverage(), { interactionId: 't', observedAt: new Date() })).toThrow(/authenticate\(\) first/);
    await ace.startConversation('ses-1', { auth: testAuth('alice', 'TestAgent') });
    const event = coverage();
    expect(() => ace.ingestLineage(event, { interactionId: 't', observedAt: '2026-12-24T05:00:00' })).toThrow(/timezone/);
    const id = ace.ingestLineage(event, { interactionId: 'turn-1', observedAt: '2026-12-24T05:00:00+00:00' });
    expect(id).toBe(`ace-ln-${event.eventId}-r1`);
    await ace.flush();
    const [entry] = fake.entries();
    expect(entry).toMatchObject({
      id,
      type: 'context_lineage',
      category: 'Trace',
      participantId: 'TestAgent',
      interactionId: 'turn-1',
      timestamp: '2026-12-24T05:00:00.000Z',
      variable: { Name: 'ACEContextLineage' },
    });
    expect(JSON.parse(entry.variable.AttributeText)[LINEAGE_ATTRIBUTE_KEY].eventId).toBe(event.eventId);
  });

  it('needs an open conversation', async () => {
    const fake = await startFakeBeacon({ context: {}, packs: [] });
    stop = fake.close;
    const ace = new AgentContextClient({ fetch: fake.fetch, logger: quietLogger });
    await ace.authenticate({ auth: testAuth('alice', 'TestAgent') });
    expect(() => ace.ingestLineage(coverage(), { interactionId: 't', observedAt: new Date(), conversationId: 'ses-9' })).toThrow(/open a conversation/);
  });
});
