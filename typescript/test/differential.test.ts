// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

// Differential tests: generated inputs go through the TypeScript port and the
// Python SDK (scripts/differential_oracle.py), and the outputs must be equal.
// The fixtures pin hand-picked cases; this checks hundreds of generated ones.
//
// Needs the repo's Python environment (`uv sync --extra dev` at the root).
// Skipped without it, unless REQUIRE_PYTHON=1 (CI's Python job sets it).
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import * as fc from 'fast-check';
import { beforeAll, describe, expect, it } from 'vitest';
import { FinAdapter, itemsFromConversation, plainText } from '../src/fin/index.ts';
import { toAceTimestamp } from '../src/index.ts';
import { pyJsonDumps } from '../src/py-json.ts';

const PYTHON = process.env.PYTHON ?? new URL('../../.venv/bin/python', import.meta.url).pathname;
const ORACLE = new URL('../scripts/differential_oracle.py', import.meta.url).pathname;
const available = existsSync(PYTHON);
if (!available && process.env.REQUIRE_PYTHON === '1') throw new Error(`REQUIRE_PYTHON=1 but ${PYTHON} does not exist`);

const AGENT = 'fin-bot';
const OWNER = 'cust-1';
const RUNS = Number(process.env.DIFF_RUNS ?? 300);
// Past the last code point, so out-of-range references are covered too.
const CHARREF_MAX = 0x110001;
const seed = () => fc.readConfigureGlobal().seed;

// JSON documents (as text, so both sides parse the same bytes).
const jsonText = fc.jsonValue({ maxDepth: 3 }).map((v) => JSON.stringify(v));

// HTML-ish bodies: tags, line-break tags, entities both sides know, unknown
// entities, numeric references, and plain text.
const htmlPiece = fc.oneof(
  fc.constantFrom('<p>', '</p>', '<br>', '<br/>', '< br />', '</li>', '<li>', '</div>', '<b>', '</b>', '<a href="x">', '\n', ' ', '  '),
  fc.constantFrom('&amp;', '&lt;', '&gt;', '&quot;', '&apos;', '&nbsp;', '&eacute;', '&copy;', '&mdash;', '&hellip;', '&rsquo;', '&euro;', '&trade;'),
  fc.constantFrom('&zzz;', '&#233;', '&#xe9;', '&#x1F600;', '&#0;', '&amp', '&'),
  fc.constantFrom(
    '&ampF',
    '&AMP;',
    '&COPY',
    '&nbspx',
    '&aposx',
    '&mdashy',
    '&#233',
    '&#13;',
    '&#128;',
    '&#x9f;',
    '&#xD800;',
    '&#1;',
    '&#xFFFE;',
    '&#99999999;',
  ),
  fc.constantFrom('\u001c', '\u0085', '\ufeff', '\u00a0', '\u2003', '\t'),
  fc.string({ maxLength: 6 }).map((s) => s.replace(/[<>&]/g, '')),
);
const html = fc.array(htmlPiece, { maxLength: 12 }).map((parts) => parts.join(''));

const T0 = 1_795_000_000;
const author = fc.constantFrom('user', 'lead', 'contact', 'bot', 'admin', 'team');
const conversation = fc.uniqueArray(fc.integer({ min: 1, max: 10_000 }), { maxLength: 8 }).chain((ids) =>
  fc.record({
    id: fc.constant('c1'),
    created_at: fc.integer({ min: T0, max: T0 + 300 }),
    source: fc.record({ author: fc.record({ type: author }), body: html }),
    conversation_parts: fc.record({
      conversation_parts: fc.tuple(
        ...ids.map((id) =>
          fc.record({
            id: fc.constant(String(id)),
            part_type: fc.constantFrom('comment', 'open', 'note', 'assignment'),
            author: fc.record({ type: author }),
            body: html,
            created_at: fc.option(fc.integer({ min: T0, max: T0 + 300 }), { nil: undefined }),
          }),
        ),
      ),
    }),
  }),
);

type Conversation = typeof conversation extends fc.Arbitrary<infer C> ? C : never;

function oracle(cases: Record<string, unknown>): { json: string[]; plain: string[]; items: unknown[][]; records: unknown[][]; charrefs: string } {
  const out = execFileSync(PYTHON, [ORACLE], { input: JSON.stringify(cases), maxBuffer: 64 * 1024 * 1024 });
  return JSON.parse(out.toString('utf8'));
}

describe.skipIf(!available)('differential: TypeScript port vs the Python SDK', () => {
  // One Python call for every case.
  let cases: { agent_id: string; owner_id: string; json: string[]; plain: string[]; conversations: Conversation[]; charref_max: number };
  let py: { json: string[]; plain: string[]; items: unknown[][]; records: unknown[][]; charrefs: string };
  beforeAll(async () => {
    const params = { seed: seed(), numRuns: RUNS };
    cases = {
      agent_id: AGENT,
      owner_id: OWNER,
      json: await fc.sample(jsonText, params),
      plain: await fc.sample(html, params),
      conversations: await fc.sample(conversation, params),
      charref_max: CHARREF_MAX,
    };
    py = oracle(cases);
  });

  const mismatches = <T>(inputs: T[], got: (input: T, i: number) => unknown, want: unknown[]) =>
    inputs.flatMap((input, i) => {
      const value = got(input, i);
      return isDeepStrictEqual(JSON.parse(JSON.stringify(value)), want[i]) ? [] : [{ input, ts: value, py: want[i] }];
    });

  it('pyJsonDumps matches json.dumps', () => {
    expect(mismatches(cases.json, (text) => pyJsonDumps(JSON.parse(text)), py.json).slice(0, 3)).toEqual([]);
  });

  it('plainText matches plain_text', () => {
    expect(mismatches(cases.plain, (body) => plainText(body), py.plain).slice(0, 3)).toEqual([]);
  });

  it('every numeric character reference, U+0000 to past U+10FFFF, decodes as html.unescape does', () => {
    const want = py.charrefs.split('\x00');
    const bad: string[] = [];
    for (let n = 0; n <= CHARREF_MAX && bad.length < 5; n++) {
      const got = plainText(`x&#${n};x`).slice(1, -1);
      if (got !== want[n]) bad.push(`&#${n}; ts=${JSON.stringify(got)} py=${JSON.stringify(want[n])}`);
    }
    expect(want).toHaveLength(CHARREF_MAX + 1);
    expect(bad).toEqual([]);
  });

  it('itemsFromConversation matches items_from_conversation', () => {
    expect(mismatches(cases.conversations, (c) => itemsFromConversation(c), py.items).slice(0, 3)).toEqual([]);
  });

  it('FinAdapter.snapshot matches the Python snapshot', () => {
    const fin = new FinAdapter({ agentId: AGENT });
    const records = (c: Conversation) =>
      fin.snapshot(c, { ownerId: OWNER }).map((r) => ({
        category: 'Message',
        content: null,
        participant_id: null,
        variable: null,
        lineage: null,
        ...r,
        timestamp: toAceTimestamp(r.timestamp),
      }));
    expect(mismatches(cases.conversations, records, py.records).slice(0, 3)).toEqual([]);
  });
});
