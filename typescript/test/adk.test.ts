// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

// Mirrors adapters/adk/tests/test_adapter.py.
import { BaseLlm, FunctionTool, InMemoryRunner, LlmAgent, type LlmRequest, type LlmResponse } from '@google/adk';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GoogleAdkAdapter } from '../src/adk/index.ts';
import { CONTEXT_PACK_INSTRUCTION, CONTEXT_PACK_LIST_MARKER, type AdapterOptions } from '../src/index.ts';
import { deliveryRecorder, quietLogger, startFakeBeacon, testAuth, type FakeBeaconOptions } from './fake-beacon.ts';

const CONTEXT = { userContext: [{ sourceType: 'memory', entry: ' Prefers email ' }] };
// ADK JS opens every system instruction with the agent's identity.
const BASE = 'You are an agent. Your internal name is "support".\n\nBe brief.';

/** A model that replays scripted responses and records every request it saw. */
class ScriptedLlm extends BaseLlm {
  readonly requests: Array<{ contents: unknown; system: unknown }> = [];
  constructor(private readonly script: LlmResponse[]) {
    super({ model: 'scripted' });
  }
  async *generateContentAsync(request: LlmRequest): AsyncGenerator<LlmResponse, void> {
    this.requests.push(structuredClone({ contents: request.contents, system: request.config?.systemInstruction }));
    yield this.script.shift()!;
  }
  async connect(): Promise<never> {
    throw new Error('not live');
  }
}

const lookup = new FunctionTool({
  name: 'lookup_order',
  description: 'Look up an order',
  parameters: { type: 'OBJECT', properties: { order: { type: 'STRING' } } } as never,
  execute: async () => ({ status: 'late' }),
});

let stop: (() => Promise<void>) | undefined;
afterEach(() => stop?.());

async function setup(script: LlmResponse[], fakeOpts: FakeBeaconOptions = {}, opts: Partial<AdapterOptions> & { packs?: string[] } = {}) {
  const fake = await startFakeBeacon(fakeOpts);
  stop = fake.close;
  const sent = deliveryRecorder();
  const adapter = new GoogleAdkAdapter({ agentId: 'support-bot', fetch: fake.fetch, logger: quietLogger, callbacks: sent.callbacks, ...opts });
  const model = new ScriptedLlm(script);
  const agent = new LlmAgent({ name: 'support', model, instruction: 'Be brief.', tools: [lookup, ...adapter.defaultTools(opts.packs)] });
  const runner = new InMemoryRunner({ agent, appName: 'app', plugins: [adapter.plugin()] });
  const open = async (sessionId: string, auth = testAuth('alice')) => {
    await runner.sessionService.createSession({ appName: 'app', userId: 'web-user', sessionId });
    await adapter.bindAuth(sessionId, auth);
  };
  const run = async (sessionId: string, text: string) => {
    for await (const _ of runner.runAsync({ userId: 'web-user', sessionId, newMessage: { role: 'user', parts: [{ text }] } }));
  };
  return { fake, adapter, sent, model, runner, open, run };
}

const say = (text: string): LlmResponse => ({
  content: { role: 'model', parts: [{ text }] },
  usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 2 },
});
const call = (name: string, args: Record<string, unknown>, text?: string): LlmResponse => ({
  content: { role: 'model', parts: [...(text ? [{ text }] : []), { functionCall: { id: `fc-${name}`, name, args } }] },
});

describe('GoogleAdkAdapter', () => {
  it('ingests one turn at the final response: user, reasoning, tool call and result, reply', async () => {
    const t = await setup([call('lookup_order', { order: '1042' }, 'Checking.'), say('It is late.')], {}, { contextMode: 'manual' });
    await t.open('s1');
    await t.run('s1', 'Where is 1042?');
    await t.adapter.close();

    expect(t.sent.delivered).toHaveLength(1);
    const records = t.sent.delivered[0]!;
    expect(records.map((r) => [r.event_type, r.participant_id, r.content ?? r.variable])).toEqual([
      ['user_message', 'alice', 'Where is 1042?'],
      ['agent_reasoning', 'support-bot', { OutputValueText: 'Checking.' }],
      ['tool_call', 'support-bot', { Name: 'lookup_order', InputValueText: '{"order": "1042"}' }],
      ['tool_result', 'support-bot', { Name: 'lookup_order', OutputValueText: '{"status": "late"}' }],
      ['agent_response', 'support-bot', 'It is late.'],
    ]);
    expect(records.map((r) => r.event_id)).toEqual(['msg-s1-0', 'step-s1-1', 'step-s1-2', 'step-s1-3', 'msg-s1-4']);
    expect(new Set(records.map((r) => r.interaction_id)).size).toBe(1);
    expect(records.at(-1)!.metadata).toMatchObject({ prompt_tokens: 10, output_tokens: 2 });
    const post = t.fake.entryPosts()[0]!;
    expect([post.headers.owner_id, post.headers.authorization]).toEqual(['alice', 'Bearer cdp-005SVC']);
  });

  it('prepends context at conversation open only, and the catalog on every call', async () => {
    const t = await setup([call('lookup_order', {}), say('ok'), say('again')], { context: CONTEXT });
    await t.open('s1');
    await t.run('s1', 'one');
    await t.run('s1', 'two');
    await t.adapter.close();

    const systems = t.model.requests.map((r) => String(r.system));
    expect(systems[0]!.startsWith(`[Cross-session context from Data Cloud]\nPrefers email\n\n${BASE}`)).toBe(true);
    expect(systems.slice(1).every((s) => !s.includes('Prefers email'))).toBe(true);
    for (const s of systems) expect(s.endsWith(`${CONTEXT_PACK_LIST_MARKER}\n{}`)).toBe(true);
    expect(t.fake.seen.filter((s) => s.method === 'GET' && s.path === '/api/v1/agentic/context')).toHaveLength(1);
    expect(t.sent.delivered.map((records) => records[0]!.content)).toEqual(['one', 'two']);
  });

  it('adds the instruction when the catalog lists packs', async () => {
    const packs = [{ contextPackId: 'PlanRules', description: 'Refunds', dataNeeds: [] }];
    const t = await setup([say('ok')], { packs }, { contextMode: 'manual', packs: ['PlanRules'] });
    await t.open('s1');
    await t.run('s1', 'hi');
    await t.adapter.close();
    expect(String(t.model.requests[0]!.system)).toBe(
      `${BASE}\n\n${CONTEXT_PACK_INSTRUCTION}\n\n${CONTEXT_PACK_LIST_MARKER}\n{"PlanRules": {"description": "Refunds", "dataNeeds": []}}`,
    );
  });

  it('refreshes the catalog on later turns once contextPackCatalogTtlMs passes', async () => {
    const packs: Array<Record<string, unknown>> = [{ contextPackId: 'PlanRules', description: 'Refunds', dataNeeds: [] }];
    const t = await setup([say('ok'), say('again')], { packs }, { contextMode: 'manual', packs: ['PlanRules'], contextPackCatalogTtlMs: 0 });
    await t.open('s1');
    await t.run('s1', 'one');
    packs.push({ contextPackId: 'Orders', description: 'Orders', dataNeeds: [] });
    await t.run('s1', 'two');
    await t.adapter.close();
    expect(String(t.model.requests[0]!.system)).not.toContain('"Orders"');
    expect(String(t.model.requests[1]!.system)).toContain('"Orders"');
  });

  it('an unbound session records and reads nothing', async () => {
    const t = await setup([call('recall_customer_context', { topic: 'x' }), say('ok')]);
    // The ADK session exists, but no auth is bound to it.
    await t.runner.sessionService.createSession({ appName: 'app', userId: 'web-user', sessionId: 's2' });
    await t.run('s2', 'hi');
    await t.adapter.close();
    expect(t.fake.seen).toHaveLength(0);
  });

  it('the recall tool reads the bound owner', async () => {
    const t = await setup([call('recall_customer_context', { topic: 'refunds' }), say('done')], { context: CONTEXT }, { contextMode: 'manual' });
    await t.open('s9');
    await t.run('s9', 'why?');
    await t.adapter.close();
    const result = t.sent.delivered[0]!.find((r) => r.event_type === 'tool_result')!;
    expect(JSON.parse(String(result.variable!.OutputValueText))).toEqual(CONTEXT);
    const read = t.fake.seen.find((s) => s.path === '/api/v1/agentic/context')!;
    expect([read.query.conversation_id, read.query.owner_id]).toEqual(['s9', 'alice']);
  });

  it('the pack tool falls back to its ids until the agent has a catalog', async () => {
    const t = await setup(
      [call('get_context_pack', { context_pack_id: 'PlanRules', params: { plan: 'gold' } }), say('done')],
      { pack: { rules: ['30 days'] } },
      {
        contextMode: 'manual',
        packs: ['PlanRules'],
      },
    );
    await t.open('s1');
    await t.run('s1', 'refund?');
    await t.adapter.close();
    const result = t.sent.delivered[0]!.find((r) => r.event_type === 'tool_result')!;
    expect(JSON.parse(String(result.variable!.OutputValueText))).toEqual({ status: 'ok', context_pack_id: 'PlanRules', context: { rules: ['30 days'] } });
  });

  it('once the server has listed packs, an empty refresh does not bring the fallback ids back', async () => {
    const packs: Array<Record<string, unknown>> = [{ contextPackId: 'Claims', description: 'Claims', dataNeeds: [] }];
    const t = await setup(
      [say('ok'), call('get_context_pack', { context_pack_id: 'PlanRules', params: {} }), say('done')],
      { packs, pack: { rules: ['30 days'] } },
      { contextMode: 'manual', packs: ['PlanRules'], contextPackCatalogTtlMs: 0 },
    );
    await t.open('s1');
    await t.run('s1', 'one');
    packs.length = 0;
    await t.run('s1', 'refund?');
    await t.adapter.close();
    const result = t.sent.delivered[1]!.find((r) => r.event_type === 'tool_result')!;
    expect(JSON.parse(String(result.variable!.OutputValueText))).toMatchObject({ status: 'invalid_pack', context_pack_id: 'PlanRules' });
    expect(t.fake.seen.filter((s) => s.method === 'POST' && s.body?.context_pack)).toHaveLength(0);
  });

  it('a session serves one owner; binding another is refused', async () => {
    const t = await setup([]);
    await t.open('s1');
    await t.adapter.bindAuth('s1', testAuth('alice'));
    await expect(t.adapter.bindAuth('s1', testAuth('bob'))).rejects.toThrow(/belongs to another owner/);
    expect(t.adapter.ownerOf('s1')).toBe('alice');
  });

  it('per-conversation config overrides the prompt and the mode', async () => {
    const t = await setup([say('ok')], { context: CONTEXT }, { contextMode: 'manual' });
    t.adapter.hooks({ onConversationStart: () => ({ systemPromptOverride: 'You are Ava.', contextMode: 'auto' }) });
    await t.open('s1');
    await t.run('s1', 'hi');
    await t.adapter.close();
    expect(String(t.model.requests[0]!.system)).toBe(
      `[Cross-session context from Data Cloud]\nPrefers email\n\nYou are Ava.\n\n${CONTEXT_PACK_LIST_MARKER}\n{}`,
    );
  });

  it('a failed run still delivers what it buffered', async () => {
    const t = await setup([call('lookup_order', {})], {}, { contextMode: 'manual' });
    vi.spyOn(t.model, 'generateContentAsync')
      .mockImplementationOnce(async function* () {
        yield call('lookup_order', {});
      })
      .mockImplementationOnce(async function* () {
        throw new Error('model down');
      });
    await t.open('s1');
    await t.run('s1', 'hi').catch(() => {}); // ADK may surface the error as an event or a throw
    await t.adapter.close();
    expect(t.sent.delivered[0]!.map((r) => r.event_type)).toEqual(['user_message', 'tool_call', 'tool_result']);
  });
});
