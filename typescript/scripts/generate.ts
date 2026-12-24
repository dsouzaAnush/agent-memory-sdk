// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

// Regenerate src/generated from spec/openapi.yaml with Cloudflare Forge.
//
//   spec/openapi.yaml + spec/forge-overlay.yaml   forge openapi overlay
//     + spec/ts-overlay.yaml                      (TypeScript-only codegen hints)
//     -> JSON                                     forge generate reads JSON only
//     -> src/generated                            forge generate --target ts
//
// The overlay gives each operation a `<group>.<method>` id (conversations.create,
// context.get_pack, ...), which is how Forge names the client's groups and
// methods. Never hand-edit src/generated; run `npm run generate`.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';

const PKG = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SPEC = resolve(PKG, 'spec/openapi.yaml');
const OVERLAY = resolve(PKG, 'spec/forge-overlay.yaml');
const TS_OVERLAY = resolve(PKG, 'spec/ts-overlay.yaml');
const OUT = resolve(PKG, 'src/generated');
const FORGE = resolve(PKG, 'node_modules/.bin/forge');

const overlaid = execFileSync(FORGE, ['openapi', 'overlay', SPEC, OVERLAY, TS_OVERLAY], { encoding: 'utf8' });
const work = mkdtempSync(join(tmpdir(), 'forge-'));
try {
  const json = join(work, 'openapi.json');
  writeFileSync(json, JSON.stringify(parse(overlaid)));
  rmSync(OUT, { recursive: true, force: true });
  execFileSync(FORGE, ['generate', json, '--target', 'ts', '--out', OUT], { stdio: 'inherit' });
  declareTemporal(join(OUT, '_/codec.ts'));
} finally {
  rmSync(work, { recursive: true, force: true });
}

/**
 * Forge's date and date-time codecs call the global `Temporal` (Node 26+), which
 * TypeScript 5.x has no types for. This spec has no date-time fields, so those
 * codecs never run; a module-local declaration lets the file type-check
 * without clashing with real `Temporal` types where a toolchain has them.
 */
function declareTemporal(file: string): void {
  const source = readFileSync(file, 'utf8');
  if (!/\bTemporal\./.test(source) || source.includes('declare const Temporal')) return;
  const marker = '/* eslint-disable */\n';
  const shim =
    '\n// Added by scripts/generate.ts: types for the Temporal global (Node 26+).\n' +
    'declare const Temporal: { Instant: { from(value: string): unknown }; PlainDate: { from(value: string): unknown } };\n';
  writeFileSync(file, source.replace(marker, marker + shim));
}

console.log(`generated ${OUT.slice(PKG.length + 1)} from spec/openapi.yaml`);
