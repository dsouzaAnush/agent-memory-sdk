// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

import { expect, it } from 'vitest';
import { checkContract, contractViolations } from './contract.ts';

it('the OpenAPI contract check flags unknown paths and methods, and ignores other hosts', () => {
  checkContract('POST', '/api/v1/agentic/conversations/c1/entries');
  checkContract('GET', '/services/data/v66.0/ssot/agentic/agents');
  checkContract('POST', '/services/oauth2/token');
  expect(contractViolations).toEqual([]);

  checkContract('GET', '/api/v1/agentic/nope');
  checkContract('DELETE', '/api/v1/agentic/context');
  expect(contractViolations).toEqual([
    'GET /api/v1/agentic/nope: no such path in spec/openapi.yaml',
    'DELETE /api/v1/agentic/context: /api/v1/agentic/context has no DELETE',
  ]);
  contractViolations.length = 0;
});
