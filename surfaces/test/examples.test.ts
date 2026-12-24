// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

// OpenAPI `example`/`examples` reach the generated surfaces: generate.ts stamps them as
// x-agent-memory-example, and the docs and CLI plugins prefer them over placeholders.
// Runs the real plugins on test/fixtures/examples.yaml, so it holds before the spec has examples.
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { EXAMPLE } from '../plugins/shared/facts.js';
import { run, stamp, stampExamples, wasmFor } from '../scripts/generate.js';
import { ROOT } from './spec.js';

type Node = { [key: string]: any };

describe('stampExamples', () => {
  it('copies example, the first of an examples array, and the first Example Object value', () => {
    const document: Node = {
      paths: {
        '/x': {
          parameters: [{ name: 'a', in: 'query', examples: { first: { value: 1 }, second: { value: 2 } } }],
          get: {
            parameters: [{ name: 'b', in: 'query', schema: { type: 'string', example: 'bee' } }],
            responses: { '200': { content: { 'application/json': { example: { ok: true }, schema: { type: 'object' } } } } },
          },
        },
      },
      components: {
        schemas: {
          Thing: {
            type: 'object',
            example: { id: 'thing-1' },
            properties: {
              id: { type: 'string', examples: ['first', 'second'] },
              // A property called `example`: its schema is stamped, the properties map is not.
              example: { type: 'string', example: 'inner' },
              tags: { type: 'array', items: { type: 'string', example: 'tag' } },
            },
          },
        },
      },
    };
    stampExamples(document);
    const thing = document.components.schemas.Thing;
    expect(thing[EXAMPLE]).toEqual({ id: 'thing-1' });
    expect(thing.properties.id[EXAMPLE]).toBe('first');
    expect(thing.properties.example[EXAMPLE]).toBe('inner');
    expect(thing.properties[EXAMPLE]).toBeUndefined();
    expect(thing.properties.tags.items[EXAMPLE]).toBe('tag');
    expect(document.paths['/x'].parameters[0][EXAMPLE]).toBe(1);
    expect(document.paths['/x'].get.parameters[0].schema[EXAMPLE]).toBe('bee');
    expect(document.paths['/x'].get.responses['200'].content['application/json'][EXAMPLE]).toEqual({ ok: true });
  });

  it('keeps an x-agent-memory-example the spec sets itself', () => {
    const document: Node = { paths: {}, components: { schemas: { A: { example: 'spec', [EXAMPLE]: 'explicit' } } } };
    stampExamples(document);
    expect(document.components.schemas.A[EXAMPLE]).toBe('explicit');
  });
});

describe('plugins use the stamped examples', () => {
  const scratch = mkdtempSync(join(ROOT, 'test/.examples-'));
  afterAll(() => rmSync(scratch, { recursive: true, force: true }));
  const read = (dir: string, pattern: RegExp): string => {
    const files = readdirSync(join(scratch, dir), { recursive: true, encoding: 'utf8' }).filter((f) => pattern.test(f));
    expect(files, `${dir}: ${pattern}`).toHaveLength(1);
    return readFileSync(join(scratch, dir, files[0]!), 'utf8');
  };

  beforeAll(async () => {
    const document = parse(readFileSync(join(ROOT, 'test/fixtures/examples.yaml'), 'utf8')) as Node;
    stamp(document);
    const input = JSON.stringify(document);
    await Promise.all(
      (['docs', 'cli'] as const).map(async (name) => {
        const wasm = await wasmFor(name, `plugins/${name}`);
        await run('forge', ['generate', '--input', '-', '--target', `wasm://${wasm}`, '--out', join(scratch, name)], input);
      }),
    );
  }, 120_000);

  it('docs: request.json, response example and query values', () => {
    const page = read('docs', /\.mdx$/);
    const request = /```json request\.json\n([\s\S]*?)\n```/.exec(page)?.[1];
    expect(JSON.parse(request!)).toEqual({ name: 'Order 2041 follow-up', example: 'from-examples-array' });
    const response = /<ResponseExample>\s*```json JSON\n([\s\S]*?)\n```/.exec(page)?.[1];
    expect(JSON.parse(response!)).toEqual({ id: 'thing-1', name: 'Order 2041 follow-up' });
    expect(page).toContain('--url-query "page_size=25"');
    expect(page).toContain('--url-query "label=first-label"');
    expect(page).toContain('url.searchParams.append("page_size", "25");');
    expect(page).toContain('("label", "first-label")');
  });

  it('cli: example flag values', () => {
    const messages = read('cli', /\.md$/);
    expect(messages).toContain('--page-size 25 --label first-label --name "Order 2041 follow-up" --example from-examples-array');
  });
});
