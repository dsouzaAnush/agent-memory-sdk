// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

/**
 * Import-boundary and dependency rules, checked on the real import graph
 * (TypeScript's own import scanner, so comments and strings never count):
 *
 * 1. Each public entry point reaches, through every file it imports, only the
 *    optional peers listed for it below. The core entry reaches none, so the
 *    SDK loads without any framework installed, and an adapter can't make
 *    another adapter's framework a hidden requirement.
 * 2. Every peer an entry reaches is an optional `peerDependency`, and every
 *    optional peer is reached by some entry (none stale).
 * 3. Source never imports tests, scripts or examples, and has no import cycles.
 *
 *   node scripts/boundaries.ts
 */
import { existsSync, readFileSync, statSync } from 'node:fs';
import { builtinModules } from 'node:module';
import { dirname, relative, resolve } from 'node:path';
import ts from 'typescript';

const PKG = resolve(dirname(new URL(import.meta.url).pathname), '..');
const pkg = JSON.parse(readFileSync(resolve(PKG, 'package.json'), 'utf8'));

/** The optional peers each entry point may reach. */
export const ENTRY_PEERS: Record<string, string[]> = {
  '.': [],
  './langgraph': ['@langchain/core'],
  './adk': ['@google/adk'],
  './claude': ['@anthropic-ai/claude-agent-sdk', 'zod'],
  './openai': ['@openai/agents'],
  './vercel-ai': ['ai'],
  './eve': ['eve'],
  './messages': [],
  './otel': [],
  './strands': ['@strands-agents/sdk'],
  './mastra': ['@mastra/core'],
  './azure': ['@azure/ai-projects', 'openai'],
  './claude-managed-agents': ['@anthropic-ai/sdk'],
  './codex': ['@openai/codex-sdk'],
  './bedrock-agents': ['@aws-sdk/client-bedrock-agent-runtime'],
  './agentforce': [],
  './elevenlabs': [],
  './fin': [],
};

/** Peers no entry imports, with the reason they are declared anyway. */
const UNIMPORTED_PEERS: Record<string, string> = {
  '@langchain/langgraph': 'the LangGraph adapter runs inside a LangGraph app; it imports only @langchain/core',
  '@opentelemetry/api': 'the OTel adapter reads spans from it duck-typed, with no import',
  '@opentelemetry/sdk-trace-base': 'the OTel adapter is a SpanProcessor for it, duck-typed',
};

const BUILTINS = new Set(builtinModules.flatMap((m) => [m, `node:${m}`]));
const packageName = (spec: string) =>
  spec
    .split('/')
    .slice(0, spec.startsWith('@') ? 2 : 1)
    .join('/');

/** The file a relative specifier names: as written, `.js` for `.ts`, or a directory's index. */
function resolveSource(from: string, spec: string): string {
  const base = resolve(dirname(from), spec);
  const candidates = [base, base.replace(/\.js$/, '.ts'), `${base}.ts`, resolve(base, 'index.ts')];
  return candidates.find((c) => existsSync(c) && statSync(c).isFile()) ?? base;
}

function importsOf(file: string): string[] {
  return ts.preProcessFile(readFileSync(file, 'utf8'), true, true).importedFiles.map((f) => f.fileName);
}

export interface Violation {
  rule: string;
  detail: string;
}

export function check(): { violations: Violation[]; reached: Record<string, string[]> } {
  const violations: Violation[] = [];
  const reached: Record<string, string[]> = {};
  const graph = new Map<string, string[]>();
  const peersOf = new Map<string, Set<string>>();

  const visit = (file: string): void => {
    if (graph.has(file)) return;
    const edges: string[] = [];
    const peers = new Set<string>();
    graph.set(file, edges);
    peersOf.set(file, peers);
    for (const spec of importsOf(file)) {
      if (spec.startsWith('.')) {
        const target = resolveSource(file, spec);
        const rel = relative(PKG, target);
        if (!rel.startsWith('src/')) violations.push({ rule: 'source imports outside src/', detail: `${relative(PKG, file)} → ${spec}` });
        edges.push(target);
        visit(target);
      } else if (!BUILTINS.has(spec)) {
        peers.add(packageName(spec));
      }
    }
  };

  const declared = pkg.peerDependencies ?? {};
  const optional = pkg.peerDependenciesMeta ?? {};
  const allReached = new Set<string>();
  for (const [entry, target] of Object.entries<{ types?: string }>(pkg.exports)) {
    if (!target.types) continue;
    const src = resolve(PKG, target.types.replace(/^\.\/dist\//, 'src/').replace(/\.d\.ts$/, '.ts'));
    visit(src);
    const seen = new Set<string>();
    const stack = [src];
    const peers = new Set<string>();
    while (stack.length) {
      const file = stack.pop()!;
      if (seen.has(file)) continue;
      seen.add(file);
      for (const p of peersOf.get(file)!) peers.add(p);
      stack.push(...graph.get(file)!);
    }
    reached[entry] = [...peers].sort();
    const allowed = ENTRY_PEERS[entry];
    if (!allowed) {
      violations.push({ rule: 'entry point with no peer rule', detail: `${entry}: add it to ENTRY_PEERS in scripts/boundaries.ts` });
      continue;
    }
    for (const p of peers) {
      allReached.add(p);
      if (!allowed.includes(p)) violations.push({ rule: 'entry reaches a peer it may not', detail: `${entry} reaches ${p}` });
      if (!(p in declared)) violations.push({ rule: 'import of an undeclared package', detail: `${entry} imports ${p}, not in peerDependencies` });
      else if (!optional[p]?.optional) violations.push({ rule: 'peer not optional', detail: `${p} must be optional in peerDependenciesMeta` });
    }
  }
  for (const entry of Object.keys(ENTRY_PEERS)) {
    if (!(entry in pkg.exports)) violations.push({ rule: 'stale peer rule', detail: `${entry} is not an entry point` });
  }
  for (const p of Object.keys(declared)) {
    if (!allReached.has(p) && !(p in UNIMPORTED_PEERS)) violations.push({ rule: 'stale peer', detail: `${p} is a peer no entry imports` });
  }

  // Cycles, by depth-first search over the source graph.
  const state = new Map<string, 'open' | 'done'>();
  const path: string[] = [];
  const dfs = (file: string): void => {
    state.set(file, 'open');
    path.push(file);
    for (const next of graph.get(file) ?? []) {
      if (state.get(next) === 'open') {
        const cycle = [...path.slice(path.indexOf(next)), next].map((f) => relative(PKG, f));
        violations.push({ rule: 'import cycle', detail: cycle.join(' → ') });
      } else if (!state.has(next)) dfs(next);
    }
    path.pop();
    state.set(file, 'done');
  };
  for (const file of graph.keys()) if (!state.has(file)) dfs(file);

  return { violations, reached };
}

if (import.meta.main) {
  const { violations, reached } = check();
  if (process.argv.includes('--list')) for (const [entry, peers] of Object.entries(reached)) console.info(`${entry.padEnd(26)} ${peers.join(', ') || '-'}`);
  for (const v of violations) console.error(`${v.rule}: ${v.detail}`);
  if (violations.length) process.exit(1);
  console.info(`Import boundaries hold for ${Object.keys(reached).length} entry points`);
}
