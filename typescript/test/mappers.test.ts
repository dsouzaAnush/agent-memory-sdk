// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

// The framework mappers behind the TypeScript-only adapters, pinned to
// test/fixtures/frameworks/*.json: Responses items, chat messages in every
// provider format, and OpenTelemetry GenAI spans.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { toEntries } from '../src/index.ts';

describe('Responses items -> entries conformance', () => {
  const fixture = JSON.parse(readFileSync(new URL('./fixtures/frameworks/response_items.json', import.meta.url), 'utf8'));
  it('matches the pinned mapping', async () => {
    const { recordsFromResponseItems } = await import('../src/mappers/responses-items.ts');
    const a = fixture.args;
    const records = recordsFromResponseItems(fixture.items, {
      sessionId: a.session_id,
      agentId: a.agent_id,
      ownerParticipantId: a.owner_participant_id,
      agentParticipantId: a.agent_participant_id,
      interactionId: a.interaction_id,
      timestamp: new Date(a.timestamp),
      idPrefix: a.id_prefix,
    });
    expect(toEntries(records, a.owner_participant_id)).toEqual(fixture.entries);
  });
});

describe('Chat messages -> entries conformance', async () => {
  const { FORMATS, detectFormat, recordsFromMessages } = await import('../src/mappers/messages.ts');
  const fixture = JSON.parse(readFileSync(new URL('./fixtures/frameworks/messages.json', import.meta.url), 'utf8'));
  const cases: Array<{ name: string; format: (typeof FORMATS)[number]; args?: Record<string, unknown>; messages: object[]; entries: unknown[] }> =
    fixture.cases;
  const context = (args: Record<string, any>) => ({
    sessionId: args.session_id,
    agentId: args.agent_id,
    ownerParticipantId: args.owner_participant_id,
    agentParticipantId: args.agent_participant_id,
    interactionId: args.interaction_id,
    timestamp: new Date(args.timestamp),
    idPrefix: args.id_prefix,
    offset: args.offset,
  });

  it.each(cases)('$name with its explicit format', ({ format, args, messages, entries }) => {
    const merged = { ...fixture.args, ...args };
    const records = recordsFromMessages(messages, context(merged), format);
    // Byte for byte, key order included: the wire bodies must be identical.
    expect(JSON.stringify(toEntries(records, merged.owner_participant_id))).toBe(JSON.stringify(entries));
  });

  it.each(cases)('$name with auto-detection', ({ format, args, messages, entries }) => {
    expect(detectFormat(messages)).toBe(format);
    const merged = { ...fixture.args, ...args };
    const records = recordsFromMessages(messages, context(merged));
    expect(JSON.stringify(toEntries(records, merged.owner_participant_id))).toBe(JSON.stringify(entries));
  });

  it('covers every format', () => {
    expect(new Set(cases.map((c) => c.format))).toEqual(new Set(FORMATS));
  });
});

describe('OpenTelemetry spans -> entries conformance', async () => {
  const { conversationsFromSpans, derivedId, normalizeSpans } = await import('../src/mappers/otel.ts');
  const fixture = JSON.parse(readFileSync(new URL('./fixtures/frameworks/otel_spans.json', import.meta.url), 'utf8'));
  const cases: Array<{ name: string; spans: object; conversations: unknown[] }> = fixture.cases;
  const entries = (spans: object | string) =>
    conversationsFromSpans(spans, { agentId: fixture.args.agent_id, ownerId: fixture.args.owner_id }).map((c) => ({
      session_id: c.sessionId,
      owner_id: c.ownerId,
      agent_id: c.agentId,
      entries: toEntries(c.records, c.ownerId),
    }));

  it.each(cases)('$name', ({ spans, conversations }) => {
    // Byte for byte, key order included.
    expect(JSON.stringify(entries(spans))).toBe(JSON.stringify(conversations));
  });

  it('maps raw JSON text like the parsed payload', () => {
    expect(entries(JSON.stringify(cases[0]!.spans))).toEqual(cases[0]!.conversations);
  });

  it('derives ids as SHA-256 of the U+001F-joined key', async () => {
    const { createHash } = await import('node:crypto');
    const key = ['conv-1', 'text', 'user', '', 'Where is order A1?', '0'].join('\x1f');
    const expected = `otel-${createHash('sha256').update(key, 'utf8').digest('hex').slice(0, 32)}`;
    expect(derivedId('conv-1', 'text', 'user', '', 'Where is order A1?', 0)).toBe(expected);
    // Event ids stay on the records; Beacon assigns the wire entry id.
    const [first] = conversationsFromSpans(cases[0]!.spans, { agentId: fixture.args.agent_id, ownerId: fixture.args.owner_id });
    expect(first!.records[0]!.event_id).toBe(expected);
  });

  it('normalizes protobuf-style base64 ids to hex', () => {
    const span = { traceId: 'CvdlGRbNQ92ESOshHIAxnA==', spanId: 'oAAAAAAAAAE=', name: 'chat' };
    const [normalized] = normalizeSpans({ resourceSpans: [{ scopeSpans: [{ spans: [span] }] }] });
    expect(normalized).toMatchObject({ traceId: '0af7651916cd43dd8448eb211c80319c', spanId: 'a000000000000001', isRoot: true });
  });
});
