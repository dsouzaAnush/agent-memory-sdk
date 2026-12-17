// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

// test/fixtures/claude_transformer.json is generated from the Python
// RecordTransformer (scripts/build_fixtures.py); the port must match it.
import { appendFileSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { TranscriptParser } from '../src/claude/parser.ts';
import { RecordTransformer } from '../src/claude/transformer.ts';
import { quietLogger } from './fake-beacon.ts';

const fixture = JSON.parse(readFixture()) as {
  agent_id: string;
  participant_id: string;
  session_id: string;
  cases: Array<{ name: string; entries: Array<Record<string, unknown>>; options: { owner_id?: string; interaction_id?: string }; records: unknown[] }>;
};

function readFixture(): string {
  return readFileSync(new URL('./fixtures/claude_transformer.json', import.meta.url), 'utf8');
}

describe('RecordTransformer', () => {
  const transformer = new RecordTransformer(fixture.agent_id, fixture.participant_id);
  for (const c of fixture.cases) {
    it(c.name, () => {
      const records = transformer.transform(c.entries, fixture.session_id, { ownerId: c.options.owner_id, interactionId: c.options.interaction_id });
      // `lineage` is Python-only until lineage is ported (parity.json: pending).
      expect(records.map((r) => ({ lineage: null, ...r }))).toEqual(c.records);
    });
  }
});

describe('TranscriptParser', () => {
  it('reads only new complete lines, per transcript', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ace-transcript-'));
    const [a, b] = [join(dir, 'a.jsonl'), join(dir, 'b.jsonl')];
    writeFileSync(a, '{"n": 1}\nnot json\n{"n": 2}\n{"n": 3');
    writeFileSync(b, '{"b": 1}\n');
    const parser = new TranscriptParser(quietLogger);
    expect(parser.readIncremental(a)).toEqual([{ n: 1 }, { n: 2 }]);
    // Another transcript does not reset this one.
    expect(parser.readIncremental(b)).toEqual([{ b: 1 }]);
    appendFileSync(a, '}\n{"n": 4}\n');
    expect(parser.readIncremental(a)).toEqual([{ n: 3 }, { n: 4 }]);
    expect(parser.readIncremental(a)).toEqual([]);
    expect(parser.readAll(a)).toHaveLength(4);
    parser.reset();
    expect(parser.readIncremental(b)).toEqual([{ b: 1 }]);
  });
});
