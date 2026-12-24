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

// A JSON number as Python prints it (`nan`/`inf` spelled per caller). JSON
// integers are Python ints; other numbers are floats, whose repr switches to
// an exponent below 1e-4 (JavaScript waits until 1e-7).
function pyNumber(value: number, nan: string, inf: string): string {
  if (!Number.isFinite(value)) return Number.isNaN(value) ? nan : value > 0 ? inf : `-${inf}`;
  if (Number.isInteger(value)) return String(value).replace(/e([+-])(\d)$/, 'e$10$2');
  const [mantissa, exponent] = value.toExponential().split('e') as [string, string];
  const e = Number(exponent);
  return e < -4 ? `${mantissa}e-${String(-e).padStart(2, '0')}` : String(value);
}

/** A JSON float literal whose value is integral (`1.0`, `2.5e+20`), kept apart from an int as Python's `json.loads` keeps it. */
class PyFloat {
  constructor(readonly value: number) {}
}

// Python float repr of an integral value: `NNN.0` below 1e16, else exponent form.
function pyIntegralFloat(value: number): string {
  if (Math.abs(value) < 1e16) return `${value}.0`;
  const [mantissa, exponent] = value.toExponential().split('e') as [string, string];
  return `${mantissa}e${exponent[0]}${exponent.slice(1).padStart(2, '0')}`;
}

/**
 * `JSON.parse` that keeps what Python's `json.loads` keeps and a JavaScript
 * number loses, read from the literal's source text: an integer past 2^53
 * becomes a `bigint` (exact digits), and an integral float literal a
 * {@link PyFloat}. Where the runtime gives no source text it is plain `JSON.parse`.
 */
export function pyJsonParse(text: string): unknown {
  return JSON.parse(text, function (_key, value: unknown, context?: { source?: string }) {
    const source = context?.source;
    if (typeof value !== 'number' || source === undefined) return value;
    if (/^-?\d+$/.test(source)) return Number.isSafeInteger(value) ? value : BigInt(source);
    return Number.isInteger(value) ? new PyFloat(value) : value;
  });
}

/** Python's `str.strip()`: its whitespace set has \x1c-\x1f and \x85, and not U+FEFF (which `trim()` strips). */
const PY_WS = '[\\t\\n\\v\\f\\r\\x1c-\\x20\\x85\\xa0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000]';
const PY_WS_EDGES = new RegExp(`^${PY_WS}+|${PY_WS}+$`, 'g');

export function pyStrip(text: string): string {
  return text.replace(PY_WS_EDGES, '');
}

// Characters Python's str.isprintable() rejects: other (Cc, Cf, Cs, Co, Cn) and separators except the space.
const NOT_PRINTABLE = /[\p{C}\p{Z}]/u;

// Python's repr of a str: single quotes unless the text has one and no double quote; every
// non-printable character escaped as \xNN, \uNNNN or \UNNNNNNNN, as Python picks.
function reprString(value: string): string {
  const quote = value.includes("'") && !value.includes('"') ? '"' : "'";
  let out = quote;
  for (const ch of value) {
    const c = ch.codePointAt(0)!;
    if (ch === quote || ch === '\\') out += `\\${ch}`;
    else if (ch === '\n') out += '\\n';
    else if (ch === '\r') out += '\\r';
    else if (ch === '\t') out += '\\t';
    else if (ch !== ' ' && NOT_PRINTABLE.test(ch)) {
      out +=
        c <= 0xff ? `\\x${c.toString(16).padStart(2, '0')}` : c <= 0xffff ? `\\u${c.toString(16).padStart(4, '0')}` : `\\U${c.toString(16).padStart(8, '0')}`;
    } else out += ch;
  }
  return out + quote;
}

/** Python `repr()` of a JSON value: `{'a': [1, True, None]}`. */
export function pyRepr(value: unknown): string {
  if (value === null || value === undefined) return 'None';
  if (typeof value === 'boolean') return value ? 'True' : 'False';
  // An integral number past 2^53 can't have come from a JSON int (pyJsonParse makes those BigInt), so it is a float.
  if (typeof value === 'number') return Number.isInteger(value) && !Number.isSafeInteger(value) ? pyIntegralFloat(value) : pyNumber(value, 'nan', 'inf');
  if (value instanceof PyFloat) return pyIntegralFloat(value.value);
  if (typeof value === 'bigint') return String(value);
  if (typeof value === 'string') return reprString(value);
  if (Array.isArray(value)) return `[${value.map(pyRepr).join(', ')}]`;
  if (typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    return `{${Object.keys(obj)
      .map((k) => `${reprString(k)}: ${pyRepr(obj[k])}`)
      .join(', ')}}`;
  }
  return reprString(String(value));
}

/** Python `str()` of a JSON value: the text itself for a string, else its {@link pyRepr}. */
export function pyStr(value: unknown): string {
  return typeof value === 'string' ? value : pyRepr(value);
}

/**
 * Python's `json.dumps(value)` (`sort_keys=True` with `sortKeys`, and
 * `separators=(",", ":")` with `compact`); bytes and datetimes are stringified
 * as `default=str` would.
 */
export function pyJsonDumps(value: unknown, opts: { sortKeys?: boolean; compact?: boolean } = {}): string {
  if (value === null || value === undefined) return 'null';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') return pyNumber(value, 'NaN', 'Infinity');
  if (typeof value === 'string') return escape(value);
  if (value instanceof Uint8Array) return escape(pyBytesRepr(value));
  if (value instanceof Date) return escape(pyDatetimeStr(value));
  const [item, key] = opts.compact ? [',', ':'] : [', ', ': '];
  if (Array.isArray(value)) return `[${value.map((v) => pyJsonDumps(v, opts)).join(item)}]`;
  if (typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj).filter((k) => obj[k] !== undefined);
    if (opts.sortKeys) keys.sort();
    return `{${keys.map((k) => `${escape(k)}${key}${pyJsonDumps(obj[k], opts)}`).join(item)}}`;
  }
  return escape(String(value));
}
