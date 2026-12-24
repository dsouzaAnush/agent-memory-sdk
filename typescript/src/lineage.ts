// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

/**
 * Opt-in, content-free context lineage records from an instrumented agent
 * host. Port of `agentic_context/lineage.py` (the event model, its JSON
 * envelope and the `AttributeText` merge); the `observe_*` helpers that build
 * events from serialized model traffic stay Python-only for now.
 */
import { createHash, randomUUID } from 'node:crypto';

export const LINEAGE_SCHEMA = 'ace-context-lineage.v1';
export const ATTRIBUTE_TEXT_FIELD = 'AttributeText';
export const LINEAGE_ATTRIBUTE_KEY = 'ace.context_lineage';
export const MAX_LINEAGE_BYTES = 8192;

const ID = /^[a-f0-9]{32}$/;
const DIGEST = /^[a-f0-9]{64}$/;
const PATH = /^\/(items|messages|arguments)\/[0-9]{1,4}(\/content)?$/;

export type LineageKind = 'assembly' | 'model_admission' | 'model_output' | 'tool_action' | 'coverage';
export type LineageBoundary = 'assembly_response' | 'client_request' | 'client_response' | 'tool_host' | 'sdk';
export type UnitDisposition = 'returned' | 'admitted' | 'dropped' | 'explicit_argument' | 'carried';
export type CitationState = 'valid_admitted' | 'not_admitted' | 'outside_scope_or_unknown' | 'malformed';
export type LineageState = 'observed' | 'partial' | 'unknown' | 'failed' | 'deleted';

export interface UnitReference {
  readonly unitId: string;
  readonly contentDigest: string;
  readonly path: string;
  readonly disposition: UnitDisposition;
}

export interface CitationReference {
  readonly referenceDigest: string;
  readonly state: CitationState;
}

/** One observation's metadata, in its wire (alias) names. Payloads stay local. */
export interface LineageEvent {
  readonly schema: typeof LINEAGE_SCHEMA;
  readonly eventId: string;
  readonly revision: number;
  readonly state: LineageState;
  readonly kind: LineageKind;
  readonly boundary: LineageBoundary;
  readonly configDigest: string;
  readonly runId: string;
  readonly requestId: string;
  readonly attemptId: string;
  readonly payloadDigest?: string;
  readonly relatedEventId?: string;
  readonly complete?: boolean;
  readonly units: readonly UnitReference[];
  readonly citations: readonly CitationReference[];
  readonly lostCount?: number;
}

/** What `lineageEvent` takes: the required fields, plus any optional ones. */
export type LineageEventInput = Pick<LineageEvent, 'kind' | 'boundary' | 'configDigest' | 'runId' | 'requestId' | 'attemptId'> &
  Partial<Omit<LineageEvent, 'kind' | 'boundary' | 'configDigest' | 'runId' | 'requestId' | 'attemptId'>>;

const BOUNDARIES: Record<LineageKind, LineageBoundary> = {
  assembly: 'assembly_response',
  model_admission: 'client_request',
  model_output: 'client_response',
  tool_action: 'tool_host',
  coverage: 'sdk',
};
const PERMITTED: Record<LineageKind, ReadonlySet<UnitDisposition>> = {
  assembly: new Set(['returned']),
  model_admission: new Set(['admitted', 'dropped', 'carried']),
  model_output: new Set(),
  tool_action: new Set(['explicit_argument']),
  coverage: new Set(),
};
const EVENT_KEYS = new Set([
  'schema',
  'eventId',
  'revision',
  'state',
  'kind',
  'boundary',
  'configDigest',
  'runId',
  'requestId',
  'attemptId',
  'payloadDigest',
  'relatedEventId',
  'complete',
  'units',
  'citations',
  'lostCount',
]);
const UNIT_KEYS = new Set(['unitId', 'contentDigest', 'path', 'disposition']);
const CITATION_KEYS = new Set(['referenceDigest', 'state']);
const STATES = new Set<LineageState>(['observed', 'partial', 'unknown', 'failed', 'deleted']);
const DISPOSITIONS = new Set<UnitDisposition>(['returned', 'admitted', 'dropped', 'explicit_argument', 'carried']);
const CITATION_STATES = new Set<CitationState>(['valid_admitted', 'not_admitted', 'outside_scope_or_unknown', 'malformed']);

function fail(message: string): never {
  throw new Error(message);
}

function onlyKeys(value: object, allowed: ReadonlySet<string>, what: string): void {
  for (const key of Object.keys(value)) if (!allowed.has(key)) fail(`unknown ${what} field ${JSON.stringify(key)}`);
}

function match(value: unknown, pattern: RegExp, field: string): string {
  if (typeof value !== 'string' || !pattern.test(value)) fail(`lineage ${field} is malformed`);
  return value;
}

function boundedInt(value: unknown, min: number, max: number, field: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) fail(`lineage ${field} must be an integer in [${min}, ${max}]`);
  return value;
}

function unitReference(value: unknown): UnitReference {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail('lineage unit must be an object');
  onlyKeys(value, UNIT_KEYS, 'lineage unit');
  const u = value as Record<string, unknown>;
  if (!DISPOSITIONS.has(u.disposition as UnitDisposition)) fail('lineage unit disposition is malformed');
  return Object.freeze({
    unitId: match(u.unitId, DIGEST, 'unitId'),
    contentDigest: match(u.contentDigest, DIGEST, 'contentDigest'),
    path: match(u.path, PATH, 'path'),
    disposition: u.disposition as UnitDisposition,
  });
}

function citationReference(value: unknown): CitationReference {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail('lineage citation must be an object');
  onlyKeys(value, CITATION_KEYS, 'lineage citation');
  const c = value as Record<string, unknown>;
  if (!CITATION_STATES.has(c.state as CitationState)) fail('lineage citation state is malformed');
  return Object.freeze({ referenceDigest: match(c.referenceDigest, DIGEST, 'referenceDigest'), state: c.state as CitationState });
}

/**
 * Build and validate a lineage event (Python `LineageEvent(...)`): defaults
 * `schema`, a fresh `eventId`, `revision` 1 and `state` "observed", and
 * applies the same kind/boundary/disposition/evidence/tombstone rules. Throws
 * on anything Python would reject. The result is frozen.
 */
export function lineageEvent(input: LineageEventInput): LineageEvent {
  if (!input || typeof input !== 'object') fail('lineage event must be an object');
  onlyKeys(input, EVENT_KEYS, 'lineage event');
  const schema = input.schema ?? LINEAGE_SCHEMA;
  if (schema !== LINEAGE_SCHEMA) fail('lineage schema is unsupported');
  const kind = input.kind;
  if (!(kind in BOUNDARIES)) fail('lineage kind is malformed');
  const state = input.state ?? 'observed';
  if (!STATES.has(state)) fail('lineage state is malformed');
  if (input.complete !== undefined && typeof input.complete !== 'boolean') fail('lineage complete must be a boolean');
  const unitsIn = input.units ?? [];
  const citationsIn = input.citations ?? [];
  if (!Array.isArray(unitsIn) || unitsIn.length > 32) fail('lineage units must be a list of at most 32');
  if (!Array.isArray(citationsIn) || citationsIn.length > 32) fail('lineage citations must be a list of at most 32');
  const event: LineageEvent = {
    schema,
    eventId: match(input.eventId ?? randomUUID().replaceAll('-', ''), ID, 'eventId'),
    revision: boundedInt(input.revision ?? 1, 1, 1_000_000, 'revision'),
    state,
    kind,
    boundary: input.boundary,
    configDigest: match(input.configDigest, DIGEST, 'configDigest'),
    runId: match(input.runId, ID, 'runId'),
    requestId: match(input.requestId, ID, 'requestId'),
    attemptId: match(input.attemptId, ID, 'attemptId'),
    ...(input.payloadDigest === undefined ? {} : { payloadDigest: match(input.payloadDigest, DIGEST, 'payloadDigest') }),
    ...(input.relatedEventId === undefined ? {} : { relatedEventId: match(input.relatedEventId, ID, 'relatedEventId') }),
    ...(input.complete === undefined ? {} : { complete: input.complete }),
    units: Object.freeze(unitsIn.map(unitReference)),
    citations: Object.freeze(citationsIn.map(citationReference)),
    ...(input.lostCount === undefined ? {} : { lostCount: boundedInt(input.lostCount, 0, 1_000_000, 'lostCount') }),
  };
  if (BOUNDARIES[kind] !== event.boundary) fail('lineage boundary mismatch');
  if (event.units.some((unit) => !PERMITTED[kind].has(unit.disposition))) fail('lineage unit disposition mismatch');
  if ((event.citations.length && kind !== 'model_output') || (event.lostCount !== undefined && kind !== 'coverage')) {
    fail('lineage evidence kind mismatch');
  }
  if (state === 'deleted' && (event.revision === 1 || event.units.length || event.citations.length)) fail('invalid lineage tombstone');
  if (new Set(event.units.map((unit) => unit.unitId)).size !== event.units.length) fail('duplicate lineage unit');
  return Object.freeze(event);
}

/** The Beacon entry id for this event revision: `ace-ln-{eventId}-r{revision}`. */
export function lineageEntryId(event: LineageEvent): string {
  return `ace-ln-${event.eventId}-r${event.revision}`;
}

function sortedJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(sortedJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${sortedJson(v)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

const utf8Length = (text: string) => Buffer.byteLength(text, 'utf8');

/** Stable JSON for this event revision: sorted keys, no spaces, unset fields left out. Port of `LineageEvent.to_json`. */
export function lineageToJson(event: LineageEvent): string {
  const value = sortedJson(event);
  if (utf8Length(value) > MAX_LINEAGE_BYTES) fail('lineage envelope exceeds byte budget');
  return value;
}

/**
 * Top-level keys of a JSON object text, rejecting anything Python's strict
 * loader rejects: invalid JSON, a non-object, or a duplicate key at any depth.
 */
function strictObjectKeys(text: string): string[] {
  let at = 0;
  const ws = () => {
    while (at < text.length && ' \t\n\r'.includes(text[at]!)) at++;
  };
  const bad = (): never => fail('invalid serialized lineage payload');
  const str = (): string => {
    const start = at;
    at++;
    while (at < text.length && text[at] !== '"') at += text[at] === '\\' ? 2 : 1;
    if (at >= text.length) bad();
    at++;
    return JSON.parse(text.slice(start, at)) as string;
  };
  const val = (): void => {
    ws();
    const c = text[at];
    if (c === '{') obj();
    else if (c === '[') {
      at++;
      ws();
      if (text[at] === ']') {
        at++;
        return;
      }
      for (;;) {
        val();
        ws();
        if (text[at] === ',') at++;
        else if (text[at] === ']') {
          at++;
          return;
        } else bad();
      }
    } else if (c === '"') str();
    else {
      const m = /^(-?(0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?|true|false|null)/.exec(text.slice(at));
      if (!m) bad();
      at += m![0].length;
    }
  };
  const obj = (): string[] => {
    const keys = new Set<string>();
    at++;
    ws();
    if (text[at] === '}') {
      at++;
      return [];
    }
    for (;;) {
      ws();
      if (text[at] !== '"') bad();
      const key = str();
      if (keys.has(key)) fail('ambiguous lineage payload');
      keys.add(key);
      ws();
      if (text[at] !== ':') bad();
      at++;
      val();
      ws();
      if (text[at] === ',') at++;
      else if (text[at] === '}') {
        at++;
        return [...keys];
      } else bad();
    }
  };
  ws();
  if (text[at] !== '{') {
    // Valid JSON that is not an object fails the object check, like Python.
    try {
      JSON.parse(text);
    } catch {
      bad();
    }
    fail('lineage request must be a JSON object');
  }
  const keys = obj();
  ws();
  if (at !== text.length) bad();
  return keys;
}

/**
 * Insert the reserved `ace.context_lineage` key into `existing` AttributeText,
 * keeping every existing key and value byte for byte. Port of
 * `LineageEvent.merge_attribute_text`.
 */
export function mergeLineageAttributeText(event: LineageEvent, existing: unknown): string {
  const field = `${JSON.stringify(LINEAGE_ATTRIBUTE_KEY)}:${lineageToJson(event)}`;
  let result: string;
  if (existing === undefined || existing === null) {
    result = `{${field}}`;
  } else {
    if (typeof existing !== 'string' || utf8Length(existing) > MAX_LINEAGE_BYTES) fail('AttributeText must be bounded JSON object text');
    const keys = strictObjectKeys(existing);
    if (keys.includes(LINEAGE_ATTRIBUTE_KEY)) fail('AttributeText already contains reserved lineage key');
    const closing = existing.trimEnd().length - 1;
    result = existing.slice(0, closing) + (keys.length ? ',' : '') + field + existing.slice(closing);
  }
  if (utf8Length(result) > MAX_LINEAGE_BYTES) fail('AttributeText exceeds lineage byte budget');
  return result;
}

/** SHA-256 hex digest of `content`, the form every lineage digest takes. */
export function lineageContentDigest(content: Uint8Array | string): string {
  return createHash('sha256').update(content).digest('hex');
}
