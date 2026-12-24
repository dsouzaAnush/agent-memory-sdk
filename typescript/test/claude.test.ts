// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

// Mirrors adapters/claude/tests/test_adapter.py.
import { appendFileSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { HookCallbackMatcher, HookInput, Options } from '@anthropic-ai/claude-agent-sdk';
import { afterEach, describe, expect, it } from 'vitest';
import { ClaudeAdapter, type Hooks } from '../src/claude/index.ts';
import { CONTEXT_PACK_INSTRUCTION, CONTEXT_PACK_LIST_MARKER, type AdapterOptions } from '../src/index.ts';
import { deliveryRecorder, quietLogger, startFakeBeacon, testAuth, testUserAuth, type FakeBeaconOptions } from './fake-beacon.ts';

const CONTEXT = { userContext: [{ sourceType: 'ProfileFact', entry: 'Gold tier' }] };
const PACKS = [{ contextPackId: 'PlanRules', description: 'Refund rules', version: 3, dataNeeds: [] }];
const signal = { signal: new AbortController().signal };

let stop: (() => Promise<void>) | undefined;
afterEach(() => stop?.());

async function setup(fakeOpts: FakeBeaconOptions = {}, opts: Partial<AdapterOptions> = {}) {
  const fake = await startFakeBeacon(fakeOpts);
  stop = fake.close;
  const sent = deliveryRecorder();
  const adapter = new ClaudeAdapter({ agentId: 'support-bot', fetch: fake.fetch, logger: quietLogger, callbacks: sent.callbacks, ...opts });
  return { fake, adapter, sent };
}

/** A transcript file the Stop hook reads, one JSONL entry per line. */
function transcript() {
  const path = join(mkdtempSync(join(tmpdir(), 'ace-claude-')), 'sdk-1.jsonl');
  writeFileSync(path, '');
  const line = (type: 'user' | 'assistant', uuid: string, content: unknown, id?: string) =>
    appendFileSync(path, `${JSON.stringify({ type, uuid, timestamp: '2026-11-04T12:00:00Z', message: { role: type, content, ...(id && { id }) } })}\n`);
  return { path, line };
}

const fire = (hooks: Hooks, event: 'UserPromptSubmit' | 'Stop' | 'PreCompact', input: Record<string, unknown> = {}) =>
  hooks[event]!.at(-1)!.hooks[0]!({ hook_event_name: event, session_id: 'sdk-1', cwd: '/proj', ...input } as HookInput, undefined, signal);

const additional = (out: any): string | undefined => out?.hookSpecificOutput?.additionalContext;

describe('hooks', () => {
  it('Stop ingests the new transcript lines, with last_assistant_message as the reply', async () => {
    const { adapter, sent } = await setup({}, { contextMode: 'manual' });
    const hooks = adapter.hooks('ses-1', undefined, { auth: testAuth('alice') });
    const t = transcript();
    t.line('user', 'u1', 'Where is order 1042?');
    t.line('assistant', 'a1', [{ type: 'text', text: 'Checking.' }], 'm1');
    t.line('assistant', 'a2', [{ type: 'tool_use', id: 'toolu_1', name: 'lookup', input: { order: 1042 } }], 'm1');
    t.line('user', 'u2', [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'late' }]);
    t.line('assistant', 'a3', [{ type: 'text', text: 'It is late.' }], 'm2');
    await fire(hooks, 'Stop', { transcript_path: t.path, last_assistant_message: 'It is late.' });

    t.line('user', 'u3', 'Thanks');
    t.line('assistant', 'a4', [{ type: 'text', text: 'Anytime.' }], 'm3');
    await fire(hooks, 'Stop', { transcript_path: t.path, last_assistant_message: 'Anytime.' });
    await adapter.close();

    const [first, second] = sent.delivered;
    expect(first!.map((r) => [r.event_type, r.participant_id, r.event_id])).toEqual([
      ['user_message', 'alice', 'u1'],
      ['agent_reasoning', 'support-bot', 'a1'],
      ['tool_call', 'support-bot', 'toolu_1'],
      ['tool_result', 'support-bot', 'u2-toolu_1'],
      ['agent_response', 'support-bot', expect.stringMatching(/^msg-[0-9a-f]{8}$/)],
    ]);
    expect(new Set(first!.map((r) => r.interaction_id))).toEqual(new Set(['turn-ses-1-u1']));
    expect(second!.map((r) => [r.event_type, r.content])).toEqual([
      ['user_message', 'Thanks'],
      ['agent_response', 'Anytime.'],
    ]);
  });

  it('drops a reasoning step that repeats the final reply', async () => {
    const { adapter, sent } = await setup({}, { contextMode: 'manual' });
    const t = transcript();
    t.line('user', 'u1', 'hi');
    t.line(
      'assistant',
      'a1',
      [
        { type: 'text', text: 'Done.' },
        { type: 'tool_use', id: 't1', name: 'x', input: {} },
      ],
      'm1',
    );
    await adapter.push('ses-1', { session_id: 'sdk-1', transcript_path: t.path, last_assistant_message: ' Done. ' }, { auth: testAuth('alice') });
    await adapter.close();
    expect(sent.delivered[0]!.map((r) => r.event_type)).toEqual(['user_message', 'tool_call', 'agent_response']);
  });

  it('UserPromptSubmit seeds context once in auto mode, with the catalog', async () => {
    const { adapter } = await setup({ context: CONTEXT });
    const hooks = adapter.hooks('ses-1', undefined, { auth: testAuth('alice') });
    const first = additional(await fire(hooks, 'UserPromptSubmit'));
    expect(first).toContain('Gold tier');
    expect(first).toContain(`${CONTEXT_PACK_LIST_MARKER}\n{}`);
    // The catalog was not confirmed by a Stop, so it rides again; the context does not.
    const second = additional(await fire(hooks, 'UserPromptSubmit'));
    expect(second).toBe(`${CONTEXT_PACK_LIST_MARKER}\n{}`);
    await adapter.close();
  });

  it('attaches the instruction and catalog once per conversation, again after a compaction', async () => {
    const { fake, adapter } = await setup({ packs: PACKS, systemPrompt: 'SERVER PACK PROMPT' }, { contextMode: 'manual' });
    const hooks = adapter.hooks('ses-1', undefined, { auth: testAuth('alice') });
    const catalog = `${CONTEXT_PACK_LIST_MARKER}\n{"PlanRules": {"description": "Refund rules", "dataNeeds": [], "version": 3}}`;

    expect(additional(await fire(hooks, 'UserPromptSubmit'))).toBe(`SERVER PACK PROMPT\n\n${catalog}`);
    await fire(hooks, 'Stop');
    expect(await fire(hooks, 'UserPromptSubmit')).toEqual({});
    // Another Claude conversation on the same session gets them too.
    expect(additional(await fire(hooks, 'UserPromptSubmit', { session_id: 'sdk-2' }))).toBe(`SERVER PACK PROMPT\n\n${catalog}`);
    await fire(hooks, 'PreCompact');
    expect(additional(await fire(hooks, 'UserPromptSubmit'))).toBe(`SERVER PACK PROMPT\n\n${catalog}`);
    await adapter.close();
    expect(fake.seen.filter((s) => s.path === '/api/v1/agentic/runtime-context-packs')).toHaveLength(1);
  });

  it('skips the instruction when the system prompt already has it', async () => {
    const { adapter } = await setup({ packs: PACKS }, { contextMode: 'manual' });
    const hooks = adapter.hooks('ses-1', undefined, {
      auth: testAuth('alice'),
      systemPrompt: { type: 'preset', preset: 'claude_code', append: `Be brief.\n${CONTEXT_PACK_INSTRUCTION}` },
    });
    expect(additional(await fire(hooks, 'UserPromptSubmit'))).toMatch(new RegExp(`^\\${CONTEXT_PACK_LIST_MARKER.slice(0, -1)}`));
    await adapter.close();
  });

  it('keeps your hooks and replaces its own on re-wiring', async () => {
    const { adapter } = await setup();
    const mine: HookCallbackMatcher = { hooks: [async () => ({})] };
    const auth = testAuth('alice');
    const once = adapter.hooks('ses-1', undefined, { auth, existingHooks: { Stop: [mine] } });
    const twice = adapter.hooks('ses-1', undefined, { auth, existingHooks: once });
    expect(twice.Stop).toHaveLength(2);
    expect(twice.Stop![0]).toBe(mine);
    expect(twice.UserPromptSubmit).toHaveLength(1);
    expect(twice.PreCompact).toHaveLength(1);
  });
});

describe('applyTo', () => {
  it('adds the server, both tools and the hooks without touching the system prompt', async () => {
    const { adapter } = await setup();
    const auth = testAuth('alice');
    const base: Options = {
      model: 'claude-sonnet-5-5',
      systemPrompt: 'Be brief.',
      allowedTools: ['Read'],
      mcpServers: { files: { type: 'stdio', command: 'x' } },
    };
    const options = adapter.applyTo(base, 'ses-1', undefined, { auth });
    expect(Object.keys(options.mcpServers!)).toEqual(['files', 'context']);
    expect(options.allowedTools).toEqual(['Read', 'mcp__context__get_context_pack', 'mcp__context__recall_customer_context']);
    expect(options.systemPrompt).toBe('Be brief.');
    expect(Object.keys(options.hooks!).sort()).toEqual(['PreCompact', 'Stop', 'UserPromptSubmit']);
    expect(base.allowedTools).toEqual(['Read']);

    const again = adapter.applyTo(options, 'ses-1', undefined, { auth });
    expect(again.allowedTools).toEqual(options.allowedTools);
    expect(again.hooks!.Stop).toHaveLength(1);
    // Re-keying drops the earlier memory server and its tools.
    const moved = adapter.applyTo(again, 'ses-1', undefined, { auth, serverName: 'memory' });
    expect(Object.keys(moved.mcpServers!)).toEqual(['files', 'memory']);
    expect(moved.allowedTools).toEqual(['Read', 'mcp__memory__get_context_pack', 'mcp__memory__recall_customer_context']);
    expect(() => adapter.applyTo(base, 'ses-1', undefined, { auth, serverName: 'files' })).toThrow(/overwrite an existing MCP server keyed "files"/);
  });
});

describe('tools', () => {
  const text = (out: any) => JSON.parse(out.content[0].text);

  it('recall reads the bound owner and answers an empty context when there is none', async () => {
    const { adapter } = await setup({ context: CONTEXT }, { contextMode: 'manual' });
    const auth = testAuth('alice');
    const [recall] = adapter.defaultTools(undefined, undefined, { auth });
    // No session yet for this owner.
    expect(text(await recall!.handler({ topic: '' }, undefined))).toEqual({ userContext: [] });
    await adapter.startSession('ses-1', { auth });
    expect(text(await recall!.handler({ topic: 'tier' }, undefined))).toEqual(CONTEXT);
    await adapter.release(auth);
    expect(text(await recall!.handler({ topic: '' }, undefined))).toEqual({ userContext: [] });
    await adapter.close();
  });

  it('the pack tool answers not_ready until the catalog arrives', async () => {
    const { fake, adapter } = await setup({ packs: PACKS, pack: { rules: ['30 days'] } }, { contextMode: 'manual' });
    const auth = testUserAuth('005ALICE');
    const [, pack] = adapter.defaultTools('ses-1', undefined, { auth });
    expect(text(await pack!.handler({ context_pack_id: 'PlanRules' }, undefined))).toMatchObject({
      status: 'not_ready',
      detail: 'context-pack catalog not loaded yet',
    });
    await fire(adapter.hooks('ses-1', undefined, { auth }), 'UserPromptSubmit');
    expect(text(await pack!.handler({ context_pack_id: 'PlanRules', params: '{"plan": "gold"}' }, undefined))).toEqual({
      status: 'ok',
      context_pack_id: 'PlanRules',
      context_pack_version: 3,
      context: { rules: ['30 days'] },
    });
    await adapter.close();
    const post = fake.seen.find((s) => s.method === 'POST' && s.path === '/api/v1/agentic/context')!;
    expect(post.body).toMatchObject({ owner_id: '005ALICE', context_pack_version: 3, params: { plan: 'gold' } });
  });

  it('requires auth', async () => {
    const { adapter } = await setup();
    expect(() => adapter.mcpServer('ses-1')).toThrow(/ClaudeAdapter: auth is required/);
    expect(() => adapter.hooks('ses-1')).toThrow(/auth is required/);
  });
});
