// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

/**
 * Contract check for every test double of the Context Service: each request
 * the SDK makes in any test must be an operation in spec/openapi.yaml (path
 * template and method). Violations fail the test file (test/setup.ts).
 */
import { readFileSync } from 'node:fs';
import { parse } from 'yaml';

const METHODS = ['get', 'post', 'put', 'patch', 'delete'];
const spec = parse(readFileSync(new URL('../spec/openapi.yaml', import.meta.url), 'utf8')) as { paths: Record<string, Record<string, unknown>> };

const operations = Object.entries(spec.paths).map(([template, ops]) => ({
  template,
  pattern: new RegExp(`^${template.replace(/[.*+?^$()|[\]\\]/g, '\\$&').replace(/\{[^}]+\}/g, '[^/]+')}$`),
  methods: new Set(
    Object.keys(ops)
      .filter((k) => METHODS.includes(k))
      .map((k) => k.toUpperCase()),
  ),
}));

/** Only the Context Service's own paths are checked (auth and other hosts are not in this spec). */
const IN_SCOPE = /^\/(api\/v1\/agentic\/|services\/data\/v[^/]+\/ssot\/agentic\/)/;

export const contractViolations: string[] = [];

export function checkContract(method: string, path: string): void {
  if (!IN_SCOPE.test(path)) return;
  const op = operations.find((o) => o.pattern.test(path));
  if (!op) contractViolations.push(`${method} ${path}: no such path in spec/openapi.yaml`);
  else if (!op.methods.has(method.toUpperCase())) contractViolations.push(`${method} ${path}: ${op.template} has no ${method}`);
}
