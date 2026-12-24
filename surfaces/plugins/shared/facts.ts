// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

// The API facts every surface shares (x-agent-memory-* in openapi.yaml, stamped
// by scripts/generate.ts), and a strict reader for each plugin's own hints.
import type { Field, Json, Method } from '@cloudflare/forge/plugin';

export type Auth = 'beacon' | 'instance';
export type Bounds = { minimum?: number; maximum?: number };

export const AUTH = 'x-agent-memory-auth';
export const READ_ONLY = 'x-agent-memory-read-only';
export const BINDING = 'x-agent-memory-binding';
/**
 * Example placeholders for bound identity: the identity's kind, not one org's value. Code samples
 * read the value from this environment variable; CLI examples show it as the flag value.
 */
export const BINDING_PLACEHOLDER: { readonly [binding: string]: string } = {
  agentId: 'AGENT_API_NAME',
  dataspace: 'ACE_DATASPACE',
  apiVersion: 'SF_API_VERSION',
};
export const BOUNDS = 'x-agent-memory-bounds';
/** A schema's, parameter's or media type's OpenAPI `example` (or first of `examples`), stamped by generate.ts. */
export const EXAMPLE = 'x-agent-memory-example';

/** A field's bound identity (x-agent-memory-binding), or undefined. */
export function bindingOf(field: Pick<Field, 'extension'>): string | undefined {
  const value = field.extension(BINDING);
  return typeof value === 'string' ? value : undefined;
}

/** A field's spec example as one value: scalars as text, an array's first item, a map's first `key=value`. */
export function exampleText(field: Pick<Field, 'extension'>): string | undefined {
  const text = (value: unknown): string | undefined => {
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return String(value);
    if (Array.isArray(value)) return text(value[0]);
    if (value && typeof value === 'object') {
      const [entry] = Object.entries(value);
      return entry && (typeof entry[1] === 'string' || typeof entry[1] === 'number') ? `${entry[0]}=${entry[1]}` : undefined;
    }
    return undefined;
  };
  return text(field.extension(EXAMPLE));
}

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
