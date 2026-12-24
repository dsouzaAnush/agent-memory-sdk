// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

// Example requests and responses. Forge drops OpenAPI `example`/`examples`;
// generate.ts copies them to x-agent-memory-example, which wins here: a
// field's, then a model's. Otherwise values are synthesized from the type:
// defaults and enum values first, then a fixed placeholder per scalar kind.
// Output is deterministic.
import type { Field, Model, Type } from '@cloudflare/forge/plugin';
import { EXAMPLE } from '../shared/facts.js';
import { shellEscape } from '../shared/text.js';
import { objectsOf, resolve, unwrap } from '../shared/types.js';

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

/** An example value of `type`; `request` keeps only required fields when any are required. `hint` names string placeholders. */
export function example(type: Type, request: boolean, hint = 'value', seen: ReadonlySet<Model> = new Set(), depth = 0): Json {
  const raw = unwrap(type);
  if (raw.kind === 'model' && raw.model.extension(EXAMPLE) !== undefined) return raw.model.extension(EXAMPLE) as Json;
  const nextSeen = raw.kind === 'model' ? new Set([...seen, raw.model]) : seen;
  if (raw.kind === 'model' && seen.has(raw.model)) return {};
  const t = resolve(type, seen);
  switch (t.kind) {
    case 'scalar':
      switch (t.scalar) {
        case 'number':
          return 1;
        case 'boolean':
          return true;
        case 'date-time':
          return '2026-01-01T12:00:00.000Z';
        case 'date':
          return '2026-01-01';
        case 'uuid':
          return '00000000-0000-0000-0000-000000000000';
        case 'null':
          return null;
        default:
          // Underscores: also a valid API name (memory category names allow letters, digits and single underscores).
          return `example_${hint.replace(/-/g, '_')}`;
      }
    case 'enum':
      return t.values[0];
    case 'array':
      return depth > 6 ? [] : [example(t.elem, request, hint, nextSeen, depth + 1)];
    case 'union':
      return example(t.members.find((m) => !(m.kind === 'scalar' && m.scalar === 'null')) ?? t.members[0], request, hint, nextSeen, depth);
    case 'object':
    case 'intersection':
    case 'model': {
      const fields = objectsOf(t, nextSeen).flatMap((o) => o.fields);
      if (fields.length === 0) return t.kind === 'object' && t.extra ? { key: 'value' } : {};
      if (depth > 6) return {};
      return objectExample(fields, request, nextSeen, depth);
    }
  }
}

function fieldValue(f: Field, request: boolean, seen: ReadonlySet<Model>, depth: number): Json {
  const given = f.extension(EXAMPLE);
  if (given !== undefined) return given as Json;
  if (f.default !== undefined) return f.default as Json;
  return example(f.type, request, f.name.kebab(), seen, depth + 1);
}

function objectExample(fields: readonly Field[], request: boolean, seen: ReadonlySet<Model>, depth: number): Json {
  let chosen = fields.filter((f) => !(request && f.readOnly));
  if (request && chosen.some((f) => f.required)) chosen = chosen.filter((f) => f.required);
  const out: { [key: string]: Json } = {};
  for (const f of chosen) out[f.wireName] = fieldValue(f, request, seen, depth);
  return out;
}

// --- Request snippets -----------------------------------------------------

/** A query parameter or header: `value` sent literally, or `prefix` + the environment variable `env`. */
export interface Value {
  name: string;
  value: string;
  env?: string;
  prefix?: string;
}

export interface Wire {
  method: string;
  /** Origin variable, such as ACE_RUNTIME_ORIGIN. */
  origin: string;
  /** Path template segments: literal text or an environment variable. */
  path: ({ text: string } | { env: string })[];
  query: Value[];
  headers: Value[];
  body: Json | undefined;
}

/** Splits a path template into text and variables, naming each variable's environment variable with `env`. */
export function parsePath(template: string, env: (placeholder: string) => string): Wire['path'] {
  return template
    .split(/(\{[^}]+\})/)
    .filter(Boolean)
    .map((piece) => {
      const m = /^\{([^}]+)\}$/.exec(piece);
      return m ? { env: env(m[1]) } : { text: piece };
    });
}

const q = JSON.stringify;

/** A value as a code expression: its literal, or `read(env)` after any prefix. */
function expression(v: Value, read: (env: string) => string): string {
  if (v.env === undefined) return q(v.value);
  return (v.prefix ? `${q(v.prefix)} + ` : '') + read(v.env);
}

/**
 * The URL path as one expression: `encode` reads a variable that fills a whole
 * segment (and URL-encodes it), `read` one inside a segment (v{version}).
 */
function pathExpression(path: Wire['path'], encode: (env: string) => string, read: (env: string) => string): string {
  return path
    .map((p, i) => {
      if ('text' in p) return q(p.text);
      const prev = path[i - 1];
      return prev && 'text' in prev && prev.text.endsWith('/') ? encode(p.env) : read(p.env);
    })
    .join(' + ');
}

export function curl(w: Wire): string {
  const get = w.method === 'GET';
  const url = `$${w.origin}` + w.path.map((p) => ('text' in p ? p.text : `$${p.env}`)).join('');
  const lines = [get ? (w.query.length ? 'curl --fail-with-body --get' : 'curl --fail-with-body') : `curl --fail-with-body -X ${w.method}`, `  "${url}"`];
  // Inside a double-quoted shell word.
  const text = (v: Value) => (v.env === undefined ? shellEscape(v.value) : `${shellEscape(v.prefix ?? '')}$${v.env}`);
  for (const p of w.query) lines.push(`  ${get ? '--data-urlencode' : '--url-query'} "${p.name}=${text(p)}"`);
  for (const h of w.headers) lines.push(`  -H "${h.name}: ${text(h)}"`);
  if (w.body !== undefined) lines.push('  --data @request.json');
  return lines.join(' \\\n');
}

function indent(text: string, by: string): string {
  return text.split('\n').join('\n' + by);
}

export function javascript(w: Wire, write: boolean): string {
  const out = [
    write ? '// Write request: run only after authorization and confirmation.' : '// Read from your authorized connection.',
    'const url = new URL(',
    `  process.env.${w.origin} +`,
    '  ' +
      pathExpression(
        w.path,
        (env) => `encodeURIComponent(process.env.${env})`,
        (env) => `process.env.${env}`,
      ),
    ');',
  ];
  const read = (env: string) => `process.env.${env}`;
  for (const p of w.query) out.push(`url.searchParams.append(${q(p.name)}, ${expression(p, read)});`);
  out.push('', 'const response = await fetch(url, {', `  method: ${q(w.method)},`, '  redirect: "error",', '  headers: {');
  out.push(w.headers.map((h) => `    ${q(h.name)}: ${expression(h, read)}`).join(',\n'));
  out.push(w.body === undefined ? '  }' : '  },');
  if (w.body !== undefined) out.push(`  body: JSON.stringify(${indent(JSON.stringify(w.body, null, 2), '  ')})`);
  out.push('});', 'if (!response.ok) throw new Error(`HTTP ${response.status}`);', 'console.log(await response.text());');
  return out.join('\n');
}

/** A Python literal, laid out like `JSON.stringify(value, null, 4)`. */
function py(value: Json, pad = ''): string {
  if (value === null) return 'None';
  if (value === true) return 'True';
  if (value === false) return 'False';
  if (typeof value !== 'object') return JSON.stringify(value);
  const inner = pad + '    ';
  if (Array.isArray(value)) return value.length ? `[\n${value.map((v) => inner + py(v, inner)).join(',\n')}\n${pad}]` : '[]';
  const entries = Object.entries(value);
  return entries.length ? `{\n${entries.map(([k, v]) => `${inner}${JSON.stringify(k)}: ${py(v, inner)}`).join(',\n')}\n${pad}}` : '{}';
}

export function python(w: Wire, write: boolean): string {
  const read = (env: string) => `os.environ[${q(env)}]`;
  const out = [
    'import os',
    'from urllib.parse import quote',
    'import requests',
    '',
    write ? '# Write request: run only after authorization and confirmation.' : '# Read from your authorized connection.',
    'url = (',
    `    os.environ[${q(w.origin)}] +`,
    '    ' +
      pathExpression(
        w.path,
        (env) => `quote(os.environ[${q(env)}], safe="")`,
        (env) => `os.environ[${q(env)}]`,
      ),
    ')',
    'response = requests.request(',
    `    ${q(w.method)}, url,`,
    '    headers={',
    w.headers.map((h) => `        ${q(h.name)}: ${expression(h, read)}`).join(',\n'),
    '    },',
  ];
  if (w.query.length) {
    out.push('    params=[', w.query.map((p) => `        (${q(p.name)}, ${expression(p, read)})`).join(',\n'), '    ],');
  }
  if (w.body !== undefined) out.push(`    json=${indent(py(w.body), '    ')},`);
  out.push(
    '    timeout=30, allow_redirects=False,',
    ')',
    'if not 200 <= response.status_code < 300:',
    '    raise RuntimeError(f"HTTP {response.status_code}")',
    'print(response.text)',
  );
  return out.join('\n');
}
