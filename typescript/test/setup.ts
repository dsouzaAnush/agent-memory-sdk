// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

import * as fc from 'fast-check';
import { afterAll, expect } from 'vitest';
import { contractViolations } from './contract.ts';

// Property tests are deterministic by default (same seed every run, so CI is
// reproducible); FC_SEED=<n> or FC_SEED=random explores other inputs.
const seed = process.env.FC_SEED;
fc.configureGlobal({ seed: seed === 'random' ? Date.now() : seed ? Number(seed) : 20261217 });

afterAll(() => {
  expect(contractViolations, 'requests outside spec/openapi.yaml').toEqual([]);
});
