// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

// Mirrors adapters/messages/tests/test_adapter.py. Message histories are typed
// against the real provider SDKs, so a shape drift there fails `tsc`.
import type { ContentBlock, Message, MessageParam, Tool, ToolResultBlockParam } from '@anthropic-ai/sdk/resources/messages';
import type { BatchCreateParams, MessageBatchIndividualResponse } from '@anthropic-ai/sdk/resources/messages/batches';
import type { ModelMessage } from 'ai';
import type { FunctionTool as AssistantFunctionTool } from 'openai/resources/beta/assistants';
import type { Message as ThreadMessage } from 'openai/resources/beta/threads/messages';
import type { RunSubmitToolOutputsParams } from 'openai/resources/beta/threads/runs/runs';
import type { RunStep } from 'openai/resources/beta/threads/runs/steps';
import type { ConversationItem as RealtimeItem, RealtimeConversationItemFunctionCallOutput, RealtimeFunctionTool } from 'openai/resources/realtime/realtime';
import type {
  ChatCompletionFunctionTool,
  ChatCompletionMessage,
  ChatCompletionMessageParam,
  ChatCompletionToolMessageParam,
} from 'openai/resources/chat/completions';
import type { FunctionTool, ResponseInputItem, ResponseItem } from 'openai/resources/responses/responses';
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { batchConversations, MessagesAdapter, TOOL_FORMATS, toolResultMessage } from '../src/messages/index.ts';
import {
  CONTEXT_PACK_TOOL_DESCRIPTION,
  CONTEXT_PACK_TOOL_NAME,
  RECALL_TOOL_DESCRIPTION,
  RECALL_TOOL_NAME,
  type AceRecord,
  type AdapterOptions,
} from '../src/index.ts';
import { quietLogger, startFakeBeacon, testAuth } from './fake-beacon.ts';
import { CONTEXT_PACK_TOOL_PARAMETERS, RECALL_TOOL_PARAMETERS } from '../src/tool-specs.ts';

const ALICE = testAuth('alice');

const CONTEXT = { userContext: [{ sourceType: 'ProfileFact', entry: 'Gold tier' }] };
const FIXTURE = JSON.parse(readFileSync(new URL('./fixtures/frameworks/messages.json', import.meta.url), 'utf8'));

let stop: (() => Promise<void>) | undefined;
afterEach(() => stop?.());

// Agent "bot" + owner "alice" give the fixture's participant ids.
async function setup(opts: Partial<AdapterOptions> = {}, context: Record<string, unknown> = {}) {
  const fake = await startFakeBeacon({ context });
  stop = fake.close;
  const ace = new MessagesAdapter({ agentId: 'bot', fetch: fake.fetch, logger: quietLogger, ...opts });
  return { fake, ace, reads: () => fake.seen.filter((s) => s.path === '/api/v1/agentic/context') };
}

const ids = (records: AceRecord[]) => records.map((r) => [r.event_id, r.interaction_id]);

// ── Ingest ──

describe('ingestMessages', () => {
  it.each(FIXTURE.cases as Array<{ name: string; args?: Record<string, any>; messages: object[]; entries: any[] }>)(
    'posts $name once',
    async ({ args, messages, entries }) => {
      const { fake, ace } = await setup();
      const a = { ...FIXTURE.args, ...args };

      const sent = await ace.ingestMessages(messages, {
        sessionId: 'ses-1',
        auth: ALICE,
        interactionId: a.interaction_id ?? undefined,
        offset: a.offset,
        idPrefix: a.id_prefix,
      });
      await ace.close();

      expect(fake.entryPosts()).toHaveLength(1);
      expect(fake.entryPosts()[0]!.headers.owner_id).toBe('alice');
      expect(sent).toHaveLength(entries.length);
      const withoutTime = (e: any) => {
        const { timestamp, ...rest } = e;
        return rest;
      };
      expect(fake.entries().map(withoutTime)).toEqual(entries.map(withoutTime));
      const stamps = fake.entries().map((e: any) => e.timestamp as string);
      expect(stamps).toEqual([...new Set(stamps)].sort());
    },
  );

  it('keeps ids stable when the history is re-sent, in full or as a tail', async () => {
    const history: ChatCompletionMessageParam[] = [
      { role: 'user', content: 'Where is order A1?' },
      { role: 'assistant', content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'lookup', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 'call_1', content: 'shipped' },
      { role: 'assistant', content: 'It shipped.' },
      { role: 'user', content: 'Thanks' },
      { role: 'assistant', content: 'Anytime.' },
    ];
    const { fake, ace } = await setup();

    const first = await ace.ingestMessages(history.slice(0, 4), { sessionId: 'ses-1', auth: ALICE });
    const full = await ace.ingestMessages(history, { sessionId: 'ses-1', auth: ALICE });
    const tail = await ace.ingestMessages(history.slice(4), { sessionId: 'ses-1', auth: ALICE, offset: 4 });
    await ace.close();

    expect(ids(full).slice(0, first.length)).toEqual(ids(first));
    expect(ids(full).slice(first.length)).toEqual(ids(tail));
    expect(ids(tail)).toEqual([
      ['ses-1-4', 'ses-1-4'],
      ['ses-1-5', 'ses-1-4'],
    ]);
    expect(ids(first)[0]).toEqual(['ses-1-0', 'ses-1-0']);
    // Only new messages are delivered: the full re-send posts the last two, the tail nothing.
    expect(fake.entryPosts().map((r) => (r.body as { entries: unknown[] }).entries.length)).toEqual([4, 2]);
  });

  it('is best-effort for an undetectable history', async () => {
    const errors: unknown[] = [];
    const { fake, ace } = await setup({ callbacks: { onError: (_records, error) => errors.push(error) } });
    const mixed = [
      { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'x', input: {} }] },
      { role: 'tool', tool_call_id: 't1', content: 'ok' },
    ];

    const sent = await ace.ingestMessages(mixed, { sessionId: 'ses-1', auth: ALICE });
    await ace.close();

    expect(sent).toEqual([]);
    expect(fake.entryPosts()).toEqual([]);
    expect(errors).toHaveLength(1);
    expect(String(errors[0])).toContain('anthropic, openai_chat');
    expect(() => ace.recordsFromMessages(mixed, { sessionId: 'ses-1' })).toThrow('anthropic, openai_chat');
  });

  it('throws at the call site for an unknown format name', async () => {
    const { ace } = await setup();
    expect(() => ace.ingestMessages([], { sessionId: 'ses-1', format: 'openai' as any })).toThrow("Unknown message format 'openai'");
    expect(() => ace.tools('mcp' as any)).toThrow('Unknown tool format');
  });

  it('maps a plain-string history without a format', async () => {
    const { ace } = await setup();
    const records = ace.recordsFromMessages(
      [
        { role: 'system', content: 'Be brief.' },
        { role: 'user', content: 'Hi' },
        { role: 'assistant', content: 'Hello' },
      ],
      { sessionId: 'ses-1', ownerId: 'alice' },
    );
    expect(records.map((r) => [r.event_id, r.event_type, r.participant_id])).toEqual([
      ['ses-1-1', 'user_message', 'alice'],
      ['ses-1-2', 'agent_response', 'bot'],
    ]);
  });
});

// ── Real SDK shapes ──

describe('SDK message types', () => {
  it('maps OpenAI Chat Completions messages', async () => {
    const reply: ChatCompletionMessage = {
      role: 'assistant',
      content: null,
      refusal: null,
      tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'lookup', arguments: '{"id":"A1"}' } }],
    };
    const answer: ChatCompletionMessage = { role: 'assistant', content: 'It shipped.', refusal: null };
    const history: ChatCompletionMessageParam[] = [
      { role: 'user', content: 'Where is A1?' },
      reply,
      { role: 'tool', tool_call_id: 'call_1', content: 'shipped' },
      answer,
    ];
    const { ace } = await setup();

    const records = ace.recordsFromMessages(history, { sessionId: 'ses-1', ownerId: 'alice' });

    expect(records.map((r) => [r.event_id, r.event_type])).toEqual([
      ['ses-1-0', 'user_message'],
      ['call_1', 'tool_call'],
      ['call_1-result', 'tool_result'],
      ['ses-1-3', 'agent_response'],
    ]);
    expect(records[1]!.variable).toEqual({ Name: 'lookup', InputValueText: '{"id":"A1"}' });
    expect(records[2]!.variable).toEqual({ Name: 'lookup', OutputValueText: 'shipped' });
  });

  it('maps Anthropic messages, including a whole Message kept as history', async () => {
    const content: ContentBlock[] = [
      { type: 'thinking', thinking: 'Look it up.', signature: 'sig' },
      { type: 'text', text: 'Checking.', citations: null },
      { type: 'tool_use', id: 'toolu_1', name: 'lookup', input: { id: 'A1' }, caller: { type: 'direct' } },
    ];
    const reply: Pick<Message, 'id' | 'type' | 'role' | 'content'> = { id: 'msg_1', type: 'message', role: 'assistant', content };
    const history: Array<MessageParam | typeof reply> = [
      { role: 'user', content: 'Where is A1?' },
      reply, // the Message itself, as some callers keep it
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'shipped' }] },
      { role: 'assistant', content: content.slice(1, 2) }, // response blocks re-sent as params
    ];
    const { ace } = await setup();

    const records = ace.recordsFromMessages(history, { sessionId: 'ses-1', ownerId: 'alice' });

    expect(records.map((r) => [r.event_id, r.event_type])).toEqual([
      ['ses-1-0', 'user_message'],
      ['msg_1-reasoning', 'agent_reasoning'],
      ['msg_1', 'agent_response'],
      ['toolu_1', 'tool_call'],
      ['toolu_1-result', 'tool_result'],
      ['ses-1-3', 'agent_response'],
    ]);
    expect(records[4]!.variable).toEqual({ Name: 'lookup', OutputValueText: 'shipped' });
  });

  it('maps Vercel AI SDK ModelMessages', async () => {
    const history: ModelMessage[] = [
      { role: 'system', content: 'Be brief.' },
      { role: 'user', content: 'Where is A1?' },
      {
        role: 'assistant',
        content: [
          { type: 'reasoning', text: 'Look it up.' },
          { type: 'tool-call', toolCallId: 'call_1', toolName: 'lookup', input: { id: 'A1' } },
        ],
      },
      {
        role: 'tool',
        content: [{ type: 'tool-result', toolCallId: 'call_1', toolName: 'lookup', output: { type: 'json', value: { status: 'shipped' } } }],
      },
      { role: 'assistant', content: [{ type: 'text', text: 'It shipped.' }] },
    ];
    const { ace } = await setup();

    const records = ace.recordsFromMessages(history, { sessionId: 'ses-1', ownerId: 'alice' });

    expect(records.map((r) => [r.event_id, r.event_type])).toEqual([
      ['ses-1-1', 'user_message'],
      ['ses-1-2-reasoning', 'agent_reasoning'],
      ['call_1', 'tool_call'],
      ['call_1-result', 'tool_result'],
      ['ses-1-4', 'agent_response'],
    ]);
    expect(records[3]!.variable).toEqual({ Name: 'lookup', OutputValueText: '{"status":"shipped"}' });
  });

  it('maps OpenAI Realtime conversation items, reading audio by its transcript', async () => {
    const history: RealtimeItem[] = [
      { type: 'message', role: 'system', object: 'realtime.item', content: [{ type: 'input_text', text: 'Be brief.' }] },
      { id: 'item_1', type: 'message', role: 'user', object: 'realtime.item', content: [{ type: 'input_audio', transcript: 'Where is A1?' }] },
      { id: 'item_2', type: 'function_call', object: 'realtime.item', call_id: 'call_1', name: 'lookup', arguments: '{"id":"A1"}' },
      { id: 'item_3', type: 'function_call_output', object: 'realtime.item', call_id: 'call_1', output: 'shipped' },
      { id: 'item_4', type: 'message', role: 'assistant', object: 'realtime.item', content: [{ type: 'output_audio', transcript: 'It shipped.' }] },
    ];
    const { ace } = await setup();

    const records = ace.recordsFromMessages(history, { sessionId: 'ses-1', ownerId: 'alice' });

    expect(records.map((r) => [r.event_id, r.event_type, r.content ?? r.variable?.Name])).toEqual([
      ['item_1', 'user_message', 'Where is A1?'],
      ['call_1', 'tool_call', 'lookup'],
      ['call_1-result', 'tool_result', 'lookup'],
      ['item_4', 'agent_response', 'It shipped.'],
    ]);
  });

  it('maps Assistants thread messages and run steps', async () => {
    const thread = { created_at: 0, thread_id: 'thread_1', status: 'completed' as const, attachments: null, metadata: null };
    const question: ThreadMessage = {
      ...thread,
      id: 'msg_u',
      object: 'thread.message',
      role: 'user',
      assistant_id: null,
      run_id: null,
      completed_at: null,
      incomplete_at: null,
      incomplete_details: null,
      content: [{ type: 'text', text: { value: 'Where is A1?', annotations: [] } }],
    };
    const step: RunStep = {
      id: 'step_1',
      object: 'thread.run.step',
      created_at: 1,
      thread_id: 'thread_1',
      run_id: 'run_1',
      assistant_id: 'asst_1',
      status: 'completed',
      type: 'tool_calls',
      cancelled_at: null,
      completed_at: 1,
      expired_at: null,
      failed_at: null,
      last_error: null,
      metadata: null,
      usage: null,
      step_details: {
        type: 'tool_calls',
        tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'lookup', arguments: '{"id":"A1"}', output: 'shipped' } }],
      },
    };
    const answer: ThreadMessage = { ...question, id: 'msg_a', role: 'assistant', content: [{ type: 'text', text: { value: 'It shipped.', annotations: [] } }] };
    const { ace } = await setup();

    const records = ace.recordsFromMessages([question, step, answer], { sessionId: 'ses-1', ownerId: 'alice' });

    expect(records.map((r) => [r.event_id, r.event_type, r.participant_id])).toEqual([
      ['msg_u', 'user_message', 'alice'],
      ['call_1', 'tool_call', 'bot'],
      ['call_1-result', 'tool_result', 'bot'],
      ['msg_a', 'agent_response', 'bot'],
    ]);
  });

  it('maps Responses built-in tool items typed as the SDK models them', async () => {
    const items: ResponseItem[] = [
      { id: 'ig_1', type: 'image_generation_call', status: 'completed', result: 'iVBORw0KGgo=' },
      {
        id: 'ap_1',
        type: 'apply_patch_call',
        call_id: 'call_ap',
        status: 'completed',
        operation: { type: 'update_file', path: 'notes.md', diff: '+A1' },
      },
      { id: 'apo_1', type: 'apply_patch_call_output', call_id: 'call_ap', status: 'completed', output: 'Done' },
      { id: 'ml_1', type: 'mcp_list_tools', server_label: 'crm', tools: [] },
    ];
    const { ace } = await setup();

    const records = ace.recordsFromMessages(items, { sessionId: 'ses-1', ownerId: 'alice' });

    expect(records.map((r) => [r.event_id, r.variable])).toEqual([
      ['ig_1', { Name: 'image_generation_call', InputValueText: '' }],
      ['ig_1-result', { Name: 'image_generation_call', OutputValueText: '[image]' }],
      ['call_ap', { Name: 'apply_patch_call', InputValueText: '{"type":"update_file","path":"notes.md","diff":"+A1"}' }],
      ['call_ap-result', { Name: 'apply_patch_call', OutputValueText: 'Done' }],
    ]);
  });
});

// ── Batches ──

describe('batch results', () => {
  const requests: BatchCreateParams.Request[] = [1, 2, 3].map((n) => ({
    custom_id: `req-${n}`,
    params: { model: 'claude-x', max_tokens: 64, system: 'Be brief.', messages: [{ role: 'user', content: `Status of order A${n}?` }] },
  }));
  const reply = (id: string, text: string): Message => ({
    id,
    type: 'message',
    role: 'assistant',
    model: 'claude-x',
    content: [{ type: 'text', text, citations: null }],
    stop_reason: 'end_turn',
    stop_sequence: null,
    stop_details: null,
    container: null,
    diagnostics: null,
    usage: null as any,
  });
  // Out of request order, as the API may return them.
  const results: MessageBatchIndividualResponse[] = [
    { custom_id: 'req-2', result: { type: 'succeeded', message: reply('msg_2', 'A2 is late.') } },
    { custom_id: 'req-3', result: { type: 'expired' } },
    { custom_id: 'req-1', result: { type: 'succeeded', message: reply('msg_1', 'A1 shipped.') } },
  ];

  it('pairs Anthropic requests with succeeded results, and reads OpenAI Batch lines', () => {
    expect(batchConversations(requests, results).map(([id, messages]) => [id, messages.length])).toEqual([
      ['req-1', 2],
      ['req-2', 2],
    ]);
    const openaiRequests = [
      { custom_id: 'c1', method: 'POST', url: '/v1/chat/completions', body: { model: 'gpt-x', messages: [{ role: 'user', content: 'Hi' }] } },
      { custom_id: 'r1', method: 'POST', url: '/v1/responses', body: { model: 'gpt-x', input: 'Hey' } },
      { custom_id: 'bad', method: 'POST', url: '/v1/responses', body: { model: 'gpt-x', input: '?' } },
    ];
    const lines = [
      { custom_id: 'c1', response: { status_code: 200, body: { choices: [{ index: 0, message: { role: 'assistant', content: 'Hi there.' } }] } } },
      {
        custom_id: 'r1',
        response: {
          status_code: 200,
          body: { output: [{ type: 'message', id: 'msg_r', role: 'assistant', content: [{ type: 'output_text', text: 'Hey.' }] }] },
        },
      },
      { custom_id: 'bad', response: null, error: { code: 'x', message: 'failed' } },
    ];
    expect(batchConversations(openaiRequests, lines)).toEqual([
      [
        'c1',
        [
          { role: 'user', content: 'Hi' },
          { role: 'assistant', content: 'Hi there.' },
        ],
      ],
      [
        'r1',
        [
          { role: 'user', content: 'Hey' },
          { type: 'message', id: 'msg_r', role: 'assistant', content: [{ type: 'output_text', text: 'Hey.' }] },
        ],
      ],
    ]);
  });

  it('ingests one conversation per succeeded request', async () => {
    const { fake, ace } = await setup();

    const mapped = ace.recordsFromBatchResults(requests, results, { ownerId: 'alice' });
    const sent = await ace.ingestBatchResults(requests, results, { auth: ALICE, sessionId: (id) => `batch-${id}` });
    await ace.close();

    expect(Object.fromEntries(Object.entries(mapped).map(([id, rs]) => [id, rs.map((r) => [r.event_id, r.event_type, r.session_id])]))).toEqual({
      'req-1': [
        ['req-1-0', 'user_message', 'req-1'],
        ['msg_1', 'agent_response', 'req-1'],
      ],
      'req-2': [
        ['req-2-0', 'user_message', 'req-2'],
        ['msg_2', 'agent_response', 'req-2'],
      ],
    });
    expect(Object.keys(sent)).toEqual(['req-1', 'req-2']);
    // Deliveries run concurrently, so posts may land in either order.
    const bySession = Object.fromEntries(
      fake.entryPosts().map((p) => [p.path.includes('batch-req-1') ? 'batch-req-1' : 'batch-req-2', p.body.entries.map((e: any) => e.content)]),
    );
    expect(bySession).toEqual({ 'batch-req-1': ['Status of order A1?', 'A1 shipped.'], 'batch-req-2': ['Status of order A2?', 'A2 is late.'] });
  });
});

// ── Tools ──

describe('tools', () => {
  // Each API's tool envelope around the shared 0.7.0 tool contract (the
  // schemas and descriptions in tool-specs.ts, which Python also serves).
  const RECALL_SCHEMA = JSON.stringify(RECALL_TOOL_PARAMETERS);
  const PACK_SCHEMA = JSON.stringify(CONTEXT_PACK_TOOL_PARAMETERS);
  const RD = JSON.stringify(RECALL_TOOL_DESCRIPTION);
  const PD = JSON.stringify(CONTEXT_PACK_TOOL_DESCRIPTION);
  const PYTHON: Record<(typeof TOOL_FORMATS)[number], string> = {
    openai_chat:
      `[{"type":"function","function":{"name":"recall_customer_context","description":${RD},"parameters":${RECALL_SCHEMA},"strict":true}},` +
      `{"type":"function","function":{"name":"get_context_pack","description":${PD},"parameters":${PACK_SCHEMA},"strict":true}}]`,
    responses:
      `[{"type":"function","name":"recall_customer_context","description":${RD},"parameters":${RECALL_SCHEMA},"strict":true},` +
      `{"type":"function","name":"get_context_pack","description":${PD},"parameters":${PACK_SCHEMA},"strict":true}]`,
    anthropic:
      `[{"name":"recall_customer_context","description":${RD},"input_schema":${RECALL_SCHEMA}},` +
      `{"name":"get_context_pack","description":${PD},"input_schema":${PACK_SCHEMA}}]`,
    gemini:
      `[{"functionDeclarations":[{"name":"recall_customer_context","description":${RD},"parametersJsonSchema":${RECALL_SCHEMA}},` +
      `{"name":"get_context_pack","description":${PD},"parametersJsonSchema":${PACK_SCHEMA}}]}]`,
    bedrock:
      `[{"toolSpec":{"name":"recall_customer_context","description":${RD},"inputSchema":{"json":${RECALL_SCHEMA}}}},` +
      `{"toolSpec":{"name":"get_context_pack","description":${PD},"inputSchema":{"json":${PACK_SCHEMA}}}}]`,
    json_schema:
      `[{"name":"recall_customer_context","description":${RD},"parameters":${RECALL_SCHEMA}},` +
      `{"name":"get_context_pack","description":${PD},"parameters":${PACK_SCHEMA}}]`,
    realtime:
      `[{"type":"function","name":"recall_customer_context","description":${RD},"parameters":${RECALL_SCHEMA}},` +
      `{"type":"function","name":"get_context_pack","description":${PD},"parameters":${PACK_SCHEMA}}]`,
    assistants: '',
  };
  PYTHON.assistants = PYTHON.openai_chat;

  it.each(TOOL_FORMATS)('%s matches the Python definitions byte for byte', async (format) => {
    const { ace } = await setup();
    expect(JSON.stringify(ace.tools(format, { contextPacks: ['orders'] }))).toBe(PYTHON[format]);
    // The pack tool is on by default, as on the official adapters.
    expect(JSON.stringify(ace.tools(format))).toBe(PYTHON[format]);
    expect(JSON.stringify(ace.tools(format, { contextPacks: [] }))).toBe(PYTHON[format]);
    // Opted out: only recall (Gemini: one Tool with one declaration).
    const recallOnly = JSON.parse(PYTHON[format]) as any[];
    if (format === 'gemini') recallOnly[0].functionDeclarations.splice(1);
    else recallOnly.splice(1);
    expect(JSON.stringify(ace.tools(format, { contextPackTool: false }))).toBe(JSON.stringify(recallOnly));
  });

  it('defaults to Chat Completions and type-checks against the SDK tool types', async () => {
    const { ace } = await setup();
    const chat: ChatCompletionFunctionTool[] = ace.tools();
    const responses: FunctionTool[] = ace.tools('responses', { contextPacks: ['orders'] });
    const anthropic: Tool[] = ace.tools('anthropic', { contextPacks: ['orders'] });
    const realtime: RealtimeFunctionTool[] = ace.tools('realtime');
    const assistants: AssistantFunctionTool[] = ace.tools('assistants');
    expect(realtime[0]).not.toHaveProperty('strict');
    expect(assistants).toEqual(chat);
    expect(chat).toEqual(ace.tools('openai_chat'));
    expect(responses.map((t) => t.name)).toEqual([RECALL_TOOL_NAME, CONTEXT_PACK_TOOL_NAME]);
    expect(anthropic.map((t) => t.input_schema.type)).toEqual(['object', 'object']);
  });

  it('callTool runs recall for the caller, and passes on foreign tools', async () => {
    const { ace, reads } = await setup({}, CONTEXT);

    const fast = await ace.callTool(RECALL_TOOL_NAME, '{"topic":"tier"}', { sessionId: 'ses-1', auth: ALICE });
    const again = await ace.callTool(RECALL_TOOL_NAME, { topic: '' }, { sessionId: 'ses-1', auth: ALICE });
    const other = await ace.callTool('lookup_order', '{}', { sessionId: 'ses-1', auth: ALICE });
    const pack = await ace.callTool(
      CONTEXT_PACK_TOOL_NAME,
      { context_pack_id: 'nope', params: '{}' },
      { sessionId: 'ses-1', auth: ALICE, contextPacks: ['orders'] },
    );
    await ace.close();

    expect(fast).toEqual(CONTEXT);
    expect(again).toEqual(CONTEXT);
    expect(other).toBeNull();
    expect(pack?.status).toBe('invalid_pack');
    expect(reads()).toHaveLength(2);
    expect(reads().map((r) => r.query)).toMatchObject([
      { conversation_id: 'ses-1', owner_id: 'alice' },
      { conversation_id: 'ses-1', owner_id: 'alice' },
    ]);
  });

  it('toolResultMessage matches the Python shapes and the SDK param types', async () => {
    const { ace } = await setup();
    const payload = { userContext: [{ entry: 'Café ✓' }] };
    const text = '{"userContext":[{"entry":"Café ✓"}]}';

    const chat: ChatCompletionToolMessageParam = ace.toolResultMessage('call_1', payload);
    const responses: ResponseInputItem.FunctionCallOutput = ace.toolResultMessage('call_1', payload, { format: 'responses' });
    const anthropic: ToolResultBlockParam = ace.toolResultMessage('toolu_1', payload, { format: 'anthropic' });
    const realtime: RealtimeConversationItemFunctionCallOutput = ace.toolResultMessage('call_1', payload, { format: 'realtime' });
    const assistants: RunSubmitToolOutputsParams.ToolOutput = ace.toolResultMessage('call_1', payload, { format: 'assistants' });
    expect(realtime).toEqual({ type: 'function_call_output', call_id: 'call_1', output: text });
    expect(assistants).toEqual({ tool_call_id: 'call_1', output: text });
    expect(chat).toEqual({ role: 'tool', tool_call_id: 'call_1', content: text });
    expect(responses).toEqual({ type: 'function_call_output', call_id: 'call_1', output: text });
    expect(anthropic).toEqual({ type: 'tool_result', tool_use_id: 'toolu_1', content: text });
    expect(toolResultMessage('tooluse_1', payload, { format: 'bedrock' })).toEqual({
      toolResult: { toolUseId: 'tooluse_1', content: [{ json: payload }] },
    });
    expect(JSON.stringify(toolResultMessage('', payload, { format: 'gemini', name: RECALL_TOOL_NAME }))).toBe(
      `{"functionResponse":{"name":"recall_customer_context","response":${text}}}`,
    );
    expect(JSON.stringify(toolResultMessage('fc_1', payload, { format: 'gemini', name: RECALL_TOOL_NAME }))).toBe(
      `{"functionResponse":{"id":"fc_1","name":"recall_customer_context","response":${text}}}`,
    );
    expect(toolResultMessage('fc_2', 'plain', { format: 'gemini', name: 'x' })).toEqual({
      functionResponse: { id: 'fc_2', name: 'x', response: { result: 'plain' } },
    });
    expect(toolResultMessage('c', 'plain')).toEqual({ role: 'tool', tool_call_id: 'c', content: 'plain' });
    expect(() => toolResultMessage('x', payload, { format: 'json_schema' as any })).toThrow('Unknown tool result format');
  });
});

// ── Instructions ──

describe('instructions', () => {
  it('appends context read once per conversation', async () => {
    const { ace, reads } = await setup({}, CONTEXT);

    const first = await ace.instructions('Be brief.', 'ses-1', { auth: ALICE });
    const second = await ace.instructions('Be brief.', 'ses-1', { auth: ALICE });
    await ace.close();

    expect(first).toBe(second);
    expect(first.startsWith('Be brief.\n\n')).toBe(true);
    expect(first.split('Gold tier')).toHaveLength(2);
    expect(first.endsWith('[Available context packs]\n{}')).toBe(true);
    expect(reads()).toHaveLength(1);
  });

  it('is the base prompt plus the pack catalog in manual mode, and reads no context', async () => {
    const { ace, reads } = await setup({ contextMode: 'manual' }, CONTEXT);
    expect(await ace.instructions('Be brief.', 'ses-1', { auth: ALICE })).toBe('Be brief.\n\n[Available context packs]\n{}');
    expect(await ace.instructions('Be brief.', 'ses-1', { auth: ALICE, contextPackTool: false })).toBe('Be brief.');
    await ace.close();
    expect(reads()).toEqual([]);
  });
});
