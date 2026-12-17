// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

// test/fixtures/openai_transformer.json is generated from the Python
// RecordTransformer (scripts/build_fixtures.py); the port must match it.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { toAceTimestamp } from '../src/models.ts';
import { RecordTransformer } from '../src/openai/transformer.ts';

const fixture = JSON.parse(readFileSync(new URL('./fixtures/openai_transformer.json', import.meta.url), 'utf8')) as {
  agent_id: string;
  session_id: string;
  cases: Array<{
    name: string;
    entries: Array<Record<string, unknown>>;
    options: { owner_id?: string; interaction_id?: string; fallback_offset?: number };
    records: Array<Record<string, unknown>>;
    fallback_count: number;
  }>;
};

describe('RecordTransformer', () => {
  // One instance for every case, in order, as the fixture was built.
  const transformer = new RecordTransformer(fixture.agent_id);

  for (const c of fixture.cases) {
    it(c.name, () => {
      const records = transformer.transform(c.entries, fixture.session_id, {
        ownerId: c.options.owner_id,
        interactionId: c.options.interaction_id,
        fallbackOffset: c.options.fallback_offset,
      });
      const got = records.map((r) => ({
        category: 'Message',
        content: null,
        participant_id: null,
        variable: null,
        // Python-only until lineage is ported (parity.json: pending).
        lineage: null,
        ...r,
        timestamp: toAceTimestamp(r.timestamp),
      }));
      expect(got).toEqual(c.records);
      expect(transformer.fallbackCount).toBe(c.fallback_count);
    });
  }
});
