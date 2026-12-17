// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

// Fin adapter, on generated conversations instead of examples:
// - properties of the conversation → items mapping;
// - a model-based run of webhooks, retries, new replies and restarts against
//   a real FinAdapter and a fake Context Service: each message is posted
//   exactly once, whatever the order;
// - a deterministic simulation of concurrent webhooks with a slow async store.
// Seeds are fixed (test/setup.ts); FC_SEED=<n> explores others.
import * as fc from 'fast-check';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FinAdapter, MemorySavedParts, itemsFromConversation, type SavedParts } from '../src/fin/index.ts';
import { quietLogger, startFakeBeacon, testAuth } from './fake-beacon.ts';

const AGENT = 'fin-bot';
const USER = testAuth('cust-1', AGENT);
const PART_TYPES = ['comment', 'open', 'note', 'assignment', 'close'] as const;
const AUTHORS = ['user', 'lead', 'contact', 'bot', 'admin', 'team'] as const;
const CUSTOMER = new Set(['user', 'lead', 'contact']);
const T0 = 1_795_000_000;

type Part = { id: string; part_type: string; author: { type: string }; body: string; created_at?: number };

const body = fc.oneof(
  fc.constantFrom('', ' ', '<p> </p>', '<br/>'),
  fc.string({ minLength: 1, maxLength: 12 }).map((s) => `<p>${s.replace(/[<>&]/g, '')}x</p>`),
);
const part = (id: string) =>
  fc.record({
    id: fc.constant(id),
    part_type: fc.constantFrom(...PART_TYPES),
    author: fc.record({ type: fc.constantFrom(...AUTHORS) }),
    body,
    created_at: fc.option(fc.integer({ min: T0, max: T0 + 600 }), { nil: undefined }),
  });
const conversation = fc
  .uniqueArray(fc.integer({ min: 1, max: 10_000 }), { maxLength: 12 })
  .chain((ids) => fc.tuple(...ids.map((id) => part(`p${id}`))))
  .chain((parts) =>
    fc.record({
      id: fc.constant('c1'),
      created_at: fc.integer({ min: T0, max: T0 + 600 }),
      source: fc.record({ author: fc.record({ type: fc.constantFrom(...AUTHORS) }), body }),
      conversation_parts: fc.constant({ conversation_parts: parts }),
    }),
  );

/** `2026-…T…[.ffffff]+00:00` as epoch microseconds. */
const micros = (iso: string) => {
  const [, base, fraction = ''] = /^(.{19})(?:\.(\d{6}))?\+00:00$/.exec(iso)!;
  return Date.parse(`${base}Z`) * 1000 + Number(fraction || 0);
};

describe('itemsFromConversation (properties)', () => {
  it('keeps only customer, Fin and (optionally) teammate messages, each once, in strictly increasing time', async () => {
    await fc.assert(
      fc.property(conversation, fc.boolean(), (conv, includeTeammates) => {
        const items = itemsFromConversation(conv, { includeTeammates }) as Array<{ id: string; role: string; timestamp: string; content: string }>;
        const parts = new Map<string, { part_type: string; author: { type: string } }>([
          [`source-${conv.id}`, { part_type: 'comment', author: conv.source.author }],
          ...conv.conversation_parts.conversation_parts.map((p) => [p.id, p] as const),
        ]);
        expect(new Set(items.map((i) => i.id)).size).toBe(items.length);
        for (const item of items) {
          const p = parts.get(item.id)!;
          expect(['comment', 'open']).toContain(p.part_type);
          const allowed = ['user', 'lead', 'contact', 'bot', ...(includeTeammates ? ['admin'] : [])];
          expect(allowed).toContain(p.author.type);
          expect(item.role).toBe(CUSTOMER.has(p.author.type) ? 'user' : 'assistant');
          expect(item.content.trim()).toBe(item.content);
          expect(item.content).not.toBe('');
        }
        const times = items.map((i) => micros(i.timestamp));
        for (let i = 1; i < times.length; i++) expect(times[i]!).toBeGreaterThan(times[i - 1]!);
      }),
    );
  });

  it('without teammates is the with-teammates list minus their replies', async () => {
    await fc.assert(
      fc.property(conversation, (conv) => {
        const ids = (opts: { includeTeammates: boolean }) => itemsFromConversation(conv, opts).map((i) => i.id);
        const all = ids({ includeTeammates: true });
        const some = ids({ includeTeammates: false });
        expect(all.filter((id) => some.includes(id))).toEqual(some);
      }),
    );
  });
});

// ── Model-based: webhooks, retries, replies, restarts ──

interface Model {
  parts: Part[];
  posted: string[];
}
interface Real {
  conv: { id: string; created_at: number; source: { author: { type: string }; body: string }; conversation_parts: { conversation_parts: Part[] } };
  store: SavedParts;
  fin: FinAdapter;
  make: () => FinAdapter;
  entries: () => Array<{ content: string }>;
}

const expectedPosted = (m: Model) =>
  ['source', ...m.parts.filter((p) => ['comment', 'open'].includes(p.part_type) && p.author.type !== 'team').map((p) => p.id)].map((id) => `m-${id}`);

class Reply implements fc.AsyncCommand<Model, Real> {
  constructor(
    readonly partType: string,
    readonly author: string,
  ) {}
  check = () => true;
  async run(m: Model, r: Real) {
    const p: Part = { id: `p${m.parts.length}`, part_type: this.partType, author: { type: this.author }, body: `m-p${m.parts.length}` };
    m.parts.push(p);
    r.conv.conversation_parts.conversation_parts.push(p);
  }
  toString = () => `Reply(${this.partType}, ${this.author})`;
}

class Webhook implements fc.AsyncCommand<Model, Real> {
  check = () => true;
  async run(m: Model, r: Real) {
    const want = expectedPosted(m).filter((c) => !m.posted.includes(c));
    expect(await r.fin.pushConversation(r.conv, { auth: USER })).toBe(want.length);
    m.posted.push(...want);
    // Delivery runs in the background: each message once, in order, across every webhook, retry and restart so far.
    await vi.waitFor(() => expect(r.entries().map((e) => e.content)).toEqual(m.posted), { timeout: 2000, interval: 5 });
  }
  toString = () => 'Webhook';
}

class Restart implements fc.AsyncCommand<Model, Real> {
  check = () => true;
  async run(_m: Model, r: Real) {
    await r.fin.close();
    r.fin = r.make();
  }
  toString = () => 'Restart';
}

describe('FinAdapter (model-based)', () => {
  let stops: Array<() => Promise<void>> = [];
  afterEach(async () => {
    await Promise.all(stops.map((s) => s()));
    stops = [];
  });

  it('posts every message exactly once across webhooks, retries and restarts that share the store', async () => {
    const commands = [
      fc.tuple(fc.constantFrom(...PART_TYPES), fc.constantFrom('user', 'bot', 'admin', 'team')).map(([t, a]) => new Reply(t, a)),
      fc.constant(new Webhook()),
      fc.constant(new Webhook()),
      fc.constant(new Restart()),
    ];
    await fc.assert(
      fc.asyncProperty(fc.commands(commands, { maxCommands: 25 }), async (cmds) => {
        const fake = await startFakeBeacon();
        stops.push(fake.close);
        const store = new MemorySavedParts();
        const make = () => new FinAdapter({ agentId: AGENT, store, fetch: fake.fetch, logger: quietLogger });
        const real: Real = {
          conv: { id: 'c1', created_at: T0, source: { author: { type: 'user' }, body: 'm-source' }, conversation_parts: { conversation_parts: [] } },
          store,
          fin: make(),
          make,
          entries: () => fake.entries(),
        };
        await fc.asyncModelRun(() => ({ model: { parts: [], posted: [] }, real }), cmds);
        await real.fin.close();
      }),
      { numRuns: 40 },
    );
  });
});

// ── Deterministic simulation: concurrent webhooks, slow store ──

/** A store whose every call waits on the scheduler, so fast-check picks the interleaving. */
function scheduledStore(s: fc.Scheduler, inner = new MemorySavedParts()): SavedParts {
  return {
    unsent: (sid, ids) => s.schedule(Promise.resolve(inner.unsent(sid, ids)), 'unsent'),
    add: (sid, ids) => s.schedule(Promise.resolve(inner.add(sid, ids)), 'add'),
  };
}

describe('FinAdapter (simulated concurrency)', () => {
  let stops: Array<() => Promise<void>> = [];
  afterEach(async () => {
    await Promise.all(stops.map((s) => s()));
    stops = [];
  });

  const conv = {
    id: 'c1',
    created_at: T0,
    source: { author: { type: 'user' }, body: 'hello' },
    conversation_parts: { conversation_parts: [{ id: 'p1', part_type: 'comment', author: { type: 'bot' }, body: 'hi there' }] },
  };

  it('one worker posts each message once under any interleaving of concurrent webhooks', async () => {
    await fc.assert(
      fc.asyncProperty(fc.scheduler(), fc.integer({ min: 2, max: 4 }), async (s, n) => {
        const fake = await startFakeBeacon();
        stops.push(fake.close);
        const fin = new FinAdapter({ agentId: AGENT, store: scheduledStore(s), fetch: fake.fetch, logger: quietLogger });
        await s.waitFor(Promise.all(Array.from({ length: n }, () => fin.pushConversation(conv, { auth: USER }))));
        await fin.close();
        expect(fake.entries().map((e: { content: string }) => e.content)).toEqual(['hello', 'hi there']);
      }),
      { numRuns: 30 },
    );
  });

  it('two workers sharing a store can both post the same message (the store has no atomic claim)', async () => {
    // Documents the cross-worker race typescript/formal/fin_store_model.py proves: both
    // workers read `unsent` before either `add`s. A store shared by workers
    // needs its own lock (or an atomic claim), or a duplicate is possible.
    let duplicates = 0;
    const run = fc.assert(
      fc.asyncProperty(fc.scheduler(), async (s) => {
        const fake = await startFakeBeacon();
        stops.push(fake.close);
        const store = scheduledStore(s);
        const workers = [0, 1].map(() => new FinAdapter({ agentId: AGENT, store, fetch: fake.fetch, logger: quietLogger }));
        await s.waitFor(Promise.all(workers.map((w) => w.pushConversation(conv, { auth: testAuth('cust-1', AGENT) }))));
        await Promise.all(workers.map((w) => w.close()));
        const posted = fake.entries().map((e: { content: string }) => e.content);
        if (posted.length > new Set(posted).size) duplicates++;
        expect(posted).toEqual(['hello', 'hi there']);
      }),
      { numRuns: 30 },
    );
    await expect(run).rejects.toThrow(/Property failed/);
    expect(duplicates).toBeGreaterThan(0);
  });
});
