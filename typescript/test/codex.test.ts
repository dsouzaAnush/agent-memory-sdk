// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CodexAdapter, pyJsonDumps, recordsFromTurn } from '../src/codex/index.ts';
import { toAceTimestamp, type AceRecord } from '../src/models.ts';
import { quietLogger, startFakeBeacon, testAuth } from './fake-beacon.ts';

// Pinned mapping (originally generated from a Python implementation).
const FIXTURE: {
  agent_id: string;
  started_at: string;
  cases: Array<{ name: string; prompt: any; events: any[]; session_id?: string; owner_id?: string; records: Array<Record<string, unknown>> }>;
} = JSON.parse(readFileSync(new URL('./fixtures/frameworks/codex_turns.json', import.meta.url), 'utf8'));

/** A record as Python's model_dump(mode="json", exclude_none, exclude_defaults), timestamps normalized. */
function comparable(r: AceRecord | Record<string, unknown>) {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(r)) {
    if (v === undefined || v === null || (k === 'category' && v === 'Message')) continue;
    out[k] = k === 'timestamp' ? toAceTimestamp(v as string) : v;
  }
  return out;
}

describe('conformance: codex_turns.json', () => {
  it.each(FIXTURE.cases)('$name', (c) => {
    const records = recordsFromTurn(c.prompt, c.events, {
      agentId: FIXTURE.agent_id,
      sessionId: c.session_id,
      ownerId: c.owner_id,
      startedAt: new Date(FIXTURE.started_at),
    });
    expect(records.map(comparable)).toEqual(c.records.map(comparable));
  });
});

describe('pyJsonDumps', () => {
  it('matches json.dumps(sort_keys=True)', () => {
    expect(pyJsonDumps({ b: [1, 2.5, null, true], a: 'café "x"\n🚚', c: {} }, { sortKeys: true })).toBe(
      '{"a": "caf\\u00e9 \\"x\\"\\n\\ud83d\\ude9a", "b": [1, 2.5, null, true], "c": {}}',
    );
    expect(pyJsonDumps(1e-7)).toBe('1e-07');
  });
});

describe('CodexAdapter', () => {
  const turn = FIXTURE.cases[0]!;
  const CONTEXT = { userContext: [{ sourceType: 'memory', entry: 'Prefers email' }] };
  let stop: (() => Promise<void>) | undefined;
  afterEach(() => stop?.());

  async function adapter() {
    const fake = await startFakeBeacon({ context: CONTEXT });
    stop = fake.close;
    const ace = new CodexAdapter({ agentId: 'support-bot', fetch: fake.fetch, logger: quietLogger });
    const reads = () => fake.seen.filter((r) => r.method === 'GET' && r.path === '/api/v1/agentic/context');
    return { ace, fake, reads };
  }

  it('ingests a CLI turn under the thread id, once per turn', async () => {
    const { ace, fake } = await adapter();
    const auth = testAuth('alice');
    const records = await ace.ingestTurn(turn.prompt, turn.events, { auth });
    await ace.ingestTurn(turn.prompt, turn.events, { auth }); // the same turn again: delivered once
    await ace.close();
    expect(records[0]).toMatchObject({ event_type: 'user_message', participant_id: 'alice', content: turn.prompt });
    expect(fake.entryPosts()).toHaveLength(1);
    expect(fake.entryPosts()[0]!.path).toContain('01a1a5a5-cdc6-7f13-873d-7443f68e84fe');
    expect(fake.entryPosts()[0]!.headers.owner_id).toBe('alice');
  });

  it('adds context to the first prompt of a conversation only', async () => {
    const { ace } = await adapter();
    const auth = testAuth('alice');
    expect(await ace.promptWithContext('s1', 'hi', { auth })).toMatch(/Prefers email[\s\S]*\n\nhi$/);
    expect(await ace.promptWithContext('s1', 'again', { auth })).toBe('again');
    expect(await ace.promptWithContext('s2', [{ type: 'text', text: 'hi' }], { auth })).toEqual([
      { type: 'text', text: expect.stringContaining('Prefers email') },
      { type: 'text', text: 'hi' },
    ]);
  });

  it('runs a new thread: context before, slot claimed under the reported id, turn ingested', async () => {
    const { ace, fake, reads } = await adapter();
    const auth = testAuth('alice');
    const thread = {
      id: null as string | null,
      run: vi.fn(async () => {
        thread.id = 'th-1';
        return { items: [{ id: 'item_0', type: 'agent_message', text: 'done' }], finalResponse: 'done', usage: null };
      }),
    };
    const result = await ace.run(thread as any, 'hello', { auth });
    expect(result.finalResponse).toBe('done');
    expect((thread.run.mock.calls[0] as unknown[])[0]).toMatch(/Prefers email[\s\S]*hello$/);
    expect(await ace.promptWithContext('th-1', 'next', { auth })).toBe('next');
    await ace.close();
    expect(fake.entryPosts().map((p) => p.path.includes('th-1'))).toEqual([true]);
    expect(fake.entries().map((e: any) => e.type)).toEqual(['user_message', 'agent_response']);
    expect(reads()).toHaveLength(1);
  });

  it('manual mode never reads context', async () => {
    const { ace, reads } = await adapter();
    ace.setContextMode('manual');
    expect(await ace.promptWithContext('s1', 'hi', { auth: testAuth() })).toBe('hi');
    expect(reads()).toHaveLength(0);
  });
});
