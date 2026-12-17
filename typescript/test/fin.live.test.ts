// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

/**
 * The Fin adapter against a live org. Intercom's side is replayed from
 * test/fixtures/frameworks/fin_conversation.json (signed like Intercom signs
 * it), under a fresh conversation id; everything on the Agent Memory side is
 * real. Setup as in test/live-env.ts; skipped unless SMOKE_LIVE=1.
 */
import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { FinAdapter, sessionIdFor } from '../src/fin/index.ts';
import { ContextClient } from '../src/index.ts';
import { env, liveAuth, liveEnabled } from './live-env.ts';

const FIXTURE = JSON.parse(readFileSync(new URL('./fixtures/frameworks/fin_conversation.json', import.meta.url), 'utf8'));
const SECRET = 'live-test-secret';
const sign = (body: string) => `sha1=${createHmac('sha1', SECRET).update(body).digest('hex')}`;

interface BeaconCall { method: string; path: string; status: number }

it.skipIf(!liveEnabled())('Intercom webhooks land in Agent Memory once each, and the connector reads them back', { timeout: 120_000 }, async () => {
  const agentId = env.BEACON_AGENT_ID!;
  const ownerId = env.BEACON_OWNER_ID!;
  const auth = liveAuth();

  const calls: BeaconCall[] = [];
  const recordingFetch: typeof fetch = async (input, init) => {
    const res = await fetch(input, init);
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.pathname.includes('/api/v1/agentic/')) {
      calls.push({ method: init?.method ?? 'GET', path: url.pathname, status: res.status });
    }
    return res;
  };
  const ace = new FinAdapter({ agentId, fetch: recordingFetch });

  // A fresh conversation: same parts, new conversation id.
  const payload = JSON.parse(JSON.stringify(FIXTURE.payload));
  const conversationId = `live${Date.now()}`;
  payload.data.item.id = conversationId;
  const parts = payload.data.item.conversation_parts.conversation_parts;
  const firstReply = { ...payload, data: { ...payload.data, item: { ...payload.data.item, conversation_parts: { conversation_parts: parts.slice(0, 1) } } } };

  // Customer asks, Fin answers: first webhook. Then the rest of the conversation.
  const raw1 = JSON.stringify(firstReply);
  const raw2 = JSON.stringify(payload);
  const sent1 = await ace.handleWebhook(raw1, sign(raw1), SECRET, { auth });
  const sent2 = await ace.handleWebhook(raw2, sign(raw2), SECRET, { auth });
  const sent3 = await ace.handleWebhook(raw2, sign(raw2), SECRET, { auth }); // Intercom retry
  expect([sent1.length, sent2.length, sent3.length]).toEqual([2, 2, 0]);

  // What Fin's data connector gets for this conversation.
  const recall = await ace.handleConnector({ conversation_id: conversationId, topic: 'delivery updates' }, { auth });
  await ace.close();

  const posts = calls.filter((c) => c.method === 'POST' && c.path.endsWith('/entries'));
  expect(posts.map((p) => p.status).every((s) => s >= 200 && s < 300)).toBe(true);
  expect(posts).toHaveLength(2);
  expect(calls.some((c) => c.path.endsWith('/close'))).toBe(false);
  const read = calls.find((c) => c.method === 'GET' && c.path.endsWith('/context'));
  expect(read?.status).toBe(200);
  expect(recall).not.toHaveProperty('status', 'not_ready');

  // Read the conversation back.
  const client = new ContextClient({ auth });
  const expected = (FIXTURE.entries as Array<{ content: string }>).map((e) => JSON.stringify(e.content).slice(1, -1));
  let text = '';
  for (let i = 0; i < 15; i++) {
    text = JSON.stringify(await client.getConversation(sessionIdFor(conversationId), { ownerId, agentId }));
    if (expected.every((s) => text.includes(s))) break;
    await new Promise((r) => setTimeout(r, 1000));
  }
  expect(expected.filter((s) => !text.includes(s))).toEqual([]);
  expect(text).not.toContain('Internal: VIP');
  console.info(`[fin.live] session ${sessionIdFor(conversationId)}; connector returned ${JSON.stringify(recall).slice(0, 300)}`);
});
