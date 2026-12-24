// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

// Checks out/docs (plugins/docs) against out/openapi.json, independently of
// Forge's model: the spec is walked here directly. Run `npm run generate` first.
//
// Then compares each generated page with the hand-written ace-docs page for the
// same operation (DOCS_REPO, default ../../ace-docs). A field the hand-written
// page documents, the spec has, and the generated page lacks is a generator
// bug and fails. A field the hand-written page documents and the spec lacks is
// a spec gap: reported, not failed.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const OUT = join(ROOT, 'out/docs');
const SPEC = join(ROOT, 'out/openapi.json');
const DOCS_REPO = resolve(ROOT, process.env.DOCS_REPO ?? '../../ace-docs');
const HTTP = ['get', 'put', 'post', 'delete', 'patch', 'head', 'options'];

type Schema = { [key: string]: unknown };
type Doc = { paths: Record<string, Record<string, unknown>>; components?: Record<string, Record<string, unknown>> };

// --- Spec walking ------------------------------------------------------------

const spec = JSON.parse(readFileSync(SPEC, 'utf8')) as Doc;

function deref<T>(value: T): T {
  let v = value as unknown as Schema;
  const seen = new Set<string>();
  while (v && typeof v.$ref === 'string' && !seen.has(v.$ref)) {
    seen.add(v.$ref);
    const parts = v.$ref
      .replace(/^#\//, '')
      .split('/')
      .map((p) => p.replace(/~1/g, '/').replace(/~0/g, '~'));
    v = parts.reduce<unknown>((node, key) => (node as Schema)?.[key], spec) as Schema;
  }
  return v as unknown as T;
}

/** Every field path a schema defines, in the docs' `a.b` / `a[].b` notation. */
function schemaPaths(schema: unknown, prefix = '', out = new Set<string>(), stack: unknown[] = []): Set<string> {
  const s = deref(schema as Schema);
  if (!s || typeof s !== 'object' || stack.includes(s)) return out;
  const next = [...stack, s];
  for (const key of ['allOf', 'oneOf', 'anyOf'] as const) for (const member of (s[key] as unknown[]) ?? []) schemaPaths(member, prefix, out, next);
  // A top-level array (a bare-list response variant) has no field name to hang its items on.
  if (s.items && prefix) schemaPaths(s.items, prefix.slice(0, -1) + '[].', out, next);
  for (const [name, property] of Object.entries((s.properties as Schema) ?? {})) {
    const p = deref(property as Schema);
    if (p && (p as Schema)['x-forge-skip'] === true) continue;
    out.add(prefix + name);
    schemaPaths(property, `${prefix}${name}.`, out, next);
  }
  return out;
}

interface Operation {
  method: string;
  path: string;
  id: string;
  /** `in:name` keys; header names lower-cased. */
  params: Set<string>;
  body: Set<string>;
  response: Set<string>;
}

function jsonSchemas(content: unknown): unknown[] {
  return Object.entries((content as Record<string, Schema>) ?? {})
    .filter(([type]) => type === 'application/json' || type.endsWith('+json'))
    .map(([, media]) => media.schema);
}

const operations: Operation[] = [];
for (const [path, item] of Object.entries(spec.paths)) {
  for (const method of HTTP) {
    const op = item[method] as Schema | undefined;
    if (!op || op['x-forge-skip'] === true) continue;
    const params = new Set<string>();
    for (const p of [...((item.parameters as unknown[]) ?? []), ...((op.parameters as unknown[]) ?? [])].map((x) => deref(x as Schema))) {
      if (p.in === 'cookie') continue;
      params.add(`${p.in}:${p.in === 'header' ? String(p.name).toLowerCase() : p.name}`);
    }
    for (const m of path.matchAll(/\{([^}]+)\}/g)) params.add(`path:${m[1]}`);
    const body = new Set<string>();
    const requestBody = deref(op.requestBody as Schema);
    for (const s of jsonSchemas(requestBody?.content)) schemaPaths(s, '', body);
    const response = new Set<string>();
    for (const [status, r] of Object.entries((op.responses as Schema) ?? {})) {
      if (!/^2/.test(status)) continue;
      for (const s of jsonSchemas(deref(r as Schema)?.content)) schemaPaths(s, '', response);
    }
    operations.push({ method: method.toUpperCase(), path, id: String(op.operationId ?? ''), params, body, response });
  }
}
const byApi = new Map(operations.map((o) => [`${o.method} ${o.path}`, o]));

// --- Page parsing ---------------------------------------------------------------

interface Page {
  file: string;
  frontmatter: Record<string, unknown>;
  api?: string;
  /** `in:name` keys as documented: path, query, header (lower-case), body, response. */
  fields: Set<string>;
}

function mdxFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? mdxFiles(join(dir, e.name)) : e.name.endsWith('.mdx') ? [join(dir, e.name)] : [],
  );
}

function readPage(file: string): Page {
  const source = readFileSync(file, 'utf8');
  const fm = /^---\n([\s\S]*?)\n---\n/.exec(source);
  const frontmatter = fm ? (parse(fm[1]) as Record<string, unknown>) : {};
  const fields = new Set<string>();
  for (const m of source.matchAll(/<ParamField\s+(path|query|header|body)="([^"]+)"/g)) fields.add(`${m[1]}:${m[1] === 'header' ? m[2].toLowerCase() : m[2]}`);
  for (const m of source.matchAll(/<ResponseField\s+name="([^"]+)"/g)) fields.add(`response:${m[1]}`);
  return { file, frontmatter, api: typeof frontmatter.api === 'string' ? frontmatter.api : undefined, fields };
}

/** Headers every page documents that come from security and the body, not from parameters. */
const SYNTHETIC = new Set(['header:authorization', 'header:content-type']);

function inSpec(op: Operation, key: string): boolean {
  if (SYNTHETIC.has(key)) return true;
  const [where, ...rest] = key.split(':');
  const name = rest.join(':');
  if (where === 'body') return op.body.has(name);
  if (where === 'response') return op.response.has(name);
  return op.params.has(key);
}

const generated = existsSync(OUT) ? mdxFiles(OUT).map(readPage) : [];
const operationPages = generated.filter((p) => p.api);

describe('generated API reference (out/docs)', () => {
  it('exists; run `npm run generate` first', () => {
    expect(generated.length, `no pages under ${relative(ROOT, OUT)}`).toBeGreaterThan(0);
  });

  it('has exactly one page per operation in out/openapi.json', () => {
    const missing = operations.filter((o) => !operationPages.some((p) => p.api === `${o.method} ${o.path}`)).map((o) => `${o.method} ${o.path}`);
    expect(missing).toEqual([]);
    const apis = operationPages.map((p) => p.api);
    expect(apis.filter((a, i) => apis.indexOf(a) !== i)).toEqual([]);
    expect(operationPages.filter((p) => !byApi.has(p.api!)).map((p) => p.api)).toEqual([]);
  });

  it.each(generated.map((p) => [relative(OUT, p.file), p] as const))('%s: frontmatter parses and is deterministic', (_, page) => {
    expect(typeof page.frontmatter.title).toBe('string');
    expect(String(page.frontmatter.title).length).toBeGreaterThan(0);
    expect(typeof page.frontmatter.description).toBe('string');
    expect(String(page.frontmatter.description)).toMatch(/^[^"\n]+$/);
    expect(page.frontmatter).not.toHaveProperty('lastModified');
    expect(readFileSync(page.file, 'utf8')).toContain('{/* Generated by surfaces/plugins/docs');
  });

  it.each(operationPages.map((p) => [p.api!, p] as const))('%s: every documented field exists in the spec', (api, page) => {
    const op = byApi.get(api)!;
    expect([...page.fields].filter((k) => !inSpec(op, k))).toEqual([]);
  });

  it.each(operationPages.map((p) => [p.api!, p] as const))('%s: documents every spec parameter and field', (api, page) => {
    const op = byApi.get(api)!;
    const all = [...op.params, ...[...op.body].map((b) => `body:${b}`), ...[...op.response].map((r) => `response:${r}`)];
    expect(all.filter((k) => !page.fields.has(k))).toEqual([]);
  });

  it('writes a meta.ts per group listing its pages and only the hand-written pages the overlay declares', () => {
    const groups =
      ((spec as unknown as Schema)['x-agent-memory-docs'] as { groups?: Record<string, { index?: boolean; handPages?: Record<string, number> }> } | undefined)
        ?.groups ?? {};
    const dirs = new Set(generated.map((p) => dirname(p.file)));
    for (const dir of dirs) {
      const hints = groups[relative(join(OUT, 'api'), dir)] ?? {};
      const meta = readFileSync(join(dir, 'meta.ts'), 'utf8');
      const pages = (JSON.parse(/defineMeta\((\{.*\})\)/.exec(meta)![1]) as { pages: string[] }).pages;
      const files = readdirSync(dir)
        .filter((f) => f.endsWith('.mdx'))
        .map((f) => f.replace(/\.mdx$/, ''));
      const declared = [...(hints.index ? ['index'] : []), ...Object.keys(hints.handPages ?? {})];
      expect([...pages].sort()).toEqual([...files, ...declared].sort());
    }
  });
});

// --- Comparison with the hand-written ace-docs reference ------------------------

const handDir = join(DOCS_REPO, 'docs/api');
const haveDocs = existsSync(handDir);
if (!haveDocs) console.warn(`docs comparison skipped: ${handDir} not found (set DOCS_REPO to an ace-docs checkout)`);

describe.skipIf(!haveDocs)('comparison with hand-written ace-docs pages', () => {
  const handPages = haveDocs
    ? mdxFiles(handDir)
        .map(readPage)
        .filter((p) => p.api)
    : [];
  const rows = handPages.map((hand) => {
    const op = byApi.get(hand.api!);
    const gen = operationPages.find((p) => p.api === hand.api);
    const name = relative(handDir, hand.file);
    if (!op || !gen) return { name, api: hand.api!, missingOp: true, bugs: [], gaps: [...hand.fields], extra: [] as string[] };
    const notInGen = [...hand.fields].filter((k) => !gen.fields.has(k));
    return {
      name,
      api: hand.api!,
      missingOp: false,
      bugs: notInGen.filter((k) => inSpec(op, k)),
      gaps: notInGen.filter((k) => !inSpec(op, k)),
      extra: [...gen.fields].filter((k) => !hand.fields.has(k)),
    };
  });

  it('prints the report', () => {
    const lines = ['', 'Generated vs hand-written API reference', '======================================='];
    for (const r of rows) {
      lines.push(`${r.name}  (${r.api})${r.missingOp ? '  -- operation not in the spec' : ''}`);
      if (r.bugs.length) lines.push(`  GENERATOR BUG, hand-written has, spec has, generated lacks: ${r.bugs.join(', ')}`);
      if (r.gaps.length) lines.push(`  spec gap, hand-written documents, spec lacks:              ${r.gaps.join(', ')}`);
      if (r.extra.length) lines.push(`  generated only (spec has, hand-written lacks):             ${r.extra.join(', ')}`);
      if (!r.bugs.length && !r.gaps.length && !r.extra.length) lines.push('  identical field set');
    }
    const generatedOnly = operationPages.filter((p) => !handPages.some((h) => h.api === p.api)).map((p) => p.api);
    if (generatedOnly.length) lines.push('', `Operations with no hand-written page: ${generatedOnly.join('; ')}`);
    console.log(lines.join('\n'));
    expect(rows.length).toBeGreaterThan(0);
  });

  it.each(rows.map((r) => [r.name, r] as const))('%s: generated page documents everything the hand-written page and the spec both have', (_, r) => {
    expect(r.bugs).toEqual([]);
  });
});
