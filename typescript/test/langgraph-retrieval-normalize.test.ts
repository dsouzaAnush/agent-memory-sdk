// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import type { BaseMessage } from '@langchain/core/messages';
import {
  EveryTurnPolicy,
  NoFetchPolicy,
  SessionFirstPolicy,
  TimeDecayPolicy,
  TopicShiftPolicy,
  contextToSystemMessage,
  conversationToMessages,
  formatContextBlock,
  resolvePolicy,
} from '../src/langgraph/index.ts';

// Generated from the Python helpers by scripts/build_langgraph_context_fixture.py.
type Payload = Record<string, unknown> | null;
const fixture: {
  format_context_block: Array<{
    name: string;
    payload: Payload;
    options: { header?: string; dedupe?: boolean; rank_urgent?: boolean; urgent_types?: string[] };
    expected: string;
  }>;
  conversation_to_messages: Array<{ name: string; payload: Payload; expected: unknown[] }>;
  context_to_system_message: Array<{ name: string; payload: Payload; expected: { id: string; content: string } | null }>;
  resolve_policy: Array<{ slug: string | null; expected: string }>;
} = JSON.parse(readFileSync(new URL('./fixtures/langgraph_context.json', import.meta.url), 'utf8'));

function messageJson(m: BaseMessage) {
  const out: Record<string, unknown> = { type: m.getType(), content: m.content };
  const calls = (m as { tool_calls?: Array<{ name: string; args: unknown; id?: string }> }).tool_calls;
  if (calls?.length) out.tool_calls = calls.map(({ name, args, id }) => ({ name, args, id }));
  if (m.getType() === 'tool') {
    out.tool_call_id = (m as { tool_call_id?: string }).tool_call_id;
    out.name = m.name;
  }
  return out;
}

describe('conformance: langgraph_context.json', () => {
  it.each(fixture.format_context_block)('formatContextBlock: $name', ({ payload, options, expected }) => {
    const { rank_urgent, urgent_types, ...rest } = options;
    expect(formatContextBlock(payload, { ...rest, rankUrgent: rank_urgent, urgentTypes: urgent_types })).toBe(expected);
  });

  it.each(fixture.conversation_to_messages)('conversationToMessages: $name', ({ payload, expected }) => {
    expect(conversationToMessages(payload).map(messageJson)).toEqual(expected);
  });

  it.each(fixture.context_to_system_message)('contextToSystemMessage: $name', ({ payload, expected }) => {
    const msg = contextToSystemMessage(payload);
    expect(msg ? { id: msg.id, content: msg.content } : null).toEqual(expected);
  });

  it.each(fixture.resolve_policy)('resolvePolicy($slug)', ({ slug, expected }) => {
    expect(resolvePolicy(slug ?? undefined).constructor.name).toBe(expected);
  });
});

describe('policies', () => {
  const base = { sessionId: 's', turnIdx: 1 };

  it('session-first fetches once, every-turn always, no-fetch never', () => {
    expect(new SessionFirstPolicy().shouldFetch(base)).toBe(true);
    expect(new SessionFirstPolicy().shouldFetch({ ...base, lastFetchedAt: new Date() })).toBe(false);
    expect(new EveryTurnPolicy().shouldFetch()).toBe(true);
    expect(new NoFetchPolicy().shouldFetch()).toBe(false);
  });

  it('time-decay re-fetches after the ttl', () => {
    const p = new TimeDecayPolicy(60);
    expect(p.shouldFetch({ ...base, lastFetchedAt: new Date(Date.now() - 30_000) })).toBe(false);
    expect(p.shouldFetch({ ...base, lastFetchedAt: new Date(Date.now() - 61_000) })).toBe(true);
  });

  it('topic-shift compares the user text to the cached summary', async () => {
    const vectors: Record<string, number[]> = { refunds: [1, 0], shipping: [0, 1], 'refund please': [0.9, 0.1] };
    const p = new TopicShiftPolicy((t) => vectors[t]!, 0.7);
    const last = { ...base, lastFetchedAt: new Date(), lastPayload: { summary: 'refunds' } };
    expect(await p.shouldFetch({ ...last, lastUserText: 'refund please' })).toBe(false);
    expect(await p.shouldFetch({ ...last, lastUserText: 'shipping' })).toBe(true);
    expect(await new TopicShiftPolicy().shouldFetch({ ...last, lastUserText: 'shipping' })).toBe(false);
  });

  it('topic-shift treats an embedder failure as no shift', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const p = new TopicShiftPolicy(() => {
      throw new Error('down');
    });
    expect(await p.shouldFetch({ ...base, lastFetchedAt: new Date(), lastUserText: 'x', lastPayload: { summary: 'y' } })).toBe(false);
    warn.mockRestore();
  });

  it('rejects unknown slugs', () => {
    expect(() => resolvePolicy('sometimes')).toThrow(/Unknown context_policy slug 'sometimes'/);
  });
});
