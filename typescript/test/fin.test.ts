// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

// test/fixtures/fin_adapter.json is generated from the Python FinAdapter
// (scripts/build_fixtures.py); the port must match it. The webhook payload is
// test/fixtures/frameworks/fin_conversation.json: a conversation that mixes
// Fin, the customer, a teammate, an internal note and a system part.
import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import {
  FinAdapter,
  LOOKUP_TOOL,
  MemorySavedParts,
  WebhookVerificationError,
  itemsFromConversation,
  plainText,
  verifyConnectorToken,
  type FinAdapterOptions,
  type SavedParts,
} from '../src/fin/index.ts';
import { toAceTimestamp } from '../src/index.ts';
import { quietLogger, startFakeBeacon, testAuth } from './fake-beacon.ts';

const read = (name: string) => JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8'));
const PY = read('fin_adapter.json') as {
  agent_id: string;
  owner_id: string;
  cases: Array<{ name: string; conversation: Record<string, any> | null; include_teammates: boolean; items: unknown[]; records: unknown[] }>;
  plain_text: Array<{ body: string; text: string }>;
  customer_id: Array<{ conversation: Record<string, any>; customer_id: string | null }>;
  lookups: Array<{ lookup: Record<string, unknown>; answer: Record<string, unknown>; arguments: string; output: string }>;
};
const PAYLOAD = read('frameworks/fin_conversation.json').payload;
const CONVERSATION = PAYLOAD.data.item;
const SID = `intercom-${CONVERSATION.id}`;
const RAW = JSON.stringify(PAYLOAD);
const SECRET = 'intercom_client_secret';
const USER = testAuth(PY.owner_id, PY.agent_id);
// Customer and Fin messages plus the teammate's reply, in the Python adapter's order.
const MESSAGE_IDS = (PY.cases[0]!.items as Array<{ id: string }>).map((i) => i.id);

const sign = (body: string, secret = SECRET) => `sha1=${createHmac('sha1', secret).update(body).digest('hex')}`;
const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v));
const withParts = (n: number) => {
  const c = clone(CONVERSATION);
  c.conversation_parts.conversation_parts = c.conversation_parts.conversation_parts.slice(0, n);
  return c;
};

let stops: Array<() => Promise<void>> = [];
afterEach(async () => {
  await Promise.all(stops.map((stop) => stop()));
  stops = [];
});

async function setup(opts: Partial<FinAdapterOptions> = {}, beacon: Parameters<typeof startFakeBeacon>[0] = {}) {
  const fake = await startFakeBeacon(beacon);
  stops.push(fake.close);
  const fin = new FinAdapter({ agentId: PY.agent_id, fetch: fake.fetch, logger: quietLogger, ...opts });
  return { fake, fin };
}

describe('matches the Python adapter', () => {
  for (const c of PY.cases) {
    it(c.name, () => {
      const conversation = c.conversation ?? CONVERSATION;
      expect(itemsFromConversation(conversation, { includeTeammates: c.include_teammates })).toEqual(c.items);
      const fin = new FinAdapter({ agentId: PY.agent_id, includeTeammates: c.include_teammates, logger: quietLogger });
      const records = fin.snapshot(conversation, { ownerId: PY.owner_id }).map((r) => ({
        category: 'Message',
        content: null,
        participant_id: null,
        variable: null,
        lineage: null,
        ...r,
        timestamp: toAceTimestamp(r.timestamp),
      }));
      expect(records).toEqual(c.records);
    });
  }

  it.each(PY.plain_text.map((c) => [c.body, c.text]))('plainText(%j)', (body, text) => expect(plainText(body)).toBe(text));

  it('customerId: the one contact, else undefined', () => {
    for (const c of PY.customer_id) expect(FinAdapter.customerId(c.conversation)).toBe(c.customer_id ?? undefined);
  });

  it.each(PY.lookups.map((l, i) => [i, l] as const))('lookup %i is saved as the same tool call and result', async (_i, l) => {
    const { fake, fin } = await setup();
    await fin.pushLookup(SID, l.lookup, l.answer, { auth: USER });
    await fin.close();
    const [callEntry, resultEntry] = fake.entries();
    expect(callEntry).toMatchObject({ type: 'tool_call', category: 'Trace', variable: { Name: LOOKUP_TOOL, InputValueText: l.arguments } });
    expect(resultEntry).toMatchObject({ type: 'tool_result', category: 'Trace', variable: { Name: LOOKUP_TOOL, OutputValueText: l.output } });
    expect(fake.entryPosts()[0]!.path).toContain(SID);
  });
});

describe('pushConversation', () => {
  it("posts the customer's and Fin's messages (and the teammate's), never the note", async () => {
    const { fake, fin } = await setup();
    expect(await fin.pushConversation(CONVERSATION, { auth: USER })).toBe(MESSAGE_IDS.length);
    await fin.close();
    expect(fake.entryPosts()).toHaveLength(1);
    expect(fake.entryPosts()[0]!.headers.owner_id).toBe(PY.owner_id);
    const text = fake
      .entries()
      .map((e: { content: string }) => e.content)
      .join('\n');
    expect(text).toContain('Jordan here');
    expect(text).not.toContain('Internal: VIP');
  });

  it('posts each part once as the conversation grows', async () => {
    const { fake, fin } = await setup();
    expect(await fin.pushConversation(withParts(1), { auth: USER })).toBe(2);
    expect(await fin.pushConversation(CONVERSATION, { auth: USER })).toBe(MESSAGE_IDS.length - 2);
    expect(await fin.pushConversation(CONVERSATION, { auth: USER })).toBe(0);
    await fin.close();
    expect(fake.entries()).toHaveLength(MESSAGE_IDS.length);
  });

  it('posts nothing again after a restart that shares the store', async () => {
    const store = new MemorySavedParts();
    const first = await setup({ store });
    expect(await first.fin.pushConversation(CONVERSATION, { auth: USER })).toBe(MESSAGE_IDS.length);
    await first.fin.close();

    // A new process: fresh adapter and connections, the same saved parts.
    const second = await setup({ store });
    expect(await second.fin.pushConversation(CONVERSATION, { auth: testAuth(PY.owner_id, PY.agent_id) })).toBe(0);
    await second.fin.close();
    expect(second.fake.entryPosts()).toHaveLength(0);
  });

  it('takes an async store, and marks parts only after they are posted', async () => {
    const saved = new Map<string, string[]>();
    const calls: string[] = [];
    const store: SavedParts = {
      async unsent(sid, ids) {
        calls.push('unsent');
        return ids.filter((id) => !(saved.get(sid) ?? []).includes(id));
      },
      async add(sid, ids) {
        calls.push('add');
        saved.set(sid, [...(saved.get(sid) ?? []), ...ids]);
      },
    };
    const { fin } = await setup({ store });
    await fin.pushConversation(CONVERSATION, { auth: USER });
    await fin.close();
    expect(calls).toEqual(['unsent', 'add']);
    expect(saved.get(SID)).toEqual(MESSAGE_IDS);
  });

  it('fails fast without auth and saves nothing', async () => {
    const store = new MemorySavedParts();
    const { fin } = await setup({ store });
    await expect(fin.pushConversation(CONVERSATION, {})).rejects.toThrow();
    await fin.close();
    expect(store.unsent(SID, ['31790000001'])).toEqual(['31790000001']);
  });

  it('endSession forgets the saved parts', async () => {
    const store = new MemorySavedParts();
    const { fin } = await setup({ store });
    await fin.pushConversation(CONVERSATION, { auth: USER });
    await fin.endSession(SID);
    await fin.close();
    expect(store.unsent(SID, MESSAGE_IDS)).toEqual(MESSAGE_IDS);
  });
});

describe('handleWebhook', () => {
  it('verifies, reads and posts the conversation', async () => {
    const { fake, fin } = await setup();
    expect(await fin.handleWebhook(Buffer.from(RAW), sign(RAW), SECRET, { auth: USER })).toBe(MESSAGE_IDS.length);
    await fin.close();
    expect(fake.entryPosts()[0]!.path).toContain(SID);
  });

  it('takes auth from the conversation, and skips one it cannot attribute', async () => {
    const { fake, fin } = await setup();
    const seen: Array<string | undefined> = [];
    const auth = (conversation: Record<string, any>) => {
      const id = FinAdapter.customerId(conversation);
      seen.push(id);
      return id ? testAuth(id, PY.agent_id) : undefined;
    };
    expect(await fin.handleWebhook(RAW, sign(RAW), SECRET, { auth })).toBe(MESSAGE_IDS.length);
    const anonymous = clone(PAYLOAD);
    anonymous.data.item.id = '999';
    anonymous.data.item.contacts.contacts = [];
    const raw = JSON.stringify(anonymous);
    expect(await fin.handleWebhook(raw, sign(raw), SECRET, { auth })).toBe(0);
    await fin.close();
    expect(seen).toEqual([PY.owner_id, undefined]);
    expect(fake.entryPosts()).toHaveLength(1);
  });

  it('reads the whole conversation from Intercom with an access token', async () => {
    const requests: Array<{ url: string; headers: Record<string, string> }> = [];
    const intercomFetch: typeof fetch = async (url, init) => {
      requests.push({ url: String(url), headers: init?.headers as Record<string, string> });
      return new Response(JSON.stringify(CONVERSATION), { status: 200 });
    };
    const { fake, fin } = await setup({ intercomFetch });
    const trimmed = clone(PAYLOAD);
    trimmed.data.item.conversation_parts.conversation_parts = [];
    const raw = JSON.stringify(trimmed);
    expect(await fin.handleWebhook(raw, sign(raw), SECRET, { auth: USER, accessToken: 'tok' })).toBe(MESSAGE_IDS.length);
    await fin.close();
    expect(requests).toEqual([
      {
        url: `https://api.intercom.io/conversations/${CONVERSATION.id}?display_as=plaintext`,
        headers: { Authorization: 'Bearer tok', Accept: 'application/json', 'Intercom-Version': '2.14' },
      },
    ]);
    expect(fake.entries()).toHaveLength(MESSAGE_IDS.length);
  });

  it.each([
    ['missing', undefined],
    ['malformed', 'sha256=abc'],
    ['wrong secret', sign(RAW, 'wrong')],
    ['tampered body', sign(RAW.replace('AIX-PRONTO-1842?', 'AIX-PRONTO-9999?'))],
  ])('rejects a %s signature and posts nothing', async (_name, header) => {
    const { fake, fin } = await setup();
    await expect(fin.handleWebhook(RAW, header, SECRET, { auth: USER })).rejects.toThrow(WebhookVerificationError);
    await fin.close();
    expect(fake.seen).toHaveLength(0);
  });

  it.each([
    ['a contact event', { topic: 'contact.user.created', data: { item: { type: 'contact', id: '1' } } }],
    ['a ping', { topic: 'ping', data: { item: { type: 'ping' } } }],
  ])('ignores %s', async (_name, payload) => {
    const { fake, fin } = await setup();
    const raw = JSON.stringify(payload);
    expect(await fin.handleWebhook(raw, sign(raw), SECRET, { auth: USER })).toBe(0);
    await fin.close();
    expect(fake.seen).toHaveLength(0);
  });
});

describe('context (the data connector)', () => {
  it("answers with the customer's memory and saves the lookup", async () => {
    const { fake, fin } = await setup({}, { context: { userContext: [{ sourceType: 'Preference', entry: 'Prefers text updates' }] } });
    const answer = await fin.context(CONVERSATION.id, { auth: USER });
    await fin.close();
    expect(answer).toEqual({ status: 'ok', context: '[Context from prior conversations]\n- [Preference] Prefers text updates' });
    const readCall = fake.seen.find((s) => s.method === 'GET' && s.path.endsWith('/context'));
    expect(readCall?.query).toMatchObject({ conversation_id: SID, owner_id: PY.owner_id, agent_id: PY.agent_id });
    const [lookup, result] = fake.entries();
    expect(lookup).toMatchObject({ type: 'tool_call', variable: { Name: LOOKUP_TOOL, InputValueText: '{}' } });
    expect(JSON.parse(result.variable.OutputValueText)).toEqual(answer);
  });

  it('answers no_context when memory has nothing', async () => {
    const { fin } = await setup({ recordLookups: false });
    expect(await fin.context(CONVERSATION.id, { auth: USER })).toEqual({ status: 'no_context' });
    await fin.close();
  });

  it('answers with a named pack, binding the params given', async () => {
    const pack = { orders: [{ id: 12 }] };
    const { fake, fin } = await setup({ recordLookups: false }, { pack });
    const answer = await fin.context(CONVERSATION.id, { auth: USER, contextPack: 'orders', params: { region: 'EU' } });
    await fin.close();
    expect(answer).toEqual({ status: 'ok', context: pack });
    const post = fake.seen.find((s) => s.method === 'POST' && s.path.endsWith('/context'));
    expect(post?.body).toMatchObject({ context_pack: 'orders', params: { region: 'EU' } });
    expect(fake.entryPosts()).toHaveLength(0);
  });

  it('still answers when saving the lookup fails', async () => {
    // 400: not retried, so close() does not wait out a retry backoff.
    const { fake, fin } = await setup({}, (req) => (req.path.endsWith('/entries') ? 400 : 200));
    expect(await fin.context(CONVERSATION.id, { auth: USER })).toEqual({ status: 'no_context' });
    await fin.close();
    expect(fake.entryPosts()).toHaveLength(1);
  });

  it('needs a conversation id', async () => {
    const { fin } = await setup();
    await expect(fin.context('', { auth: USER })).rejects.toThrow(/conversation id/);
    await fin.close();
  });
});

it('verifyConnectorToken compares the bearer token', () => {
  expect(verifyConnectorToken('Bearer s3cret', 's3cret')).toBe(true);
  expect(verifyConnectorToken('s3cret', 's3cret')).toBe(true);
  expect(verifyConnectorToken('Bearer nope', 's3cret')).toBe(false);
  expect(verifyConnectorToken(undefined, 's3cret')).toBe(false);
  expect(verifyConnectorToken('', '')).toBe(false);
});
