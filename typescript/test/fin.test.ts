// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

// Pinned to test/fixtures/frameworks/fin_conversation.json: an Intercom
// webhook whose conversation mixes Fin, the customer, a teammate, an internal
// note and a system part.
import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import {
  FinAdapter,
  WebhookVerificationError,
  contactExternalId,
  intercomClient,
  recordsFromConversation,
  sessionIdFor,
  toPlainText,
  verifyConnectorToken,
  type FinAdapterOptions,
} from '../src/fin/index.ts';
import { toEntries } from '../src/index.ts';
import { quietLogger, startFakeBeacon, testAuth } from './fake-beacon.ts';

const FIXTURE = JSON.parse(readFileSync(new URL('./fixtures/frameworks/fin_conversation.json', import.meta.url), 'utf8'));
const CONVERSATION = FIXTURE.payload.data.item;
const SID = sessionIdFor(CONVERSATION.id);
const RAW = JSON.stringify(FIXTURE.payload);
const SECRET = 'intercom_client_secret';
const CUSTOMER = FIXTURE.args.owner_id as string;
const USER = testAuth(CUSTOMER, FIXTURE.args.agent_id);

const sign = (body: string, secret = SECRET) => `sha1=${createHmac('sha1', secret).update(body).digest('hex')}`;
const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v));

let stop: (() => Promise<void>) | undefined;
afterEach(() => stop?.());

async function setup(opts: Partial<FinAdapterOptions> = {}, context: Record<string, unknown> = {}) {
  const fake = await startFakeBeacon({ context });
  stop = fake.close;
  const ace = new FinAdapter({ agentId: FIXTURE.args.agent_id, fetch: fake.fetch, logger: quietLogger, ...opts });
  return { fake, ace };
}

describe('recordsFromConversation', () => {
  const args = { agentId: FIXTURE.args.agent_id, ownerId: CUSTOMER };

  it('keeps the customer and Fin, in turns (conformance fixture)', () => {
    const records = recordsFromConversation(CONVERSATION, args);
    expect(toEntries(records, CUSTOMER)).toEqual(FIXTURE.entries);
    expect(records.map((r) => r.event_id)).toEqual([
      'intercom-source-2891047711',
      'intercom-31790000001',
      'intercom-31790000003',
      'intercom-31790000004',
    ]);
    expect(new Set(records.map((r) => r.session_id))).toEqual(new Set([SID]));
    expect(records[0]!.metadata).toEqual({ intercom_conversation_id: CONVERSATION.id });
  });

  it('leaves out teammate replies, internal notes and system parts', () => {
    const text = recordsFromConversation(CONVERSATION, args).map((r) => r.content).join('\n');
    expect(text).not.toContain('Internal: VIP');
    expect(text).not.toContain('Jordan here');
  });

  it('never attributes customer text to the agent without an owner', () => {
    const users = recordsFromConversation(CONVERSATION, { agentId: args.agentId }).filter((r) => r.event_type === 'user_message');
    expect(new Set(users.map((r) => r.participant_id))).toEqual(new Set(['default']));
  });

  it('skips redacted and empty parts', () => {
    const conversation = clone(CONVERSATION);
    conversation.conversation_parts.conversation_parts[0].redacted = true;
    conversation.conversation_parts.conversation_parts[2].body = '<p> </p>';
    const types = recordsFromConversation(conversation, args).map((r) => r.event_type);
    expect(types).toEqual(['user_message', 'agent_response']);
  });
});

describe('toPlainText', () => {
  it.each([
    ['<p>a</p><p>b</p>', 'a\nb'],
    ['line<br>break<br/>again', 'line\nbreak\nagain'],
    ['caf&eacute;? &#233; &#xe9; &amp;lt;', 'caf&eacute;? é é &lt;'],
    ['<b>bold</b> &mdash; &hellip;', 'bold — …'],
    [null, ''],
  ])('%s', (html, text) => expect(toPlainText(html)).toBe(text));
});

it('contactExternalId reads the first contact', () => {
  expect(contactExternalId(CONVERSATION)).toBe(CUSTOMER);
  expect(contactExternalId({ contacts: { contacts: [{ id: 'x' }] } })).toBeUndefined();
});

describe('handleWebhook', () => {
  it('verifies, maps and ingests the conversation in one entries POST', async () => {
    const { fake, ace } = await setup();
    const records = await ace.handleWebhook(Buffer.from(RAW), sign(RAW), SECRET, { auth: USER });
    await ace.close();

    expect(records).toHaveLength(FIXTURE.entries.length);
    expect(fake.entryPosts()).toHaveLength(1);
    expect(fake.entries()).toEqual(FIXTURE.entries);
    expect(fake.entryPosts()[0]!.headers.owner_id).toBe(CUSTOMER);
    expect(fake.entryPosts()[0]!.path).toContain(SID);
  });

  it('takes auth from the conversation when given a function', async () => {
    const { fake, ace } = await setup();
    const seen: string[] = [];
    await ace.handleWebhook(RAW, sign(RAW), SECRET, {
      auth: (conversation) => {
        seen.push(contactExternalId(conversation)!);
        return testAuth(contactExternalId(conversation), FIXTURE.args.agent_id);
      },
    });
    await ace.close();
    expect(seen).toEqual([CUSTOMER]);
    expect(fake.entryPosts()[0]!.headers.owner_id).toBe(CUSTOMER);
  });

  it('skips a conversation the auth function cannot attribute (anonymous visitor)', async () => {
    const { fake, ace } = await setup();
    expect(await ace.handleWebhook(RAW, sign(RAW), SECRET, { auth: () => undefined })).toEqual([]);
    await ace.close();
    expect(fake.seen).toHaveLength(0);
  });

  it('sends each part once as the conversation grows', async () => {
    const { fake, ace } = await setup();
    const first = clone(FIXTURE.payload);
    first.data.item.conversation_parts.conversation_parts = first.data.item.conversation_parts.conversation_parts.slice(0, 1);
    const firstRaw = JSON.stringify(first);
    expect(await ace.handleWebhook(firstRaw, sign(firstRaw), SECRET, { auth: USER })).toHaveLength(2);
    expect(await ace.handleWebhook(RAW, sign(RAW), SECRET, { auth: USER })).toHaveLength(2);
    expect(await ace.handleWebhook(RAW, sign(RAW), SECRET, { auth: USER })).toHaveLength(0);
    await ace.close();
    expect(fake.entryPosts()).toHaveLength(2);
    expect(fake.entries()).toEqual(FIXTURE.entries);
  });

  it('reads the full conversation through the Intercom client when given one', async () => {
    const asked: string[] = [];
    const intercom = {
      getConversation: async (id: string) => {
        asked.push(id);
        return CONVERSATION;
      },
    };
    const { fake, ace } = await setup({ intercom });
    const trimmed = clone(FIXTURE.payload);
    trimmed.data.item.conversation_parts.conversation_parts = [];
    const raw = JSON.stringify(trimmed);
    await ace.handleWebhook(raw, sign(raw), SECRET, { auth: USER });
    await ace.close();
    expect(asked).toEqual([CONVERSATION.id]);
    expect(fake.entries()).toEqual(FIXTURE.entries);
  });

  it.each([
    ['missing', undefined],
    ['malformed', 'sha256=abc'],
    ['wrong secret', sign(RAW, 'wrong')],
    ['tampered body', sign(RAW.replace('AIX-PRONTO-1842?', 'AIX-PRONTO-9999?'))],
  ])('rejects a %s signature and posts nothing', async (_name, header) => {
    const { fake, ace } = await setup();
    await expect(ace.handleWebhook(RAW, header, SECRET, { auth: USER })).rejects.toThrow(WebhookVerificationError);
    await ace.close();
    expect(fake.seen).toHaveLength(0);
  });

  it.each([
    ['a contact event', { topic: 'contact.user.created', data: { item: { type: 'contact', id: '1' } } }],
    ['a ping', { topic: 'ping', data: { item: { type: 'ping' } } }],
  ])('ignores %s', async (_name, payload) => {
    const { fake, ace } = await setup();
    const raw = JSON.stringify(payload);
    expect(await ace.handleWebhook(raw, sign(raw), SECRET, { auth: USER })).toEqual([]);
    await ace.close();
    expect(fake.seen).toHaveLength(0);
  });
});

describe('handleConnector', () => {
  it("answers with the customer's context for the Intercom conversation", async () => {
    const context = { userContext: [{ fact: 'Prefers text updates' }] };
    const { fake, ace } = await setup({}, context);
    const result = await ace.handleConnector({ conversation_id: CONVERSATION.id, topic: 'delivery' }, { auth: USER });
    await ace.close();
    expect(result).toEqual(context);
    const read = fake.seen.find((s) => s.path.endsWith('/context'));
    expect(read?.query).toMatchObject({ conversation_id: SID, owner_id: CUSTOMER, agent_id: FIXTURE.args.agent_id });
  });

  it('answers not_ready without a conversation id and reads nothing', async () => {
    const { fake, ace } = await setup();
    expect(await ace.handleConnector({}, { auth: USER })).toMatchObject({ status: 'not_ready' });
    await ace.close();
    expect(fake.seen).toHaveLength(0);
  });
});

it('verifyConnectorToken compares the bearer token', () => {
  expect(verifyConnectorToken('Bearer s3cret', 's3cret')).toBe(true);
  expect(verifyConnectorToken('s3cret', 's3cret')).toBe(true);
  expect(verifyConnectorToken('Bearer nope', 's3cret')).toBe(false);
  expect(verifyConnectorToken(undefined, 's3cret')).toBe(false);
});

it('intercomClient reads the plaintext conversation with the token and API version', async () => {
  const requests: Array<{ url: string; headers: Record<string, string> }> = [];
  const client = intercomClient({
    token: 'tok',
    fetch: async (url, init) => {
      requests.push({ url: String(url), headers: init?.headers as Record<string, string> });
      return new Response(JSON.stringify(CONVERSATION), { status: 200 });
    },
  });
  expect(await client.getConversation('42')).toEqual(CONVERSATION);
  expect(requests[0]!.url).toBe('https://api.intercom.io/conversations/42?display_as=plaintext');
  expect(requests[0]!.headers).toMatchObject({ Authorization: 'Bearer tok', 'Intercom-Version': '2.11' });

  const failing = intercomClient({ token: 'tok', fetch: async () => new Response('{}', { status: 404 }) });
  await expect(failing.getConversation('42')).rejects.toThrow(/404/);
});
