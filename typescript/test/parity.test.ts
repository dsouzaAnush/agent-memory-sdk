// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

import { expect, it } from 'vitest';
import { checkParity } from '../scripts/parity.ts';

// Every public Python name (spec/sdk-surface.json) is ported or marked
// not-applicable in parity.json. Fix a failure by porting the name, mapping it,
// or `npm run scaffold -- <python package>` for a new adapter (docs/SDK-GENERATION.md).
it('TypeScript SDK matches the Python surface', () => {
  const gaps = checkParity().map((g) => `${g.kind} ${g.where}: ${g.detail}`);
  expect(gaps).toEqual([]);
});
