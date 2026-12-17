// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

// Parity check: is every public name of the Python reference SDK ported?
//
// spec/sdk-surface.json (generated from Python by scripts/sdk_surface.py) lists
// every public symbol and method. parity.json maps each one to its TypeScript
// export, or marks it not applicable with a reason. This script reads the real
// exports of each package entry point with the TypeScript compiler (types
// included, no framework SDK loaded) and reports:
//
//   unmapped  a Python name parity.json says nothing about (new upstream work)
//   missing   a mapped name the TypeScript entry point does not export
//   method    a Python method with no TypeScript counterpart on the mapped class
//   stale     a parity.json entry for a name Python no longer exports
//   todo      a package scaffolded by `npm run scaffold` whose stubs are not ported yet
//
// A port that exists but is behind Python is marked `pending` with what is
// left: it is listed on every run but does not fail it.
//
//   npm run parity           # report; exit 1 on any gap
//   npm run scaffold -- agentic_context_x   # start a port of a new Python adapter
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const HERE = dirname(fileURLToPath(import.meta.url));
const PKG = resolve(HERE, '..');
const ROOT = resolve(PKG, '..');

export type Kind = 'class' | 'protocol' | 'error' | 'function' | 'constant' | 'reexport' | 'unknown';
export interface PySymbol { kind: Kind; methods?: string[]; from?: string }
export interface Surface { packages: Record<string, { symbols: Record<string, PySymbol> }> }

/** `{ ts }` ports a name, `{ na }` explains why it has no TypeScript form. */
export type Port = { ts: string; methods?: Record<string, string | { na: string } | { pending: string }> } | { na: string };
export interface ParityMap {
  packages: Record<string, { entry: string | null; na?: string; todo?: string; pending?: string; symbols?: Record<string, Port> }>;
}

export interface Gap { kind: 'unmapped' | 'missing' | 'method' | 'stale' | 'todo'; where: string; detail: string }
export interface Pending { where: string; detail: string }

export const SURFACE = resolve(PKG, 'spec/sdk-surface.json');
export const PARITY = resolve(PKG, 'parity.json');
export const camel = (snake: string) => snake.replace(/_([a-z0-9])/g, (_, c: string) => c.toUpperCase());

function exportsOf(entries: string[]): Map<string, Map<string, Set<string>>> {
  const program = ts.createProgram(entries, {
    allowImportingTsExtensions: true,
    module: ts.ModuleKind.NodeNext,
    moduleResolution: ts.ModuleResolutionKind.NodeNext,
    target: ts.ScriptTarget.ES2022,
    noEmit: true,
    skipLibCheck: true,
  });
  const checker = program.getTypeChecker();
  const out = new Map<string, Map<string, Set<string>>>();
  for (const entry of entries) {
    const file = program.getSourceFile(entry);
    const moduleSymbol = file && checker.getSymbolAtLocation(file);
    const names = new Map<string, Set<string>>();
    for (const sym of moduleSymbol ? checker.getExportsOfModule(moduleSymbol) : []) {
      const target = sym.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(sym) : sym;
      const members = new Set<string>();
      const decl = target.valueDeclaration ?? target.declarations?.[0];
      if (decl) {
        // Instance members for classes and interfaces, static members for classes.
        const declared = checker.getDeclaredTypeOfSymbol(target);
        for (const p of checker.getPropertiesOfType(declared)) members.add(p.name);
        if (target.flags & ts.SymbolFlags.Class) {
          for (const p of checker.getPropertiesOfType(checker.getTypeOfSymbolAtLocation(target, decl))) members.add(p.name);
        }
      }
      names.set(sym.name, members);
    }
    out.set(entry, names);
  }
  return out;
}

export function checkParity(
  surface: Surface = JSON.parse(readFileSync(SURFACE, 'utf8')),
  map: ParityMap = JSON.parse(readFileSync(PARITY, 'utf8')),
  pending?: Pending[],
): Gap[] {
  const pkgJson = JSON.parse(readFileSync(resolve(PKG, 'package.json'), 'utf8')) as {
    exports: Record<string, { types: string }>;
  };
  // Exports point at the build (dist/x.d.ts); parity reads the source (src/x.ts).
  const entryFile = (entry: string) =>
    resolve(PKG, pkgJson.exports[entry]!.types.replace(/^\.\/dist\//, './src/').replace(/\.d\.ts$/, '.ts'));
  const entries = [
    ...new Set(Object.values(map.packages).flatMap((p) => (p.entry && pkgJson.exports[p.entry] ? [entryFile(p.entry)] : []))),
  ];
  const exported = exportsOf(entries);
  const gaps: Gap[] = [];

  for (const [pkg, { symbols }] of Object.entries(surface.packages)) {
    const mapped = map.packages[pkg];
    if (!mapped) {
      gaps.push({ kind: 'unmapped', where: pkg, detail: 'Python package with no entry in parity.json' });
      continue;
    }
    if (mapped.na) continue;
    if (mapped.pending) {
      pending?.push({ where: pkg, detail: mapped.pending });
      continue;
    }
    if (mapped.todo) gaps.push({ kind: 'todo', where: pkg, detail: mapped.todo });
    if (mapped.entry && !pkgJson.exports[mapped.entry]) {
      gaps.push({ kind: 'missing', where: pkg, detail: `package.json has no "${mapped.entry}" entry point` });
      continue;
    }
    const names = mapped.entry ? exported.get(entryFile(mapped.entry))! : new Map<string, Set<string>>();
    for (const [name, py] of Object.entries(symbols)) {
      const where = `${pkg}.${name}`;
      const port = mapped.symbols?.[name];
      if (!port) {
        // A re-export is ported wherever its home package ports it.
        if (py.kind !== 'reexport') gaps.push({ kind: 'unmapped', where, detail: `Python ${py.kind}` });
        continue;
      }
      if ('na' in port) continue;
      const members = names.get(port.ts);
      if (!members) {
        gaps.push({ kind: 'missing', where, detail: `${mapped.entry} does not export ${port.ts}` });
        continue;
      }
      for (const method of py.methods ?? []) {
        const override = port.methods?.[method];
        if (override && typeof override === 'object') {
          if ('pending' in override) pending?.push({ where: `${where}.${method}`, detail: override.pending });
          continue;
        }
        const tsName = override ?? camel(method);
        if (!members.has(tsName)) gaps.push({ kind: 'method', where: `${where}.${method}`, detail: `${port.ts}.${tsName} not found` });
      }
      for (const method of Object.keys(port.methods ?? {})) {
        if (!(py.methods ?? []).includes(method)) gaps.push({ kind: 'stale', where: `${where}.${method}`, detail: 'Python no longer has this method' });
      }
    }
    for (const name of Object.keys(mapped.symbols ?? {})) {
      if (!(name in symbols)) gaps.push({ kind: 'stale', where: `${pkg}.${name}`, detail: 'Python no longer exports this name' });
    }
  }
  for (const pkg of Object.keys(map.packages)) {
    if (!(pkg in surface.packages)) gaps.push({ kind: 'stale', where: pkg, detail: 'Python no longer has this package' });
  }
  return gaps;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const pending: Pending[] = [];
  const gaps = checkParity(undefined, undefined, pending);
  for (const g of gaps) console.log(`${g.kind.padEnd(8)} ${g.where}  ${g.detail}`);
  for (const p of pending) console.log(`pending  ${p.where}  ${p.detail}`);
  console.log(
    gaps.length
      ? `\n${gaps.length} parity gaps`
      : `TypeScript SDK matches the Python surface${pending.length ? `, except ${pending.length} pending ports` : ''}`,
  );
  process.exit(gaps.length ? 1 : 0);
}
