// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

// Python-compatible JSON: the text `json.dumps(value)` gives (", " and ": "
// separators, ensure_ascii), for text both SDKs must produce byte for byte,
// e.g. the context-pack catalog block, and record ids hashed from framework
// events (bytes and datetimes included).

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

/** Python `repr(bytes)`: `b'...'`, the AWS JS SDK's Uint8Array as boto3's bytes. */
export function pyBytesRepr(bytes: Uint8Array): string {
  const quote = bytes.includes(0x27) && !bytes.includes(0x22) ? '"' : "'";
  let out = `b${quote}`;
  for (const b of bytes) {
    if (b === 0x5c) out += '\\\\';
    else if (b === quote.charCodeAt(0)) out += `\\${quote}`;
    else if (b === 0x09) out += '\\t';
    else if (b === 0x0a) out += '\\n';
    else if (b === 0x0d) out += '\\r';
    else if (b < 0x20 || b >= 0x7f) out += `\\x${b.toString(16).padStart(2, '0')}`;
    else out += String.fromCharCode(b);
  }
  return out + quote;
}

/** Python `str(datetime)` for a UTC-aware datetime: `2026-11-04 12:00:00.500000+00:00`. */
export function pyDatetimeStr(date: Date): string {
  const iso = date.toISOString(); // 2026-11-04T12:00:00.500Z
  const ms = date.getUTCMilliseconds();
  return `${iso.slice(0, 10)} ${iso.slice(11, 19)}${ms ? `.${String(ms * 1000).padStart(6, '0')}` : ''}+00:00`;
}

/**
 * Python's `json.dumps(value)` (`sort_keys=True` with `sortKeys`); bytes and
 * datetimes are stringified as `default=str` would.
 */
export function pyJsonDumps(value: unknown, opts: { sortKeys?: boolean } = {}): string {
  if (value === null || value === undefined) return 'null';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return Number.isNaN(value) ? 'NaN' : value > 0 ? 'Infinity' : '-Infinity';
    if (Number.isInteger(value)) return String(value).replace(/e([+-])(\d)$/, 'e$10$2');
    // Python's float repr switches to an exponent below 1e-4 (JavaScript waits until 1e-7).
    const [mantissa, exponent] = value.toExponential().split('e') as [string, string];
    const e = Number(exponent);
    return e < -4 ? `${mantissa}e-${String(-e).padStart(2, '0')}` : String(value);
  }
  if (typeof value === 'string') return escape(value);
  if (value instanceof Uint8Array) return escape(pyBytesRepr(value));
  if (value instanceof Date) return escape(pyDatetimeStr(value));
  if (Array.isArray(value)) return `[${value.map((v) => pyJsonDumps(v, opts)).join(', ')}]`;
  if (typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj).filter((k) => obj[k] !== undefined);
    if (opts.sortKeys) keys.sort();
    return `{${keys.map((k) => `${escape(k)}: ${pyJsonDumps(obj[k], opts)}`).join(', ')}}`;
  }
  return escape(String(value));
}
