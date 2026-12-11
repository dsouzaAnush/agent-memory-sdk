// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

// Python-compatible JSON: the text `json.dumps(value)` gives (", " and ": "
// separators, ensure_ascii), for text both SDKs must produce byte for byte,
// e.g. the context-pack catalog block.

function escape(value: string): string {
  let out = '"';
  for (let i = 0; i < value.length; i++) {
    const c = value.charCodeAt(i);
    const ch = value[i]!;
    if (ch === '"') out += '\\"';
    else if (ch === '\\') out += '\\\\';
    else if (ch === '\n') out += '\\n';
    else if (ch === '\r') out += '\\r';
    else if (ch === '\t') out += '\\t';
    else if (ch === '\b') out += '\\b';
    else if (ch === '\f') out += '\\f';
    // ensure_ascii: everything outside printable ASCII, as UTF-16 units (so astral chars become surrogate pairs, as in Python).
    else if (c < 0x20 || c > 0x7e) out += `\\u${c.toString(16).padStart(4, '0')}`;
    else out += ch;
  }
  return `${out}"`;
}

export function pyJsonDumps(value: unknown, opts: { sortKeys?: boolean } = {}): string {
  if (value === null || value === undefined) return 'null';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return Number.isNaN(value) ? 'NaN' : value > 0 ? 'Infinity' : '-Infinity';
    return Number.isInteger(value) && Math.abs(value) < 1e16 ? String(value) : String(value).replace(/e([+-])(\d)$/, 'e$10$2');
  }
  if (typeof value === 'string') return escape(value);
  if (Array.isArray(value)) return `[${value.map((v) => pyJsonDumps(v, opts)).join(', ')}]`;
  if (typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj).filter((k) => obj[k] !== undefined);
    if (opts.sortKeys) keys.sort();
    return `{${keys.map((k) => `${escape(k)}: ${pyJsonDumps(obj[k], opts)}`).join(', ')}}`;
  }
  return escape(String(value));
}
