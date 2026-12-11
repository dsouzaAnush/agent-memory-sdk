// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

// Start the TypeScript port of a Python adapter package from spec/sdk-surface.json.
//
//   npm run scaffold -- agentic_context_pydantic_ai [--entry ./pydantic-ai] [--dry-run]
//
// Writes src/adapters/<name>.ts (every public class, method and function as a
// typed stub that throws), test/<name>.test.ts (one it.todo per name), the
// package.json entry point and a parity.json mapping marked `todo`. Parity
// keeps failing with a `todo` gap until you port the stubs and delete the
// `todo` key, so a scaffold can never pass for a port.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { PARITY, SURFACE, camel, type ParityMap, type Port, type Surface } from './parity.ts';

const PKG = resolve(import.meta.dirname, '..');

export interface Scaffold {
  entry: string;
  files: Record<string, string>;
  mapping: ParityMap['packages'][string];
}

export function scaffold(pyPackage: string, surface: Surface, entry?: string): Scaffold {
  const pkg = surface.packages[pyPackage];
  if (!pkg) throw new Error(`${pyPackage} is not in spec/sdk-surface.json; run python scripts/sdk_surface.py`);
  const slug = pyPackage.replace(/^agentic_context_/, '').replace(/_/g, '-');
  entry ??= `./${slug}`;
  const own = Object.entries(pkg.symbols).filter(([, s]) => s.kind !== 'reexport');
  const symbols: Record<string, Port> = {};
  const src: string[] = [
    '// Copyright (c) 2026, Salesforce, Inc.,',
    '// All rights reserved.',
    '// For full license text, see the LICENSE.txt file',
    '',
    `// Port of ${pyPackage} (scaffolded by scripts/scaffold.ts). Replace each stub, add`,
    '// a conformance fixture for the mapping, then delete the `todo` key in parity.json.',
    "import { RuntimeAdapter, type AdapterOptions } from '../runtime.ts';",
    '',
    `const notPorted = (name: string): never => {\n  throw new Error(\`\${name} is not ported from ${pyPackage} yet\`);\n};`,
  ];
  const tests: string[] = [`import { describe, it } from 'vitest';`, '', `describe('${pyPackage} port', () => {`];
  for (const [name, sym] of own) {
    if (sym.kind === 'class' || sym.kind === 'protocol' || sym.kind === 'error') {
      const isAdapter = name.endsWith('Adapter');
      symbols[name] = { ts: name };
      src.push('', `export class ${name}${isAdapter ? ' extends RuntimeAdapter' : ''} {`);
      if (isAdapter) src.push(`  constructor(opts: AdapterOptions) {`, `    super('${name.replace(/Adapter$/, '')}', opts);`, '  }');
      for (const method of sym.methods ?? []) {
        src.push('', `  ${camel(method)}(..._args: unknown[]): never {`, `    return notPorted('${name}.${camel(method)}');`, '  }');
        tests.push(`  it.todo('${name}.${camel(method)}');`);
      }
      src.push('}');
    } else if (sym.kind === 'function') {
      symbols[name] = { ts: camel(name) };
      src.push('', `export function ${camel(name)}(..._args: unknown[]): never {`, `  return notPorted('${camel(name)}');`, '}');
      tests.push(`  it.todo('${camel(name)}');`);
    } else {
      symbols[name] = { ts: name };
      src.push('', `// TODO: copy the value of ${pyPackage}.${name}.`, `export const ${name}: unknown = undefined;`);
    }
  }
  tests.push('});', '');
  return {
    entry,
    files: { [`src/adapters/${slug}.ts`]: `${src.join('\n')}\n`, [`test/${slug}.test.ts`]: tests.join('\n') },
    mapping: { entry, todo: `scaffolded from ${pyPackage}; stubs not ported yet`, symbols },
  };
}

if (process.argv[1] === import.meta.filename) {
  const args = process.argv.slice(2);
  const pyPackage = args.find((a) => !a.startsWith('--'));
  const entryAt = args.indexOf('--entry');
  if (!pyPackage) {
    console.error('usage: npm run scaffold -- <python package> [--entry ./name] [--dry-run]');
    process.exit(2);
  }
  const surface: Surface = JSON.parse(readFileSync(SURFACE, 'utf8'));
  const parity: ParityMap = JSON.parse(readFileSync(PARITY, 'utf8'));
  const existing = parity.packages[pyPackage];
  if (existing && !existing.na) {
    console.error(`${pyPackage} is already mapped in parity.json (entry ${existing.entry}).`);
    process.exit(1);
  }
  const out = scaffold(pyPackage, surface, entryAt >= 0 ? args[entryAt + 1] : undefined);
  const clashes = Object.keys(out.files).filter((f) => existsSync(resolve(PKG, f)));
  if (clashes.length) {
    console.error(`refusing to overwrite: ${clashes.join(', ')}`);
    process.exit(1);
  }
  if (args.includes('--dry-run')) {
    for (const [file, body] of Object.entries(out.files)) console.log(`── ${file}\n${body}`);
    console.log(`── package.json exports["${out.entry}"], parity.json packages["${pyPackage}"]:\n${JSON.stringify(out.mapping, null, 2)}`);
    process.exit(0);
  }
  for (const [file, body] of Object.entries(out.files)) writeFileSync(resolve(PKG, file), body);
  const pkgPath = resolve(PKG, 'package.json');
  const pkgJson = JSON.parse(readFileSync(pkgPath, 'utf8'));
  pkgJson.exports[out.entry] = `./${Object.keys(out.files)[0]}`;
  writeFileSync(pkgPath, `${JSON.stringify(pkgJson, null, 2)}\n`);
  parity.packages[pyPackage] = out.mapping;
  writeFileSync(PARITY, `${JSON.stringify(parity, null, 2)}\n`);
  console.log(`scaffolded ${pyPackage} at ${out.entry}: ${Object.keys(out.files).join(', ')}. Run npm run parity to see what is left.`);
}
