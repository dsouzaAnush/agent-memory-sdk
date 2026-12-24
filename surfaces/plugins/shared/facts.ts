// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

// The API facts every surface shares (x-agent-memory-* in openapi.yaml, stamped
// by scripts/generate.ts), and a strict reader for each plugin's own hints.
import type { Json, Method } from '@cloudflare/forge/plugin';

export type Auth = 'beacon' | 'instance';
export type Bounds = { minimum?: number; maximum?: number };

export const AUTH = 'x-agent-memory-auth';
export const READ_ONLY = 'x-agent-memory-read-only';
export const BINDING = 'x-agent-memory-binding';
export const BOUNDS = 'x-agent-memory-bounds';
/** A schema's, parameter's or media type's OpenAPI `example` (or first of `examples`), stamped by generate.ts. */
export const EXAMPLE = 'x-agent-memory-example';

/**
 * A hint object, with only the given keys; a typo in an overlay fails loudly.
 * Returns undefined when the extension is absent.
 */
export function hint<T>(value: Json | undefined, keys: readonly string[], where: string): T | undefined {
  if (value === undefined) return undefined;
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${where}: hint must be an object`);
  for (const key of Object.keys(value)) if (!keys.includes(key)) throw new Error(`${where}: unknown hint key "${key}"`);
  return value as T;
}

/** Whether a call changes state: any method but GET, HEAD and OPTIONS, unless the spec marks it read-only. */
export function isWrite(method: Method): boolean {
  return !['GET', 'HEAD', 'OPTIONS'].includes(method.httpMethod.toUpperCase()) && method.extension(READ_ONLY) !== true;
}

/** The host and token an operation needs: `beacon` (runtime bearer) or `instance` (org instance URL, core OAuth). */
export function auth(method: Method): Auth {
  const value = method.extension(AUTH);
  if (value !== 'beacon' && value !== 'instance') throw new Error(`${method.httpMethod} ${method.path}: ${AUTH} must be beacon or instance`);
  return value;
}
