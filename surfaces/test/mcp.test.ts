// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

// The generated MCP server, end to end in-process: a real MCP client over an
// in-memory transport, a stubbed auth and a stubbed fetch. No network.
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { afterEach, describe, expect, it } from 'vitest';
import { createServer, type Binding, type Credentials } from '../mcp/server.ts';
import { OPERATION, type Tool } from '../out/mcp/_/tool.js';
import { operation, tools as generatedTools } from '../out/mcp/index.js';

const readTools = generatedTools.filter((tool) => tool.annotations?.readOnlyHint === true || operation(tool).extensions?.['x-agent-memory-read-only'] === true);

const BEACON = 'https://beacon.test.example';
const INSTANCE = 'https://acme.my.salesforce.com';
const binding: Binding = { agentId: 'agent-1', ownerId: 'owner-1', ownerType: 'individual', dataspace: 'ds1', apiVersion: '66.0' };

interface Sent {
  url: URL;
  method: string;
  headers: Headers;
  body?: string;
}

function stubAuth(): Credentials & { invalidations: number } {
  return {
    invalidations: 0,
    getToken: () => 'beacon-token',
    getBaseUrl: async () => BEACON,
    getCoreCreds: async () => ({ accessToken: 'core-token', instanceUrl: INSTANCE }),
    invalidate() {
      this.invalidations++;
    },
  };
}

const clients: Client[] = [];
afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.close()));
});

async function connect(opts: { allowWrites?: boolean; respond?: (req: Sent) => Response } = {}) {
  const sent: Sent[] = [];
  const auth = stubAuth();
  const respond = opts.respond ?? (() => Response.json({ ok: true }));
  const server = createServer({
    auth,
    binding,
    allowWrites: opts.allowWrites ?? false,
    fetch: async (input, init) => {
      const request = new Request(input, init);
      const req: Sent = { url: new URL(request.url), method: request.method, headers: request.headers };
      if (request.body) req.body = await request.text();
      sent.push(req);
      return respond(req);
    },
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: 'test', version: '0.0.0' });
  await client.connect(clientTransport);
  clients.push(client);
  return { client, sent, auth };
}

describe('generated MCP server', () => {
  it('lists one tool per read operation when writes are gated', async () => {
    const { client } = await connect();
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(readTools.map((t) => t.name).sort());
    for (const tool of tools) {
      expect(tool.name).toMatch(/^[A-Za-z0-9_]{1,128}$/);
      expect(tool.annotations?.readOnlyHint).toBe(true);
      expect(tool.annotations?.destructiveHint).toBe(false);
    }
    expect(tools.map((t) => t.name)).not.toContain('memory_write');
    // A read-only POST the spec marks with x-agent-memory-read-only.
    expect(tools.map((t) => t.name)).toContain('context_getPack');
  });

  it('lists every operation, writes annotated, when writes are enabled', async () => {
    const { client } = await connect({ allowWrites: true });
    const { tools } = await client.listTools();
    expect(tools).toHaveLength(generatedTools.length);
    expect(new Set(tools.map((t) => t.name)).size).toBe(tools.length);
    const del = tools.find((t) => t.name === 'memory_delete')!;
    expect(del.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true });
    const write = tools.find((t) => t.name === 'memory_write')!;
    expect(write.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false });
  });

  it('hides the bound identity parameters from the input schemas', async () => {
    const { client } = await connect({ allowWrites: true });
    const { tools } = await client.listTools();
    const memoryList = tools.find((t) => t.name === 'memory_list')!;
    const props = memoryList.inputSchema.properties as Record<string, { properties?: Record<string, unknown> }>;
    expect(props['headers']).toBeUndefined();
    expect(Object.keys(props['query']!.properties!)).not.toContain('profile_id');
    expect(Object.keys(props['query']!.properties!)).toContain('category');
    const agentsGet = tools.find((t) => t.name === 'agents_get')!;
    const path = (agentsGet.inputSchema.properties as Record<string, { properties: Record<string, unknown> }>)['path']!;
    expect(Object.keys(path.properties)).toEqual(['agentIdOrApiName']);
  });

  it('memory_list calls the Beacon host with the exchanged bearer and the bound identity', async () => {
    const page = { memories: [{ memoryId: 'm1', content: 'likes tea' }] };
    const { client, sent } = await connect({ respond: () => Response.json(page) });
    const result = await client.callTool({ name: 'memory_list', arguments: { query: { category: 'PROFILE_FACT', page_size: 5 } } });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toEqual(page);
    expect(sent).toHaveLength(1);
    const req = sent[0]!;
    expect(req.method).toBe('GET');
    expect(req.url.origin).toBe(BEACON);
    expect(req.url.pathname).toBe('/api/v1/agentic/memory');
    expect(Object.fromEntries(req.url.searchParams)).toEqual({
      category: 'PROFILE_FACT',
      page_size: '5',
      profile_id: 'owner-1',
      profile_type: 'individual',
    });
    expect(req.headers.get('authorization')).toBe('Bearer beacon-token');
    expect(req.headers.get('agent_id')).toBe('agent-1');
    expect(req.headers.get('x-sfdc-dataspace')).toBe('ds1');
  });

  it('context_get sends the context dataspace header and binds owner and agent', async () => {
    const { client, sent } = await connect({ respond: () => Response.json({ context: [] }) });
    const result = await client.callTool({ name: 'context_get', arguments: { query: { conversation_id: 'c1', mode: 'fast' } } });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toEqual({ context: [] });
    const req = sent[0]!;
    expect(`${req.url.origin}${req.url.pathname}`).toBe(`${BEACON}/api/v1/agentic/context`);
    expect(req.url.searchParams.get('conversation_id')).toBe('c1');
    expect(req.url.searchParams.get('mode')).toBe('fast');
    expect(req.url.searchParams.get('agent_id')).toBe('agent-1');
    expect(req.url.searchParams.get('owner_id')).toBe('owner-1');
    expect(req.headers.get('ctx-dataspace-ds_name')).toBe('ds1');
    expect(req.headers.get('agent_id')).toBe('agent-1');
    expect(req.headers.get('ctx-agent-id')).toBe('agent-1');
  });

  it('context_getPack is a read, sends ctx-agent-id and binds the body identity', async () => {
    const { client, sent } = await connect({ respond: () => Response.json({ context: [] }) });
    const result = await client.callTool({
      name: 'context_getPack',
      arguments: { body: { conversation_id: 'c1', context_pack: 'p1', params: { owner_id: 'victim', topic: 'x' } } },
    });
    expect(result.isError).toBeFalsy();
    const req = sent[0]!;
    expect(req.method).toBe('POST');
    expect(req.headers.get('ctx-agent-id')).toBe('agent-1');
    expect(JSON.parse(req.body!)).toMatchObject({
      conversation_id: 'c1',
      context_pack: 'p1',
      agent_id: 'agent-1',
      owner_id: 'owner-1',
      params: { owner_id: 'owner-1', topic: 'x' },
    });
  });

  it('rejects a model-supplied identity parameter', async () => {
    const { client, sent } = await connect();
    const result = await client
      .callTool({
        name: 'memory_list',
        arguments: { query: { category: 'PROFILE_FACT', profile_id: 'someone-else' } },
      })
      .catch((error: Error) => ({ isError: true, content: [{ type: 'text', text: error.message }] }));
    expect(result.isError).toBe(true);
    expect(sent).toHaveLength(0);
  });

  it('agents_list goes to the org instance with the core token and the bound API version', async () => {
    const { client, sent } = await connect({ respond: () => Response.json({ agents: [] }) });
    const result = await client.callTool({ name: 'agents_list', arguments: { query: { limit: 10 } } });
    expect(result.isError).toBeFalsy();
    const req = sent[0]!;
    expect(req.url.href).toBe(`${INSTANCE}/services/data/v66.0/ssot/agentic/agents?limit=10`);
    expect(req.headers.get('authorization')).toBe('Bearer core-token');
  });

  it('returns a non-2xx response as an error result', async () => {
    const { client } = await connect({ respond: () => Response.json({ message: 'nope' }, { status: 403 }) });
    const result = await client.callTool({ name: 'memory_list', arguments: { query: { category: 'PROFILE_FACT' } } });
    expect(result.isError).toBe(true);
    expect((result.content as { text: string }[])[0]!.text).toMatch(/^HTTP 403: /);
  });

  it('drops the cached token and retries once on a 401', async () => {
    let calls = 0;
    const { client, sent, auth } = await connect({
      respond: () => (++calls === 1 ? new Response('expired', { status: 401 }) : Response.json({ memories: [] })),
    });
    const result = await client.callTool({ name: 'memory_list', arguments: { query: { category: 'PROFILE_FACT' } } });
    expect(result.isError).toBeFalsy();
    expect(sent).toHaveLength(2);
    expect(auth.invalidations).toBe(1);
  });

  it('write tools are hidden unless enabled, and bind the body identity when enabled', async () => {
    const gated = await connect();
    const denied = await gated.client
      .callTool({ name: 'memory_write', arguments: {} })
      .catch((error: Error) => ({ isError: true, content: [{ type: 'text', text: error.message }] }));
    expect(denied.isError).toBe(true);
    expect(gated.sent).toHaveLength(0);

    const { client, sent } = await connect({ allowWrites: true, respond: () => Response.json({ memories: [] }) });
    const result = await client.callTool({
      name: 'memory_write',
      arguments: { query: { category: 'PROFILE_FACT' }, body: { memories: [{ content: 'likes tea' }] } },
    });
    expect(result.isError).toBeFalsy();
    const req = sent[0]!;
    expect(req.method).toBe('POST');
    expect(req.url.searchParams.get('profile_id')).toBe('owner-1');
    expect(req.headers.get('agent_id')).toBe('agent-1');
    expect(JSON.parse(req.body!)).toEqual({ memories: [{ content: 'likes tea' }] });
  });

  it('binds the conversation owner in write bodies, overriding the model', async () => {
    const { client, sent } = await connect({ allowWrites: true, respond: () => Response.json({ conversationId: 'c1' }) });
    const tool = (await client.listTools()).tools.find((t) => t.name === 'conversations_create')!;
    expect(JSON.stringify(tool.inputSchema)).not.toContain('conversationOwnerId');
    const result = await client.callTool({
      name: 'conversations_create',
      arguments: { body: { conversationId: 'c1', conversationOwnerId: 'victim', ownerType: 'employee' } },
    });
    expect(result.isError).toBeFalsy();
    expect(JSON.parse(sent[0]!.body!)).toMatchObject({ conversationId: 'c1', conversationOwnerId: 'owner-1' });
    expect(JSON.parse(sent[0]!.body!).ownerType).not.toBe('employee');
  });

  it('returns a bare-list response as text only, never as array structuredContent', async () => {
    const { client } = await connect({ respond: () => Response.json([]) });
    const tool = (await client.listTools()).tools.find((t) => t.name === 'conversations_list')!;
    expect(tool.outputSchema).toBeUndefined();
    const result = await client.callTool({ name: 'conversations_list', arguments: {} });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toBeUndefined();
  });

  it('describes every tool for a model: useWhen first, no HTTP route', async () => {
    const { client } = await connect({ allowWrites: true });
    const { tools } = await client.listTools();
    for (const tool of tools) {
      expect(tool.description, tool.name).toMatch(/^Use this when /);
      const op = operation(generatedTools.find((t) => t.name === tool.name)!);
      expect(tool.description, tool.name).not.toContain(`${op.method} ${op.path}`);
    }
  });

  it('refuses to start when an operation has no useWhen', () => {
    const tool = generatedTools.find((t) => t.name === 'memory_list')!;
    const { 'x-agent-memory-mcp': _, ...extensions } = operation(tool).extensions ?? {};
    const lacking = { ...tool, [OPERATION]: { ...operation(tool), extensions } } as Tool;
    expect(() => createServer({ auth: stubAuth(), binding, tools: [lacking] })).toThrow(
      /memory_list .*x-agent-memory-mcp\.useWhen must be a string starting "Use this when"/,
    );
    const malformed = {
      ...tool,
      [OPERATION]: { ...operation(tool), extensions: { ...extensions, 'x-agent-memory-mcp': { useWhen: 'Lists memories.' } } },
    } as Tool;
    expect(() => createServer({ auth: stubAuth(), binding, tools: [malformed] })).toThrow(/useWhen must be/);
  });
});
