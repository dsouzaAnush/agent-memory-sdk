// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

// The overlaid spec every surface is generated from (out/openapi.json), walked
// directly rather than through Forge's model, for tests to check output against.
// Run `npm run generate` first.
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

export type Schema = { [key: string]: unknown };
export type Document = Schema & { paths: Record<string, Schema>; components?: Record<string, Schema> };

export const spec = JSON.parse(readFileSync(join(ROOT, 'out/openapi.json'), 'utf8')) as Document;

const HTTP = ['get', 'put', 'post', 'delete', 'patch', 'head', 'options'];

/** Follows local `$ref`s (stopping at a cycle). */
export function deref<T = Schema>(value: unknown): T {
  let v = value as Schema;
  const seen = new Set<string>();
  while (v && typeof v.$ref === 'string' && !seen.has(v.$ref)) {
    seen.add(v.$ref);
    v = v.$ref
      .replace(/^#\//, '')
      .split('/')
      .map((p) => p.replace(/~1/g, '/').replace(/~0/g, '~'))
      .reduce<unknown>((node, key) => (node as Schema)?.[key], spec) as Schema;
  }
  return v as T;
}

export interface SpecOperation {
  /** Upper-case, such as `GET`. */
  method: string;
  path: string;
  operation: Schema;
  /** Path-level then operation-level parameters, dereferenced. */
  parameters: Schema[];
}

/** Every operation, in document order, skipping `x-forge-skip`. */
export function operations(): SpecOperation[] {
  return Object.entries(spec.paths).flatMap(([path, item]) =>
    HTTP.filter((method) => item[method] && (item[method] as Schema)['x-forge-skip'] !== true).map((method) => {
      const operation = item[method] as Schema;
      const parameters = [...((item.parameters as unknown[]) ?? []), ...((operation.parameters as unknown[]) ?? [])].map((p) => deref(p));
      return { method: method.toUpperCase(), path, operation, parameters };
    }),
  );
}
