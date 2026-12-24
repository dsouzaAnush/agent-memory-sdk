// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

// Example requests and responses. Forge ignores OpenAPI `example`/`examples`,
// so values are synthesized from the type: defaults and enum values first,
// then a fixed placeholder per scalar kind. Output is deterministic.
import type { Field, Model, Type } from '@cloudflare/forge/plugin';
import { objectsOf, resolve, unwrap } from './fields.js';

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

function kebab(wire: string): string {
  return wire
    .replace(/([a-z0-9])([A-Z])/g, '$1-$2')
    .replace(/[^A-Za-z0-9]+/g, '-')
    .toLowerCase()
    .replace(/^-|-$/g, '');
}

/** An example value of `type`; `request` keeps only required fields when any are required. */
export function example(type: Type, request: boolean, hint = 'value', seen: ReadonlySet<Model> = new Set(), depth = 0): Json {
  const raw = unwrap(type);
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
          return `example-${kebab(hint)}`;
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
  if (f.default !== undefined) return f.default as Json;
  return example(f.type, request, f.wireName, seen, depth + 1);
}

function objectExample(fields: readonly Field[], request: boolean, seen: ReadonlySet<Model>, depth: number): Json {
  let chosen = fields.filter((f) => !(request && f.readOnly));
  if (request && chosen.some((f) => f.required)) chosen = chosen.filter((f) => f.required);
  const out: { [key: string]: Json } = {};
  for (const f of chosen) out[f.wireName] = fieldValue(f, request, seen, depth);
  return out;
}

// --- Request snippets -----------------------------------------------------

export interface Wire {
  method: string;
  /** Origin variable, such as ACE_RUNTIME_ORIGIN. */
  origin: string;
  /** Path template segments: literal text or an environment variable. */
  path: ({ text: string } | { env: string })[];
  query: { name: string; env: string }[];
  headers: { name: string; value: string; env?: string; prefix?: string }[];
  body: Json | undefined;
}

const ENV: Record<string, string> = {
  agent_id: 'AGENT_API_NAME',
  'ctx-agent-id': 'AGENT_API_NAME',
  agentIdOrApiName: 'AGENT_API_NAME',
  dataspace: 'ACE_DATASPACE',
  'x-sfdc-dataspace': 'ACE_DATASPACE',
  'ctx-dataspace-ds_name': 'ACE_DATASPACE',
  version: 'SF_API_VERSION',
};

/** The environment variable a parameter's value comes from in examples. */
export function envName(wire: string): string {
  return ENV[wire] ?? kebab(wire).replace(/-/g, '_').toUpperCase();
}

export function parsePath(template: string): Wire['path'] {
  const parts: Wire['path'] = [];
  for (const piece of template.split(/(\{[^}]+\})/)) {
    if (!piece) continue;
    const m = /^\{([^}]+)\}$/.exec(piece);
    parts.push(m ? { env: envName(m[1]) } : { text: piece });
  }
  return parts;
}

const q = JSON.stringify;

export function curl(w: Wire): string {
  const get = w.method === 'GET';
  const url = `$${w.origin}` + w.path.map((p) => ('text' in p ? p.text : `$${p.env}`)).join('');
  const lines = [get ? (w.query.length ? 'curl --fail-with-body --get' : 'curl --fail-with-body') : `curl --fail-with-body -X ${w.method}`, `  "${url}"`];
  for (const p of w.query) lines.push(`  ${get ? '--data-urlencode' : '--url-query'} "${p.name}=$${p.env}"`);
  for (const h of w.headers) lines.push(`  -H "${h.name}: ${h.env ? `${h.prefix ?? ''}$${h.env}` : h.value}"`);
  if (w.body !== undefined) lines.push('  --data @request.json');
  return lines.join(' \\\n');
}

function indent(text: string, by: string): string {
  return text.split('\n').join('\n' + by);
}

export function javascript(w: Wire, write: boolean): string {
  const segs = w.path.map((p, i) => {
    if ('text' in p) return q(p.text);
    // A path variable that fills a whole segment is encoded; one inside a segment (v{version}) is not.
    const prev = w.path[i - 1];
    const whole = prev && 'text' in prev && prev.text.endsWith('/');
    return whole ? `encodeURIComponent(process.env.${p.env})` : `process.env.${p.env}`;
  });
  const out = [
    write ? '// Write request: run only after authorization and confirmation.' : '// Read from your authorized connection.',
    'const url = new URL(',
    `  process.env.${w.origin} +`,
    '  ' + segs.join(' + '),
    ');',
  ];
  for (const p of w.query) out.push(`url.searchParams.append(${q(p.name)}, process.env.${p.env});`);
  out.push('', 'const response = await fetch(url, {', `  method: ${q(w.method)},`, '  redirect: "error",', '  headers: {');
  out.push(w.headers.map((h) => `    ${q(h.name)}: ${h.env ? (h.prefix ? `${q(h.prefix)} + ` : '') + `process.env.${h.env}` : q(h.value)}`).join(',\n'));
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
  const segs = w.path.map((p, i) => {
    if ('text' in p) return q(p.text);
    const prev = w.path[i - 1];
    const whole = prev && 'text' in prev && prev.text.endsWith('/');
    return whole ? `quote(os.environ[${q(p.env)}], safe="")` : `os.environ[${q(p.env)}]`;
  });
  const out = [
    'import os',
    'from urllib.parse import quote',
    'import requests',
    '',
    write ? '# Write request: run only after authorization and confirmation.' : '# Read from your authorized connection.',
    'url = (',
    `    os.environ[${q(w.origin)}] +`,
    '    ' + segs.join(' + '),
    ')',
    'response = requests.request(',
    `    ${q(w.method)}, url,`,
    '    headers={',
    w.headers.map((h) => `        ${q(h.name)}: ${h.env ? (h.prefix ? `${q(h.prefix)} + ` : '') + `os.environ[${q(h.env)}]` : q(h.value)}`).join(',\n'),
    '    },',
  ];
  if (w.query.length) {
    out.push('    params=[', w.query.map((p) => `        (${q(p.name)}, os.environ[${q(p.env)}])`).join(',\n'), '    ],');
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
