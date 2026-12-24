// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

// Port of contract_tests/context_pack_contract.py, the get_context_pack
// contract every Python adapter passes. Run against the shared runtime through
// the OpenAI adapter's tool, so every TypeScript adapter (they all answer the
// pack tool with ContextRuntime.getContextPack) is held to it.
import { Agent, RunContext, setTracingDisabled } from '@openai/agents';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { CONTEXT_PACK_INSTRUCTION } from '../src/index.ts';
import { OpenAIAdapter } from '../src/openai/index.ts';
import { quietLogger, startFakeBeacon, testAuth } from './fake-beacon.ts';

beforeAll(() => setTracingDisabled(true));

const PACK = { plan: { name: 'Gold PPO', deductible: 500 } };
const PARSED_ENTRY = 'id:PlanRules\ndescription:Plan rules\nversion:9\ndataNeeds:[{name:plan,description:plan doc}]';
const UNPARSEABLE_ENTRY = 'id:PlanRules\ndescription:no version line here';

let stop: (() => Promise<void>) | undefined;
afterEach(() => stop?.());

async function harness() {
  const packs: Array<Record<string, unknown>> = [];
  const pack: Record<string, unknown> = { ...PACK };
  let packStatus = 200;
  const fake = await startFakeBeacon({
    packs,
    pack,
    script: (req) => (req.method === 'POST' && req.path === '/api/v1/agentic/context' ? packStatus : 200),
  });
  stop = fake.close;
  // TTL 0: every instructions call refetches the catalog, as load_catalog does in Python.
  const adapter = new OpenAIAdapter({ agentId: 'test-agent', fetch: fake.fetch, logger: quietLogger, contextPackCatalogTtlMs: 0 });
  const auth = testAuth('alice', 'test-agent');
  const packReads = () => fake.seen.filter((s) => s.method === 'POST' && s.path === '/api/v1/agentic/context');
  const listReads = () => fake.seen.filter((s) => s.path === '/api/v1/agentic/runtime-context-packs');
  return {
    adapter,
    packReads,
    listReads,
    setPack(value: Record<string, unknown>, status = 200) {
      for (const key of Object.keys(pack)) delete pack[key];
      Object.assign(pack, value);
      packStatus = status;
    },
    makeTool: (ids: string[]) => adapter.makeGetContextPackTool(ids, 'ses-1', undefined, { auth }),
    invoke: async (tool: ReturnType<OpenAIAdapter['makeGetContextPackTool']>, args: Record<string, unknown>) =>
      JSON.parse((await tool.invoke(new RunContext(), JSON.stringify({ params: '', context_pack_version: null, ...args }))) as string),
    async loadCatalog(list: Array<Record<string, unknown>>) {
      packs.length = 0;
      packs.push(...list);
      await adapter.instructionsProvider('', 'ses-1', undefined, { auth })(new RunContext(), new Agent({ name: 'a' }));
    },
    catalog: async () => adapter.runtime.catalogFor((await adapter.runtime.resolve('ses-1', { auth })).conn),
  };
}

describe('context-pack tool contract', () => {
  it('the instruction is the shared core text and carries the versioning rules', () => {
    expect(CONTEXT_PACK_INSTRUCTION).toContain('context_pack_version');
    expect(CONTEXT_PACK_INSTRUCTION).toContain('version_expired');
  });

  it('ok binds the owner server-side and returns the payload', async () => {
    const h = await harness();
    const result = await h.invoke(h.makeTool(['PlanRules', 'Claims']), { context_pack_id: 'PlanRules' });
    expect(result).toMatchObject({ status: 'ok', context: PACK });
    expect(h.packReads()).toHaveLength(1);
    expect(h.packReads()[0]!.body).toMatchObject({ conversation_id: 'ses-1', owner_id: 'alice', agent_id: 'test-agent', context_pack: 'PlanRules' });
  });

  it('an invalid pack never calls Beacon', async () => {
    const h = await harness();
    const tool = h.makeTool(['PlanRules']);
    expect((await h.invoke(tool, { context_pack_id: 'PlanRules' })).status).toBe('ok');
    expect(await h.invoke(tool, { context_pack_id: 'Nope' })).toMatchObject({ status: 'invalid_pack', valid_pack_ids: ['PlanRules'] });
    expect(h.packReads()).toHaveLength(1);
  });

  it('a Beacon failure degrades to not_ready, naming only the error type', async () => {
    const h = await harness();
    h.setPack({}, 405);
    const result = await h.invoke(h.makeTool(['PlanRules']), { context_pack_id: 'PlanRules' });
    expect(result.status).toBe('not_ready');
    expect(result.detail).toContain('IngestionError');
  });

  it.each([
    [5, 5],
    [null, undefined],
  ])('context_pack_version %s reaches the client as %s', async (version, expected) => {
    const h = await harness();
    await h.invoke(h.makeTool(['PlanRules']), { context_pack_id: 'PlanRules', context_pack_version: version });
    expect(h.packReads()[0]!.body.context_pack_version).toBe(expected);
  });

  it.each([
    [PARSED_ENTRY, 9],
    [UNPARSEABLE_ENTRY, null],
  ])('a version mismatch maps to version_expired (%#)', async (entry, latest) => {
    const h = await harness();
    h.setPack({ userContext: [{ sourceType: 'contextPack', entry }] });
    const tool = h.makeTool(['PlanRules']);
    const catalog = await h.catalog();
    catalog.versions.set('PlanRules', 3);
    const result = await h.invoke(tool, { context_pack_id: 'PlanRules', context_pack_version: 3 });
    expect(result).toMatchObject({ status: 'version_expired', context_pack_id: 'PlanRules', requested_version: 3, latest_version: latest, latest: entry });
    if (latest === null) expect(catalog.versions.has('PlanRules')).toBe(false);
    else expect(catalog.versions.get('PlanRules')).toBe(latest);
  });

  it('the fetched catalog is the tool allowlist, and tool calls never refetch it', async () => {
    const h = await harness();
    const tool = h.makeTool(['PlanRules']);
    await h.loadCatalog([{ contextPackId: 'Claims', description: '' }]);
    const lists = h.listReads().length;
    expect((await h.invoke(tool, { context_pack_id: 'Claims' })).status).toBe('ok');
    const stale = await h.invoke(tool, { context_pack_id: 'PlanRules' });
    expect(['invalid_pack', 'pack_removed']).toContain(stale.status);
    expect(stale.valid_pack_ids).toEqual(['Claims']);
    expect(h.listReads()).toHaveLength(lists);
  });

  it('the catalog block carries pack versions', async () => {
    const h = await harness();
    await h.loadCatalog([{ contextPackId: 'PlanRules', description: 'plan rules', version: 7, dataNeeds: [] }]);
    expect((await h.catalog()).block).toContain('"version": 7');
  });

  it('a pack dropped from a refreshed catalog is pack_removed until relisted', async () => {
    const h = await harness();
    const tool = h.makeTool(['PlanRules']);
    const both = [
      { contextPackId: 'Claims', description: '' },
      { contextPackId: 'PlanRules', description: '' },
    ];
    await h.loadCatalog(both);
    await h.loadCatalog([{ contextPackId: 'Claims', description: '' }]);
    expect(await h.invoke(tool, { context_pack_id: 'PlanRules' })).toMatchObject({ status: 'pack_removed', valid_pack_ids: ['Claims'] });
    expect(h.packReads()).toHaveLength(0);
    await h.loadCatalog(both);
    expect((await h.invoke(tool, { context_pack_id: 'PlanRules' })).status).toBe('ok');
  });

  it.each([404, 410])('a %s from the pack read is pack_removed, and the next call short-circuits', async (status) => {
    const h = await harness();
    const tool = h.makeTool(['PlanRules']);
    await h.loadCatalog([
      { contextPackId: 'Claims', description: '' },
      { contextPackId: 'PlanRules', description: '' },
    ]);
    h.setPack({}, status);
    expect(await h.invoke(tool, { context_pack_id: 'PlanRules' })).toMatchObject({ status: 'pack_removed', valid_pack_ids: ['Claims'] });
    expect((await h.invoke(tool, { context_pack_id: 'PlanRules' })).status).toBe('pack_removed');
    expect(h.packReads()).toHaveLength(1);
    expect((await h.catalog()).block).not.toContain('"PlanRules"');
  });

  it.each([
    [9, 12],
    [null, 12],
    [15, 15],
  ])('after a catalog fetch, model version %s is sent as %s', async (version, expected) => {
    const h = await harness();
    const tool = h.makeTool(['PlanRules']);
    await h.loadCatalog([{ contextPackId: 'PlanRules', description: '', version: 12 }]);
    await h.invoke(tool, { context_pack_id: 'PlanRules', context_pack_version: version });
    expect(h.packReads()[0]!.body.context_pack_version).toBe(expected);
  });

  it('an ok result carries the version it was read at; an unpinned read has none', async () => {
    const h = await harness();
    const tool = h.makeTool(['PlanRules', 'Claims']);
    await h.loadCatalog([
      { contextPackId: 'PlanRules', description: '', version: 12 },
      { contextPackId: 'Claims', description: '' },
    ]);
    expect(await h.invoke(tool, { context_pack_id: 'PlanRules', context_pack_version: 9 })).toMatchObject({ status: 'ok', context_pack_version: 12 });
    const unpinned = await h.invoke(tool, { context_pack_id: 'Claims' });
    expect(unpinned.status).toBe('ok');
    expect(unpinned).not.toHaveProperty('context_pack_version');
  });

  it('a refresh flags a republished pack until the next refresh', async () => {
    const h = await harness();
    h.makeTool(['PlanRules']);
    const catalog = await h.catalog();
    const entries = () => JSON.parse(catalog.block.split('\n').slice(1).join('\n'));
    const v9 = [
      { contextPackId: 'PlanRules', description: '', version: 9 },
      { contextPackId: 'Claims', description: '', version: 3 },
    ];
    const v12 = [
      { contextPackId: 'PlanRules', description: '', version: 12 },
      { contextPackId: 'Claims', description: '', version: 3 },
    ];
    await h.loadCatalog(v9);
    expect(entries().PlanRules.notice).toBeUndefined();
    await h.loadCatalog(v12);
    expect(entries().PlanRules.notice).toContain('9 -> 12');
    expect(entries().Claims.notice).toBeUndefined();
    await h.loadCatalog(v12);
    expect(entries().PlanRules.notice).toBeUndefined();
  });
});
