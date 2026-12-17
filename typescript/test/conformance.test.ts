// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

// test/fixtures/record_to_entry.json is generated from the Python SDK
// (scripts/build_fixtures.py). A failure here means the TypeScript SDK
// drifted from the Python wire format.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { toEntries, type AceRecord } from '../src/index.ts';

const { owner_id: ownerId, cases } = JSON.parse(readFileSync(new URL('./fixtures/record_to_entry.json', import.meta.url), 'utf8')) as {
  owner_id: string;
  cases: Array<{ name: string; record: AceRecord; entry: unknown }>;
};

describe('Record -> entry conformance', () => {
  it.each(cases)('$name', ({ record, entry }) => {
    expect(toEntries([record], ownerId)).toEqual([entry]);
  });
});
