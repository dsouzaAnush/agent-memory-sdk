// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

// Flattens a Forge type into the rows of an ace-docs field table. Nested
// objects become dot paths (`owner.id`), array items `[]` paths
// (`memories[].content`), the naming the hand-written reference uses.
import type { Field, Model, Type } from '@cloudflare/forge/plugin';
import { hint } from '../shared/facts.js';
import { enumValues as values, objectsOf, resolve, unwrap } from '../shared/types.js';

export const HINT = 'x-agent-memory-docs';

export interface Row {
  /** Wire path, such as `entries[].content`. */
  name: string;
  type: string;
  required: boolean;
  description: string;
  values?: string[];
  default?: unknown;
  deprecated?: boolean;
  /** `x-ace-extension`: present in the SDKs but not in the published reference. */
  extension?: string;
  /** A warning Badge before the description: the field's `x-agent-memory-docs.badge`, or the operation's `badges`. */
  badge?: string;
  children: Row[];
}

export function label(type: Type): string {
  const t = resolve(type);
  switch (t.kind) {
    case 'scalar':
      switch (t.scalar) {
        case 'number':
          if (t.number === 'int64' || t.number === 'uint64') return 'long';
          return t.number.startsWith('int') || t.number.startsWith('uint') ? 'integer' : 'number';
        case 'date-time':
          return 'string (iso 8601)';
        case 'date':
          return 'string (date)';
        case 'uuid':
          return 'string (uuid)';
        case 'bytes':
        case 'binary':
          return 'string (binary)';
        case 'unknown':
          return 'any';
        default:
          return t.scalar;
      }
    case 'enum':
      return typeof t.values[0] === 'number' ? 'integer' : typeof t.values[0] === 'boolean' ? 'boolean' : 'string';
    case 'array':
      return 'array';
    case 'object':
      return t.fields.length === 0 && t.extra ? 'map' : 'object';
    case 'intersection':
      return 'object';
    case 'union': {
      const labels = [...new Set(t.members.filter((m) => !(m.kind === 'scalar' && m.scalar === 'null')).map(label))];
      return labels.length === 1
        ? labels[0]
        : labels.includes('object') || labels.includes('array')
          ? labels.filter((l) => l === 'object' || l === 'array')[0]
          : labels.join(' | ');
    }
    case 'model':
      // A self-referencing model: resolve stopped here.
      return 'object';
  }
}

function enumValues(type: Type): string[] | undefined {
  const t = resolve(type);
  return values(t.kind === 'array' ? t.elem : t);
}

function text(json: unknown): string | undefined {
  return typeof json === 'string' ? json : undefined;
}

function element(type: Type): Type | undefined {
  const t = resolve(type);
  if (t.kind === 'array') return t.elem;
  if (t.kind === 'union') {
    for (const m of t.members) {
      const e = element(m);
      if (e) return e;
    }
  }
  return undefined;
}

/** Rows for one field and everything nested under it. */
export function row(field: Field, prefix = '', seen: ReadonlySet<Model> = new Set()): Row {
  const name = prefix + field.wireName;
  const t = unwrap(field.type);
  const nextSeen = t.kind === 'model' ? new Set([...seen, t.model]) : seen;
  const result: Row = {
    name,
    type: label(field.type),
    required: field.required,
    description: field.description || (t.kind === 'model' ? t.model.description : ''),
    values: enumValues(field.type),
    default: field.default,
    deprecated: field.deprecated || undefined,
    extension: text(field.extension('x-ace-extension')),
    badge: hint<{ badge?: string }>(field.extension(HINT), ['badge'], `${name} ${HINT}`)?.badge,
    children: [],
  };
  if (result.badge === undefined) delete result.badge;
  if (t.kind === 'model' && seen.has(t.model)) return result;
  const elem = element(field.type);
  if (elem) {
    const e = unwrap(elem);
    if (e.kind === 'model' && nextSeen.has(e.model)) return result;
    const elemSeen = e.kind === 'model' ? new Set([...nextSeen, e.model]) : nextSeen;
    result.children = unique(objectsOf(elem, nextSeen).flatMap((o) => o.fields)).map((f) => row(f, `${name}[].`, elemSeen));
  } else if (result.type === 'object') {
    result.children = unique(objectsOf(field.type, seen).flatMap((o) => o.fields)).map((f) => row(f, `${name}.`, nextSeen));
  }
  return result;
}

/** Top-level rows of a body or response type. */
export function rows(type: Type | undefined): Row[] {
  if (!type) return [];
  return unique(objectsOf(type).flatMap((o) => o.fields)).map((f) => row(f));
}

/** The first field of each wire name, in order. */
function unique(fields: readonly Field[]): Field[] {
  const seen = new Set<string>();
  return fields.filter((f) => !seen.has(f.wireName) && seen.add(f.wireName) !== undefined);
}
