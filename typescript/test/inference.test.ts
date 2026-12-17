// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

/**
 * Real model, real Beacon: the Vercel AI SDK adapter driving a real LLM on
 * Heroku Managed Inference, with every turn sent to a live org.
 *
 * The same two-turn scenario as the Python smoke tier 3 (smoke/README.md),
 * and the same setup: SF_* / BEACON_* from the shell or examples/ace_agent.env,
 * plus INFERENCE_URL / INFERENCE_KEY (INFERENCE_MODEL_ID optional). Skipped
 * unless SMOKE_LIVE=1 and those are set. Costs a few cents of inference.
 */
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import { generateText, jsonSchema, stepCountIs, tool, type ModelMessage } from 'ai';
import { expect, it } from 'vitest';
import { ContextAuth, ContextClient, RECALL_TOOL_NAME } from '../src/index.ts';
import { VercelAiAdapter } from '../src/vercel-ai/index.ts';

const ENV_FILE = new URL('../../examples/ace_agent.env', import.meta.url);

function loadEnv(): Record<string, string | undefined> {
  const file: Record<string, string> = {};
  try {
    for (const line of readFileSync(ENV_FILE, 'utf8').split('\n')) {
      const m = /^\s*([A-Z_][A-Z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
      if (m) file[m[1]!] = m[2]!.replace(/^['"]|['"]$/g, '');
    }
  } catch {
    // no env file: the shell must carry everything
  }
  return { ...file, ...process.env };
}

const env = loadEnv();
const REQUIRED = [
  'SF_PRIVATE_KEY_PATH', 'SF_CONSUMER_KEY', 'SF_SUBJECT', 'SF_LOGIN_URL',
  'BEACON_AGENT_ID', 'BEACON_OWNER_ID', 'INFERENCE_URL', 'INFERENCE_KEY',
] as const;
const enabled = env.SMOKE_LIVE === '1' && REQUIRED.every((k) => env[k]);

const SYSTEM_PROMPT =
  'You are a customer-support agent. Before you answer, check what you already know about the ' +
  'customer with your customer-context tool. Use lookup_order for order questions.';
const ORDER_ID = 'A-1001';
const TOOL_OUTPUT = `Order ${ORDER_ID} shipped on 2026-11-10 via UPS.`;
const TURNS = [`Where is my order ${ORDER_ID}?`, 'Thanks! Please send me updates by email.'];
const SHIPPING_FACT = /2026-11-10|Nov(?:ember|\.)?\s+10|\bUPS\b/i;

/**
 * Heroku's /v1/chat/completions rejects an assistant tool-call message with
 * empty content, and the JSON Schema "title" keyword in tool parameters
 * (see smoke/harness.py). Rewritten on the wire; the SDK is untouched.
 */
const herokuFetch: typeof fetch = async (input, init) => {
  if (typeof init?.body === 'string' && String(input).endsWith('/chat/completions')) {
    const body = JSON.parse(init.body);
    for (const m of body.messages ?? []) {
      if (m.role === 'assistant' && m.tool_calls?.length && !(typeof m.content === 'string' && m.content.trim())) {
        m.content = 'Calling tools.';
      }
    }
    const dropTitles = (s: any): any =>
      Array.isArray(s) ? s.map(dropTitles)
        : s && typeof s === 'object'
          ? Object.fromEntries(Object.entries(s).filter(([k, v]) => !(k === 'title' && typeof v === 'string'))
              .map(([k, v]) => [k, k === 'properties' && v && typeof v === 'object'
                ? Object.fromEntries(Object.entries(v).map(([n, sub]) => [n, dropTitles(sub)]))
                : dropTitles(v)]))
          : s;
    for (const t of body.tools ?? []) if (t.function?.parameters) t.function.parameters = dropTitles(t.function.parameters);
    init = { ...init, body: JSON.stringify(body) };
  }
  return fetch(input, init);
};

interface BeaconCall { method: string; path: string; status: number; body: any }

it.skipIf(!enabled)('a real model reads memory, uses a tool, and every turn lands in Beacon', { timeout: 180_000 }, async () => {
  const agentId = env.BEACON_AGENT_ID!;
  const ownerId = env.BEACON_OWNER_ID!;
  const auth = new ContextAuth({
    privateKey: readFileSync(env.SF_PRIVATE_KEY_PATH!.replace(/^~/, homedir()), 'utf8'),
    consumerKey: env.SF_CONSUMER_KEY!,
    subject: env.SF_SUBJECT!,
    loginUrl: env.SF_LOGIN_URL!,
    aid: agentId,
    xid: ownerId,
  });

  // Record Beacon traffic; never keep the token.
  const calls: BeaconCall[] = [];
  const recordingFetch: typeof fetch = async (input, init) => {
    const res = await fetch(input, init);
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.pathname.includes('/api/v1/agentic/')) {
      const method = init?.method ?? (input instanceof Request ? input.method : 'GET');
      const raw = typeof init?.body === 'string' ? init.body : undefined;
      calls.push({ method, path: url.pathname, status: res.status, body: raw ? JSON.parse(raw) : undefined });
    }
    return res;
  };

  const heroku = createOpenAICompatible({
    name: 'heroku',
    baseURL: `${env.INFERENCE_URL!.replace(/\/+$/, '').replace(/\/v1$/, '')}/v1`,
    apiKey: env.INFERENCE_KEY!,
    fetch: herokuFetch,
  });
  const model = heroku.chatModel(env.INFERENCE_MODEL_ID || 'claude-sonnet-5-5');

  const ace = new VercelAiAdapter({ agentId, fetch: recordingFetch });
  const sessionId = `smoke-vercel-llm-${crypto.randomUUID().slice(0, 12)}`;
  const tools = {
    ...ace.tools(sessionId, { auth }),
    lookup_order: tool({
      description: 'Look up the shipping status of a customer order by its order id.',
      inputSchema: jsonSchema<{ order_id: string }>({
        type: 'object', properties: { order_id: { type: 'string' } }, required: ['order_id'],
      }),
      execute: async ({ order_id }) => `Order ${order_id} shipped on 2026-11-10 via UPS.`,
    }),
  };

  const replies: string[] = [];
  let history: ModelMessage[] = [];
  for (const text of TURNS) {
    history = [...history, { role: 'user', content: text }];
    const result = await generateText({
      model,
      system: SYSTEM_PROMPT + (await ace.seedContext(sessionId, { auth })),
      messages: history,
      tools,
      stopWhen: stepCountIs(6),
      onFinish: ace.onFinish({ sessionId, auth, userMessage: text }),
    });
    replies.push(result.text);
    history = [...history, ...result.response.messages];
  }
  await ace.close();

  // The model answered, using the lookup.
  expect(replies.every((r) => r.trim())).toBe(true);
  expect(replies[0]).toMatch(SHIPPING_FACT);

  // One /entries POST per turn, each a whole turn, all accepted.
  const posts = calls.filter((c) => c.method === 'POST' && /\/conversations\/[^/]+\/entries$/.test(c.path));
  expect(posts.map((p) => p.status).every((s) => s >= 200 && s < 300)).toBe(true);
  expect(posts).toHaveLength(TURNS.length);
  const turns = posts.map((p) => p.body.entries as any[]);
  const toolNames = (entries: any[]) => entries.filter((e) => e.type === 'tool_call').map((e) => e.variable?.Name);
  turns.forEach((entries, i) => {
    const types = entries.map((e) => e.type).filter((t) => t !== 'agent_reasoning');
    expect(types[0]).toBe('user_message');
    expect(types.at(-1)).toBe('agent_response');
    expect(types.filter((t) => t === 'tool_call').length).toBe(types.filter((t) => t === 'tool_result').length);
    expect(entries[0]).toMatchObject({ content: TURNS[i], participantId: ownerId, role: 'owner' });
    const responses = entries.filter((e) => e.type === 'agent_response');
    expect(responses[responses.length - 1].content.trim()).toBe(replies[i]!.trim());
  });
  const firstTurnCalls = turns[0]!.filter((e) => e.type === 'tool_call' && e.variable?.Name === 'lookup_order');
  expect(firstTurnCalls.some((e) => e.variable.InputValueText.includes(ORDER_ID))).toBe(true);
  expect(turns.flat().some((e) => e.type === 'tool_result' && e.variable?.OutputValueText?.includes(TOOL_OUTPUT))).toBe(true);
  expect(turns.flatMap(toolNames)).toContain(RECALL_TOOL_NAME);
  expect(calls.some((c) => c.path.endsWith('/close'))).toBe(false);

  // Read the conversation back from Beacon.
  const client = new ContextClient({ auth });
  const expected = [...TURNS, ...replies].map((s) => JSON.stringify(s).slice(1, -1));
  let text = '';
  for (let i = 0; i < 15; i++) {
    text = JSON.stringify(await client.getConversation(sessionId, { ownerId, agentId }));
    if (expected.every((s) => text.includes(s))) break;
    await new Promise((r) => setTimeout(r, 1000));
  }
  expect(expected.filter((s) => !text.includes(s))).toEqual([]);
});
