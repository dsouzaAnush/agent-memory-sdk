// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

// Mirrors adapters/elevenlabs/tests/test_adapter.py; both assert the shared
// test/fixtures/frameworks/elevenlabs_transcript.json.
import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ElevenLabsAdapter,
  WebhookVerificationError,
  recordsFromConversation,
  type ElevenLabsAdapterOptions,
} from '../src/elevenlabs/index.ts';
import { toEntries } from '../src/index.ts';
import { quietLogger, startFakeBeacon, testAuth } from './fake-beacon.ts';

const USER = testAuth('u@x.com');

const FIXTURE = JSON.parse(readFileSync(new URL('./fixtures/frameworks/elevenlabs_transcript.json', import.meta.url), 'utf8'));
const DATA = FIXTURE.payload.data;
const CID: string = DATA.conversation_id;
const RAW = JSON.stringify(FIXTURE.payload);
const SECRET = 'wsec_test';

const nowS = () => Math.floor(Date.now() / 1000);
const sign = (body: string, ts = nowS(), secret = SECRET) =>
  `t=${ts},v0=${createHmac('sha256', secret).update(`${ts}.${body}`).digest('hex')}`;

/** What `@elevenlabs/elevenlabs-js` returns: the same object, camelCased. */
function camelize(value: any): any {
  if (Array.isArray(value)) return value.map(camelize);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [k.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase()), camelize(v)]),
    );
  }
  return value;
}

let stop: (() => Promise<void>) | undefined;
afterEach(() => stop?.());

async function setup(opts: Partial<ElevenLabsAdapterOptions> = {}) {
  const fake = await startFakeBeacon();
  stop = fake.close;
  const ace = new ElevenLabsAdapter({ agentId: 'support-bot', fetch: fake.fetch, logger: quietLogger, ...opts });
  return { fake, ace };
}

describe('recordsFromConversation', () => {
  const args = { agentId: FIXTURE.args.agent_id, ownerId: FIXTURE.args.owner_id };

  it('matches the Python mapper (conformance fixture)', () => {
    const records = recordsFromConversation(DATA, args);
    expect(toEntries(records, args.ownerId)).toEqual(FIXTURE.entries);
    expect(records[0]!.metadata).toEqual({ elevenlabs_agent_id: DATA.agent_id });
  });

  it('accepts the camelCase shape the JS client returns', () => {
    expect(toEntries(recordsFromConversation(camelize(DATA), args), args.ownerId)).toEqual(FIXTURE.entries);
  });
});

it('handleWebhook verifies, maps and ingests the call in one entries POST', async () => {
  const { fake, ace } = await setup();
  const records = await ace.handleWebhook(Buffer.from(RAW), sign(RAW), SECRET, { auth: USER });
  await ace.close();

  expect(records).toHaveLength(FIXTURE.entries.length);
  expect(fake.entryPosts()).toHaveLength(1);
  expect(fake.entries()).toEqual(FIXTURE.entries);
  expect(fake.entryPosts()[0]!.headers.owner_id).toBe('u@x.com');
  expect(fake.entryPosts()[0]!.path).toContain(CID);
});

it("speaks for the auth's end user", async () => {
  const { fake, ace } = await setup();
  await ace.handleWebhook(RAW, sign(RAW), SECRET, { auth: testAuth('fallback-user') });
  await ace.close();
  const users = fake.entries().filter((e: any) => e.type === 'user_message');
  expect(new Set(users.map((e: any) => e.participantId))).toEqual(new Set(['fallback-user']));
});

it('ingestConversation pulls through the ElevenLabs client with the same ids as the webhook', async () => {
  const calls: string[] = [];
  const client = {
    conversationalAi: {
      conversations: {
        get: async (id: string) => {
          calls.push(id);
          return camelize(DATA);
        },
      },
    },
  };
  const { fake, ace } = await setup({ client });
  await ace.ingestConversation(CID, { auth: USER });
  await ace.close();
  expect(calls).toEqual([CID]);
  expect(fake.entries()).toEqual(FIXTURE.entries);
});

it('explains how to fix snapshot() without a client', async () => {
  const { ace } = await setup();
  await expect(ace.snapshot(CID)).rejects.toThrow(/@elevenlabs\/elevenlabs-js/);
});

describe('bad signatures', () => {
  it.each([
    ['missing', undefined],
    ['malformed', 'garbage'],
    ['wrong secret', sign(RAW, nowS(), 'wrong')],
    ['stale', sign(RAW, nowS() - 3600)],
    ['tampered body', sign(RAW.replace('order A1', 'order A2'))],
  ])('rejects %s and posts nothing', async (_name, header) => {
    const { fake, ace } = await setup();
    await expect(ace.handleWebhook(RAW, header, SECRET, { auth: USER })).rejects.toThrow(WebhookVerificationError);
    await ace.close();
    expect(fake.seen).toHaveLength(0);
  });
});

it('ignores non-transcript events', async () => {
  const { fake, ace } = await setup();
  const body = JSON.stringify({ type: 'post_call_audio', data: {} });
  expect(await ace.handleWebhook(body, sign(body), SECRET, { auth: USER })).toEqual([]);
  await ace.close();
  expect(fake.seen).toHaveLength(0);
});
