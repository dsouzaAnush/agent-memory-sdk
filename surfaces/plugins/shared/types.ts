// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

// Walking Forge types, shared by the plugins. Pure: no Forge runtime import.
import type { Model, ObjectType, Type } from '@cloudflare/forge/plugin';

/** Strips `null` from a union, so nullability does not hide the real shape. */
export function unwrap(type: Type): Type {
  if (type.kind === 'union') {
    const members = type.members.filter((m) => !(m.kind === 'scalar' && m.scalar === 'null'));
    if (members.length === 1) return unwrap(members[0]);
  }
  return type;
}

/** Follows model references (stopping at a cycle) and nullable unions to the underlying structural type. */
export function resolve(type: Type, seen: ReadonlySet<Model> = new Set()): Type {
  const t = unwrap(type);
  if (t.kind === 'model' && !seen.has(t.model)) return resolve(t.model.type, new Set([...seen, t.model]));
  return t;
}

/** The object a request or body type puts its fields in: itself, or an intersection's first member. */
export function objectOf(type: Type | undefined): ObjectType | undefined {
  if (!type) return undefined;
  const t = resolve(type);
  if (t.kind === 'object') return t;
  if (t.kind === 'intersection' && t.members[0]?.kind === 'object') return t.members[0];
  return undefined;
}

/** The object members a type carries fields from (an intersection merges, a union takes every variant). */
export function objectsOf(type: Type, seen: ReadonlySet<Model> = new Set()): ObjectType[] {
  const t = unwrap(type);
  switch (t.kind) {
    case 'object':
      return [t];
    case 'model':
      return seen.has(t.model) ? [] : objectsOf(t.model.type, new Set([...seen, t.model]));
    case 'intersection':
    case 'union':
      return t.members.flatMap((m) => objectsOf(m, seen));
    default:
      return [];
  }
}

/** An enum's values as strings, or undefined. */
export function enumValues(type: Type): string[] | undefined {
  const t = resolve(type);
  return t.kind === 'enum' ? t.values.map(String) : undefined;
}
