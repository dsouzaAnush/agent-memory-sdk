// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

// Edges the mutation run (npm run mutation) showed no test would catch:
// header and signature parsing, webhook filtering, customer ids, the
// Intercom URL, and timestamps (expected values from the Python adapter).
import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { FinAdapter, itemsFromConversation, verifyConnectorToken } from '../src/fin/index.ts';
import { quietLogger, testAuth } from './fake-beacon.ts';

const SECRET = 'intercom_client_secret';
const hex = (body: string) => createHmac('sha1', SECRET).update(body).digest('hex');

describe('verifyConnectorToken', () => {
  it('accepts only "Bearer <token>" at the start of the header', () => {
    expect(verifyConnectorToken('Bearer tok', 'tok')).toBe(true);
    expect(verifyConnectorToken('bearer   tok', 'tok')).toBe(true);
    expect(verifyConnectorToken('XBearer tok', 'tok')).toBe(false);
    expect(verifyConnectorToken('Basic Bearer tok', 'tok')).toBe(false);
    expect(verifyConnectorToken('Bearertok', 'tok')).toBe(false);
    expect(verifyConnectorToken(null, 'tok')).toBe(false);
    expect(verifyConnectorToken(undefined, '')).toBe(false);
  });
});

describe('FinAdapter.verifySignature', () => {
  const body = '{"topic":"conversation.user.replied"}';
  it('accepts exactly sha1=<lowercase hex>, as the Python adapter does', () => {
    expect(FinAdapter.verifySignature(body, `sha1=${hex(body)}`, SECRET)).toBe(true);
    expect(FinAdapter.verifySignature(body, `  sha1=${hex(body)}\n`, SECRET)).toBe(false);
    expect(FinAdapter.verifySignature(body, `SHA1=${hex(body)}`, SECRET)).toBe(false);
    expect(FinAdapter.verifySignature(body, `sha1=${hex(body).toUpperCase()}`, SECRET)).toBe(false);
    expect(FinAdapter.verifySignature(body, `xsha1=${hex(body)}`, SECRET)).toBe(false);
    expect(FinAdapter.verifySignature(body, `sha1=${hex(body)}00`, SECRET)).toBe(false);
    expect(FinAdapter.verifySignature(body, `sha256=${hex(body)}`, SECRET)).toBe(false);
    expect(FinAdapter.verifySignature(body, hex(body), SECRET)).toBe(false);
    expect(FinAdapter.verifySignature(new TextEncoder().encode(body), `sha1=${hex(body)}`, SECRET)).toBe(true);
    expect(FinAdapter.verifySignature(`${body} `, `sha1=${hex(body)}`, SECRET)).toBe(false);
  });
});

describe('FinAdapter.handleWebhook filtering', () => {
  const fin = new FinAdapter({ agentId: 'fin-bot', logger: quietLogger, fetch: () => Promise.reject(new Error('no network in this test')) });
  const post = (payload: unknown) => {
    const raw = JSON.stringify(payload);
    return fin.handleWebhook(raw, `sha1=${hex(raw)}`, SECRET, { auth: testAuth('cust-1', 'fin-bot') });
  };
  const conversation = { type: 'conversation', id: 'c1', source: { author: { type: 'user' }, body: 'hi' } };

  it('posts nothing for other topics, other item types, or an item without an id', async () => {
    expect(await post({ topic: 'contact.created', data: { item: conversation } })).toBe(0);
    expect(await post({ data: { item: conversation } })).toBe(0);
    expect(await post({ topic: 'conversation.user.replied', data: { item: { ...conversation, type: 'contact' } } })).toBe(0);
    expect(await post({ topic: 'conversation.user.replied', data: { item: { ...conversation, id: null } } })).toBe(0);
    expect(await post({ topic: 'conversation.user.replied', data: {} })).toBe(0);
    expect(await post(null)).toBe(0);
  });
});

describe('FinAdapter.customerId', () => {
  it('is the one contact’s non-empty external_id', () => {
    expect(FinAdapter.customerId({ contacts: { contacts: [{ external_id: 'u1' }] } })).toBe('u1');
    expect(FinAdapter.customerId({ contacts: { contacts: [{ id: 'x', external_id: '' }] } })).toBeUndefined();
    expect(FinAdapter.customerId({ contacts: { contacts: [{ external_id: 'u1' }, { external_id: 'u2' }] } })).toBeUndefined();
    expect(FinAdapter.customerId({ contacts: null })).toBeUndefined();
  });
});

describe('FinAdapter.fetchConversation', () => {
  it('drops trailing slashes from intercomApi, needs a token, and throws on an HTTP error', async () => {
    const urls: string[] = [];
    let status = 200;
    const intercomFetch: typeof fetch = async (url) => {
      urls.push(String(url));
      return new Response('{"id":"c 1"}', { status });
    };
    const fin = new FinAdapter({ agentId: 'fin-bot', logger: quietLogger, intercomApi: 'https://intercom.test//', intercomFetch });
    expect(await fin.fetchConversation('c 1', { accessToken: 'tok' })).toEqual({ id: 'c 1' });
    expect(urls).toEqual(['https://intercom.test/conversations/c%201?display_as=plaintext']);
    await expect(fin.fetchConversation('c1', { accessToken: '' })).rejects.toThrow(/needs accessToken/);
    status = 404;
    await expect(fin.fetchConversation('c1', { accessToken: 'tok' })).rejects.toThrow(/HTTP 404/);
  });
});

describe('itemsFromConversation timestamps', () => {
  it('ignores zero, negative and string times, keeps microseconds, and skips parts without an author type (as Python does)', () => {
    const conversation = {
      id: 'c1',
      created_at: 1795000000.25,
      source: { author: { type: 'user' }, body: 'hi' },
      conversation_parts: {
        conversation_parts: [
          { id: 'p1', part_type: 'comment', author: { type: 'bot' }, body: 'a', created_at: 0 },
          { id: 'p2', part_type: 'comment', author: { type: 'bot' }, body: 'b', created_at: -5 },
          { id: 'p3', part_type: 'comment', author: { type: 'bot' }, body: 'c', created_at: '1795000100' },
          { id: 'p4', part_type: 'comment', author: { type: 'bot' }, body: 'd', created_at: 1795000100.000001 },
          { id: 'p5', part_type: 'comment', author: {}, body: 'e' },
          { id: 'p6', part_type: 'comment', body: 'f' },
        ],
      },
    };
    expect(itemsFromConversation(conversation).map((i) => [i.id, i.timestamp])).toEqual([
      ['source-c1', '2026-11-18T11:06:40.250000+00:00'],
      ['p1', '2026-11-18T11:06:40.250001+00:00'],
      ['p2', '2026-11-18T11:06:40.250002+00:00'],
      ['p3', '2026-11-18T11:06:40.250003+00:00'],
      ['p4', '2026-11-18T11:08:20.000001+00:00'],
    ]);
  });
});
