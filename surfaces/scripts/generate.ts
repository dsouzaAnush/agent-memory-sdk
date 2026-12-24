// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

// One spec in, every developer surface out, all targets at once.
//
//   typescript/spec/openapi.yaml
//     + typescript/spec/forge-overlay.yaml   group.method ids (shared with the SDK)
//     + spec/coverage-overlay.yaml           operations the CLI has and the spec lacks yet
//     + spec/cli-overlay.yaml                CLI hints (x-agent-memory-cli)
//     + spec/docs-overlay.yaml               docs hints (x-agent-memory-docs)
//   -> one overlaid JSON document
//   -> in parallel:
//        mcp    forge --target mcp                    out/mcp
//        cli    forge --target wasm://plugins/cli     out/cli
//        docs   forge --target wasm://plugins/docs    out/docs
//
// The TypeScript SDK's generated layer stays where it is (typescript/src/generated,
// `npm run generate` there), because the SDK ships it. Never hand-edit out/.
import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { parse } from 'yaml';

const run = promisify(execFile);
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const BIN = join(ROOT, 'node_modules/.bin');
const SPEC = resolve(ROOT, '../typescript/spec/openapi.yaml');
const OVERLAYS = [
  resolve(ROOT, '../typescript/spec/forge-overlay.yaml'),
  join(ROOT, 'spec/coverage-overlay.yaml'),
  join(ROOT, 'spec/cli-overlay.yaml'),
  join(ROOT, 'spec/docs-overlay.yaml'),
].filter((file) => existsSync(file));

type Job = { name: string; target: string | { plugin: string } };
const JOBS: Job[] = [
  { name: 'mcp', target: 'mcp' },
  { name: 'cli', target: { plugin: 'plugins/cli/plugin.ts' } },
  { name: 'docs', target: { plugin: 'plugins/docs/plugin.ts' } },
];

const work = mkdtempSync(join(tmpdir(), 'surfaces-'));
try {
  const overlaid = await run(join(BIN, 'forge'), ['openapi', 'overlay', SPEC, ...OVERLAYS], { maxBuffer: 64 << 20 });
  const document = join(work, 'openapi.json');
  writeFileSync(document, JSON.stringify(parse(overlaid.stdout)));
  writeFileSync(join(ROOT, 'out/openapi.json'), JSON.stringify(parse(overlaid.stdout), null, 2) + '\n');

  const started = performance.now();
  const results = await Promise.allSettled(
    JOBS.filter((job) => typeof job.target === 'string' || existsSync(join(ROOT, job.target.plugin))).map(async (job) => {
      const t0 = performance.now();
      let target: string;
      if (typeof job.target === 'string') target = job.target;
      else {
        const wasm = join(work, `${job.name}.wasm`);
        await run(join(BIN, 'forge-plugin'), ['build', join(ROOT, job.target.plugin), '--out', wasm], { cwd: ROOT });
        target = `wasm://${wasm}`;
      }
      const out = join(ROOT, 'out', job.name);
      rmSync(out, { recursive: true, force: true });
      await run(join(BIN, 'forge'), ['generate', '--input', document, '--target', target, '--out', out]);
      return `${job.name.padEnd(5)} ${relative(ROOT, out)}  ${Math.round(performance.now() - t0)} ms`;
    }),
  );
  let failed = false;
  for (const result of results) {
    if (result.status === 'fulfilled') console.log(result.value);
    else {
      failed = true;
      const error = result.reason as Error & { stderr?: string };
      console.error(error.stderr || error.message);
    }
  }
  console.log(`all surfaces in ${Math.round(performance.now() - started)} ms`);
  if (failed) process.exitCode = 1;
} finally {
  rmSync(work, { recursive: true, force: true });
}
