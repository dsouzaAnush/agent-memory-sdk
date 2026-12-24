// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

// One spec in, every developer surface out, all targets at once.
//
//   typescript/spec/openapi.yaml            with the shared x-agent-memory-* facts
//     + typescript/spec/forge-overlay.yaml   group.method ids (shared with the SDK)
//   -> stamped with derived facts (below) and written once to out/openapi.json
//   -> in parallel, each job adding only its own overlay:
//        mcp    forge --target mcp                    out/mcp
//        cli    + spec/cli-overlay.yaml   forge --target wasm://plugins/cli     out/cli
//        docs   + spec/docs-overlay.yaml  forge --target wasm://plugins/docs    out/docs
//
// Stamped, because operation(tool) carries only operation-level extensions and
// Forge 0.5.1 does not pass schema bounds to plugins:
//   operation  x-agent-memory-bindings: [{ location, wire, binding }]   every x-agent-memory-binding it takes
//   parameter  x-agent-memory-bounds: { minimum?, maximum? }            its schema's bounds
//   (and the request body's top-level properties, as parameters)
//   schema, parameter, media type
//              x-agent-memory-example: <value>                           its `example`, or the first of `examples`
//   (Forge drops `example`/`examples`; an extension reaches plugins as Field, Model and body extensions.)
//
// Plugins are built to WebAssembly once per source: node_modules/.cache/surfaces,
// keyed by the plugin's and plugins/shared's .ts files and the Forge version.
// The TypeScript SDK's generated layer stays where it is (typescript/src/generated,
// `npm run generate` there), because the SDK ships it. Never hand-edit out/.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parse } from 'yaml';
import { EXAMPLE } from '../plugins/shared/facts.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const BIN = join(ROOT, 'node_modules/.bin');
const CACHE = join(ROOT, 'node_modules/.cache/surfaces');
const SPEC = resolve(ROOT, '../typescript/spec/openapi.yaml');
const DOCUMENT = join(ROOT, 'out/openapi.json');
const SHARED = [resolve(ROOT, '../typescript/spec/forge-overlay.yaml')];

type Job = { name: string; target: 'mcp' } | { name: string; plugin: string; overlay: string };
const JOBS: Job[] = [
  { name: 'mcp', target: 'mcp' },
  { name: 'cli', plugin: 'plugins/cli', overlay: 'spec/cli-overlay.yaml' },
  { name: 'docs', plugin: 'plugins/docs', overlay: 'spec/docs-overlay.yaml' },
];

for (const file of [SPEC, ...SHARED, ...JOBS.flatMap((job) => ('plugin' in job ? [join(ROOT, job.plugin, 'plugin.ts'), join(ROOT, job.overlay)] : []))])
  if (!existsSync(file)) throw new Error(`missing input: ${relative(ROOT, file)}`);

/** Runs a tool, optionally feeding `input` on stdin; resolves with stdout, rejects with stderr. */
export function run(command: string, args: string[], input?: string): Promise<string> {
  return new Promise((done, fail) => {
    const child = spawn(join(BIN, command), args, { cwd: ROOT, stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'] });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout!.on('data', (chunk: Buffer) => out.push(chunk));
    child.stderr!.on('data', (chunk: Buffer) => err.push(chunk));
    child.on('error', fail);
    child.on('close', (code) =>
      code === 0 ? done(Buffer.concat(out).toString()) : fail(new Error(`${command} ${args.join(' ')}: ${Buffer.concat(err).toString() || `exit ${code}`}`)),
    );
    if (input !== undefined) child.stdin!.end(input);
  });
}

// --- Stamping ----------------------------------------------------------------

type Node = { [key: string]: unknown };
const HTTP = ['get', 'put', 'post', 'delete', 'patch', 'head', 'options'];

/** The node's `example`, else the first of `examples`: a JSON Schema array or an OpenAPI map of Example Objects. */
function exampleOf(node: Node): { value: unknown } | undefined {
  if ('example' in node) return { value: node.example };
  const examples = node.examples;
  if (Array.isArray(examples)) return examples.length ? { value: examples[0] } : undefined;
  if (examples && typeof examples === 'object') {
    const first = Object.values(examples as Record<string, Node>)[0];
    if (first && typeof first === 'object' && 'value' in first) return { value: first.value };
  }
  return undefined;
}

/**
 * Copies `example`/`examples` into x-agent-memory-example on every schema (components,
 * properties, items, compositions), parameter and media type, in place. Walks only the
 * places a schema can sit, so a property named `example` is not mistaken for the keyword.
 */
export function stampExamples(document: Node): void {
  const seen = new Set<Node>();
  const mark = (node: Node) => {
    const found = exampleOf(node);
    if (found && !(EXAMPLE in node)) node[EXAMPLE] = found.value;
  };
  const schema = (value: unknown): void => {
    if (!value || typeof value !== 'object' || Array.isArray(value) || seen.has(value as Node)) return;
    const node = value as Node;
    seen.add(node);
    mark(node);
    for (const child of Object.values((node.properties as Record<string, unknown>) ?? {})) schema(child);
    for (const key of ['allOf', 'oneOf', 'anyOf', 'prefixItems'] as const) for (const child of (node[key] as unknown[]) ?? []) schema(child);
    for (const key of ['items', 'additionalProperties', 'not'] as const) schema(node[key]);
    for (const child of Object.values((node.$defs as Record<string, unknown>) ?? {})) schema(child);
  };
  const parameter = (value: unknown) => {
    if (!value || typeof value !== 'object') return;
    mark(value as Node);
    schema((value as Node).schema);
  };
  const content = (value: unknown) => {
    for (const media of Object.values(((value as Node | undefined)?.content as Record<string, Node>) ?? {})) {
      mark(media);
      schema(media.schema);
    }
  };
  const components = (document.components ?? {}) as Record<string, Record<string, unknown>>;
  for (const child of Object.values(components.schemas ?? {})) schema(child);
  for (const child of Object.values(components.parameters ?? {})) parameter(child);
  for (const child of Object.values(components.requestBodies ?? {})) content(child);
  for (const child of Object.values(components.responses ?? {})) content(child);
  for (const item of Object.values((document.paths as Record<string, Node>) ?? {})) {
    for (const child of (item.parameters as unknown[]) ?? []) parameter(child);
    for (const method of HTTP) {
      const operation = item[method] as Node | undefined;
      if (!operation) continue;
      for (const child of (operation.parameters as unknown[]) ?? []) parameter(child);
      content(operation.requestBody);
      for (const response of Object.values((operation.responses as Record<string, unknown>) ?? {})) content(response);
    }
  }
}

export function stamp(document: Node): void {
  stampExamples(document);
  const deref = (value: unknown): Node => {
    let node = value as Node;
    for (let hops = 0; typeof node?.$ref === 'string'; hops++) {
      if (hops > 32) throw new Error(`$ref cycle at ${String(node.$ref)}`);
      node = String(node.$ref)
        .replace(/^#\//, '')
        .split('/')
        .reduce<unknown>((at, key) => (at as Node)?.[key.replace(/~1/g, '/').replace(/~0/g, '~')], document) as Node;
    }
    return node;
  };
  const bound = (target: Node, schema: unknown) => {
    const { minimum, maximum } = deref(schema) ?? {};
    if (typeof minimum === 'number' || typeof maximum === 'number') target['x-agent-memory-bounds'] = { minimum, maximum };
  };
  for (const item of Object.values(document.paths as Record<string, Node>)) {
    for (const method of HTTP) {
      const operation = item[method] as Node | undefined;
      if (!operation) continue;
      const bindings: Array<{ location: string; wire: string; binding: string }> = [];
      for (const parameter of [...((item.parameters as unknown[]) ?? []), ...((operation.parameters as unknown[]) ?? [])].map(deref)) {
        bound(parameter, parameter.schema);
        const binding = parameter['x-agent-memory-binding'];
        if (typeof binding === 'string') bindings.push({ location: String(parameter.in), wire: String(parameter.name), binding });
      }
      const body = deref(deref(operation.requestBody)?.content && (deref(operation.requestBody).content as Node)['application/json'])?.schema;
      for (const [wire, node] of Object.entries((deref(body)?.properties as Record<string, Node>) ?? {})) {
        const property = deref(node);
        bound(property, property);
        const binding = node['x-agent-memory-binding'] ?? property['x-agent-memory-binding'];
        if (typeof binding === 'string') bindings.push({ location: 'body', wire, binding });
        // One level down (`params.owner_id`): a nested field the server also trusts.
        for (const [inner, child] of Object.entries((property.properties as Record<string, Node>) ?? {})) {
          const nested = child['x-agent-memory-binding'] ?? deref(child)['x-agent-memory-binding'];
          if (typeof nested === 'string') bindings.push({ location: 'body', wire: `${wire}.${inner}`, binding: nested });
        }
      }
      if (bindings.length) operation['x-agent-memory-bindings'] = bindings;
    }
  }
}

// --- Plugins -----------------------------------------------------------------

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true, recursive: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.ts'))
    .map((entry) => join(entry.parentPath, entry.name))
    .sort();
}

const FORGE_VERSION = (JSON.parse(readFileSync(join(ROOT, 'node_modules/@cloudflare/forge/package.json'), 'utf8')) as { version: string }).version;

/** The plugin's WebAssembly component, built only when its sources or Forge changed. */
export async function wasmFor(name: string, plugin: string): Promise<string> {
  const hash = createHash('sha256').update(FORGE_VERSION);
  for (const file of [...sources(join(ROOT, plugin)), ...sources(join(ROOT, 'plugins/shared'))])
    hash.update(`\0${relative(ROOT, file)}\0`).update(readFileSync(file));
  const wasm = join(CACHE, `${name}-${hash.digest('hex').slice(0, 16)}.wasm`);
  if (existsSync(wasm)) return wasm;
  mkdirSync(CACHE, { recursive: true });
  for (const stale of readdirSync(CACHE).filter((file) => file.startsWith(`${name}-`))) rmSync(join(CACHE, stale), { force: true });
  const partial = `${wasm}.${process.pid}`;
  await run('forge-plugin', ['build', join(ROOT, plugin, 'plugin.ts'), '--out', partial]);
  renameSync(partial, wasm);
  return wasm;
}

// --- Generate ----------------------------------------------------------------

async function main(): Promise<void> {
  const started = performance.now();
  const document = parse(await run('forge', ['openapi', 'overlay', SPEC, ...SHARED])) as Node;
  stamp(document);
  writeFileSync(DOCUMENT, JSON.stringify(document, null, 2) + '\n');

  const results = await Promise.allSettled(
    JOBS.map(async (job) => {
      const t0 = performance.now();
      const out = join(ROOT, 'out', job.name);
      const [target, input] =
        'plugin' in job
          ? await Promise.all([
              wasmFor(job.name, job.plugin).then((wasm) => `wasm://${wasm}`),
              run('forge', ['openapi', 'overlay', DOCUMENT, join(ROOT, job.overlay)]),
            ])
          : [job.target, undefined];
      rmSync(out, { recursive: true, force: true });
      await run('forge', ['generate', '--input', input === undefined ? DOCUMENT : '-', '--target', target, '--out', out], input);
      return `${job.name.padEnd(5)} ${relative(ROOT, out)}  ${Math.round(performance.now() - t0)} ms`;
    }),
  );
  let failed = false;
  for (const result of results) {
    if (result.status === 'fulfilled') console.log(result.value);
    else {
      failed = true;
      console.error((result.reason as Error).message);
    }
  }
  console.log(`all surfaces in ${Math.round(performance.now() - started)} ms`);
  if (failed) process.exitCode = 1;
}

// Imported by tests for stamp(); run as a script to generate.
if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) await main();
