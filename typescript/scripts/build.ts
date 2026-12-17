// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

/**
 * Build the npm package: compile src/ to dist/ (JavaScript + declarations),
 * then copy in the two files the package reads or must carry at runtime.
 *
 *   dist/                         tsc -p tsconfig.build.json
 *   skills/ace-mid-turn-tools/    the SKILL.md AgentContextClient.toolSkillDir() returns
 *   LICENSE.txt                   the repository license, required by "license"
 *
 * Run with `npm run build` (also runs on `npm pack` / `npm publish`).
 */

import { execFileSync } from 'node:child_process';
import { copyFileSync, cpSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const pkg = new URL('..', import.meta.url).pathname;
const repo = join(pkg, '..');

for (const out of ['dist', 'skills', 'LICENSE.txt']) rmSync(join(pkg, out), { recursive: true, force: true });

execFileSync('npx', ['tsc', '-p', 'tsconfig.build.json'], { cwd: pkg, stdio: 'inherit' });

// tsc rewrites relative `.ts` imports to `.js` in emitted JavaScript but not in
// declarations; consumers without allowImportingTsExtensions would reject them.
const relativeTs = /((?:from|import)\s*\(?\s*['"]\.{1,2}\/[^'"]*)\.ts(['"])/g;
const walk = (dir: string): string[] =>
  readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? walk(path) : [path];
  });
for (const file of walk(join(pkg, 'dist')).filter((f) => f.endsWith('.d.ts'))) {
  const text = readFileSync(file, 'utf8');
  const fixed = text.replace(relativeTs, '$1.js$2');
  if (fixed !== text) writeFileSync(file, fixed);
}

// The canonical copy is the one the Python wheel ships; repo/skills/ only symlinks it,
// and npm drops symlinks.
const skill = join(pkg, 'skills', 'ace-mid-turn-tools');
mkdirSync(skill, { recursive: true });
copyFileSync(join(repo, 'src', 'agentic_context', 'skills', 'ace-mid-turn-tools', 'SKILL.md'), join(skill, 'SKILL.md'));
cpSync(join(repo, 'LICENSE.txt'), join(pkg, 'LICENSE.txt'));
