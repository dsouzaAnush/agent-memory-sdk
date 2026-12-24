// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

// A runnable stdio MCP server built only from Forge's generated tools
// (../out/mcp) plus three things Forge leaves to the server:
//
//   1. Routing and auth. Every tool's HTTP operation is looked up in the same
//      overlaid spec Forge generated from (../out/openapi.json). Its security
//      scheme picks the host and the token: `bearerAuth` -> the Beacon (a360)
//      host with the exchanged Data Cloud bearer, `salesforceOAuth` -> the org
//      instance URL with the core OAuth token. Both come from the SDK's auth
//      (ContextAuth / ApiKeyAuth), which runs the exchange and allowlists hosts.
//   2. Identity binding. One trusted binding per server instance, as in the
//      hosted app's agent runtime: agent id, owner, owner type, dataspace and API
//      version come from the environment, are removed from the tools' input
//      schemas, and are set on every call. Model input never selects identity.
//   3. Write gating. Tools that are not read-only are registered only with
//      AGENT_MEMORY_ALLOW_WRITES=1 (the hosted app's writesEnabled()).
//
// Run: AGENT_MEMORY_AGENT_ID=... AGENT_MEMORY_OWNER_ID=... AGENT_MEMORY_API_KEY=... \
//      AGENTIC_CONTEXT_SECRET_SERVER_URL=https://... npx tsx mcp/server.ts
// Or the connected-app JWT flow: SF_CONSUMER_KEY, SF_SUBJECT, SF_LOGIN_URL, SF_PRIVATE_KEY_PATH.
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { McpServer } from '@modelcontextprotocol/server';
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import { ApiKeyAuth, ContextAuth } from '../../typescript/src/auth.ts';
import type { Tool } from '../out/mcp/_/tool.js';
import { api, operation, registerTools, tools as generatedTools } from '../out/mcp/index.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const SPEC = resolve(HERE, '../out/openapi.json');

/** What the server needs from an auth: the SDK's ContextAuth, ApiKeyAuth and UserContextAuth all fit. */
export interface Credentials {
  getToken(): string | Promise<string>;
  /** The Beacon base URL the exchange discovered (`https://{host}`). */
  getBaseUrl(): Promise<string>;
  /** Leg 1 of the exchange: the core token and the org instance URL it is valid on. */
  getCoreCreds(): Promise<{ accessToken: string; instanceUrl: string }>;
  invalidate?(): void;
}

/** The identity every call is made with. Never taken from model input. */
export interface Binding {
  agentId: string;
  ownerId: string;
  ownerType: 'individual' | 'employee';
  dataspace: string;
  /** Salesforce API version for the org-instance (Agent Configuration) paths, e.g. "66.0". */
  apiVersion: string;
}

export interface ServerOptions {
  auth: Credentials;
  binding: Binding;
  /** Register tools that are not read-only. Default false. */
  allowWrites?: boolean;
  /** Overrides the Beacon base URL the exchange discovers (e.g. a regional host). */
  beaconBaseUrl?: string;
  /** Sends the API requests; global `fetch` by default. Tests pass a stub. */
  fetch?: typeof globalThis.fetch;
  /** Defaults to the generated tools; tests may pass a subset. */
  tools?: readonly Tool[];
  /** The overlaid OpenAPI document the tools were generated from. Defaults to ../out/openapi.json. */
  spec?: OpenApiDocument;
}

type Route = 'beacon' | 'instance';

/** The security schemes of the spec (typescript/spec/openapi.yaml), by the host and token they mean. */
const ROUTES: Record<string, Route> = { bearerAuth: 'beacon', salesforceOAuth: 'instance' };

interface OpenApiDocument {
  security?: Record<string, unknown>[];
  paths: Record<string, Record<string, { security?: Record<string, unknown>[] } | unknown>>;
}

/**
 * The route of each operation, `METHOD /path/template`, from its security
 * requirement (the operation's own, else the document's). Fails on a scheme
 * this server doesn't know, so a new auth in the spec can't fall through to
 * the wrong host.
 */
export function routesOf(spec: OpenApiDocument): Map<string, Route> {
  const routes = new Map<string, Route>();
  for (const [path, item] of Object.entries(spec.paths)) {
    for (const [method, op] of Object.entries(item)) {
      if (!['get', 'put', 'post', 'delete', 'patch', 'head', 'options'].includes(method)) continue;
      const security = (op as { security?: Record<string, unknown>[] }).security ?? spec.security ?? [];
      const schemes = new Set(security.flatMap((requirement) => Object.keys(requirement)));
      const kinds = new Set<Route | 'unknown'>([...schemes].map((scheme) => (Object.hasOwn(ROUTES, scheme) ? ROUTES[scheme]! : 'unknown')));
      const [kind] = kinds;
      if (kinds.size !== 1 || kind === undefined || kind === 'unknown') {
        throw new Error(`${method.toUpperCase()} ${path}: no single known security scheme (${[...schemes].join(', ') || 'none'})`);
      }
      routes.set(`${method.toUpperCase()} ${path}`, kind);
    }
  }
  return routes;
}

/** Whether a tool only reads: Forge derives `readOnlyHint` from the HTTP method (GET/HEAD/OPTIONS). */
export function isReadOnly(tool: Tool): boolean {
  return tool.annotations?.readOnlyHint === true;
}

type Location = 'path' | 'query' | 'headers';
type Bound = Record<Location, Record<string, string>>;

/** The parameters the server sets from the binding, by where they go. Names are the spec's wire names. */
function boundParams(binding: Binding): Bound {
  return {
    path: { version: binding.apiVersion },
    query: {
      agent_id: binding.agentId,
      owner_id: binding.ownerId,
      owner_type: binding.ownerType,
      profile_id: binding.ownerId,
      profile_type: binding.ownerType,
    },
    headers: {
      agent_id: binding.agentId,
      owner_id: binding.ownerId,
      dataspace: binding.dataspace,
      'x-sfdc-dataspace': binding.dataspace,
      'ctx-dataspace-ds_name': binding.dataspace,
    },
  };
}

/** Request-body fields that carry identity: overwritten on every call (their schemas are $refs, so they stay listed). */
const BOUND_BODY_FIELDS = { agent_id: 'agentId', owner_id: 'ownerId' } as const;

type JsonObject = Record<string, unknown>;

/**
 * The tool with the bound parameters taken out of its input schema, so a
 * model can neither see nor send them (`additionalProperties: false` rejects
 * them). Spreading keeps the hidden operation symbol.
 */
function withoutBound(tool: Tool, bound: Bound): Tool {
  const schema = tool.inputSchema as JsonObject & { properties?: JsonObject; required?: string[] };
  const properties: JsonObject = { ...schema.properties };
  let required = [...(schema.required ?? [])];
  for (const location of ['path', 'query', 'headers'] as const) {
    const part = properties[location] as (JsonObject & { properties?: JsonObject; required?: string[] }) | undefined;
    if (!part?.properties) continue;
    const names = Object.keys(bound[location]);
    const kept = Object.fromEntries(Object.entries(part.properties).filter(([name]) => !names.includes(name)));
    const keptRequired = (part.required ?? []).filter((name) => !names.includes(name));
    if (Object.keys(kept).length === 0) {
      delete properties[location];
    } else {
      properties[location] = { ...part, properties: kept, ...(part.required && { required: keptRequired }) };
    }
    if (keptRequired.length === 0) required = required.filter((name) => name !== location);
  }
  return { ...tool, inputSchema: { ...schema, properties, required } as Tool['inputSchema'] };
}

/** The call's arguments with the binding set: bound values win over anything passed. */
function bindArgs(tool: Tool, args: JsonObject, bound: Bound, binding: Binding): JsonObject {
  const op = operation(tool);
  const out: JsonObject = { ...args };
  const pathNames = [...op.path.matchAll(/\{([^}]+)\}/g)].map((match) => match[1]!);
  const wanted: Record<Location, string[]> = {
    path: pathNames,
    query: (op.query ?? []).map((q) => q.name),
    headers: [...(op.headers ?? [])],
  };
  for (const location of ['path', 'query', 'headers'] as const) {
    const values = Object.fromEntries(Object.entries(bound[location]).filter(([name]) => wanted[location].includes(name)));
    if (Object.keys(values).length) out[location] = { ...(args[location] as JsonObject | undefined), ...values };
  }
  const body = args['body'];
  if (op.body && body && typeof body === 'object' && !Array.isArray(body)) {
    const fields = Object.entries(BOUND_BODY_FIELDS).filter(([field]) => field in body);
    if (fields.length) out['body'] = { ...body, ...Object.fromEntries(fields.map(([field, key]) => [field, binding[key]])) };
  }
  return out;
}

/** Placeholder origin the generated runtime builds URLs on; the routed fetch swaps in the real host. */
const PLACEHOLDER = 'https://route.forge.invalid';

/**
 * The fetch for one route: resolves the host and token from the auth, sends
 * the request there with `Authorization: Bearer`, never follows a redirect
 * (it would carry the token to another host), and on a 401 drops the cached
 * token and retries once, as the SDK does.
 */
function routedFetch(route: Route, opts: ServerOptions): typeof globalThis.fetch {
  const send = opts.fetch ?? globalThis.fetch;
  return async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.origin !== PLACEHOLDER) throw new Error('refusing a request outside the routed origin');
    const body = request.method === 'GET' || request.method === 'HEAD' ? undefined : await request.text();
    for (let attempt = 0; ; attempt++) {
      let base: string;
      let token: string;
      if (route === 'beacon') {
        token = await opts.auth.getToken();
        base = opts.beaconBaseUrl ?? (await opts.auth.getBaseUrl());
      } else {
        const core = await opts.auth.getCoreCreds();
        token = core.accessToken;
        base = core.instanceUrl;
      }
      const headers = new Headers(request.headers);
      headers.set('authorization', `Bearer ${token}`);
      const response = await send(base.replace(/\/+$/, '') + url.pathname + url.search, {
        method: request.method,
        headers,
        redirect: 'error',
        ...(body ? { body } : {}),
      });
      if (response.status !== 401 || attempt > 0 || !opts.auth.invalidate) return response;
      opts.auth.invalidate();
    }
  };
}

/** Builds the MCP server: the generated tools, routed, bound and gated. Not connected to a transport. */
export function createServer(opts: ServerOptions): McpServer {
  const spec = opts.spec ?? (JSON.parse(readFileSync(SPEC, 'utf8')) as OpenApiDocument);
  const routes = routesOf(spec);
  const bound = boundParams(opts.binding);
  const server = new McpServer({ name: 'agent-memory-generated', version: api.version });

  // registerTools only calls server.registerTool; this shim sets the binding on
  // each call's arguments before the generated callback builds the request.
  const register = server.registerTool.bind(server) as unknown as (
    name: string,
    config: unknown,
    callback: (args: JsonObject, ctx: unknown) => unknown,
  ) => unknown;
  const toolsByName = new Map<string, Tool>();
  const binder = {
    registerTool: (name: string, config: unknown, callback: (args: JsonObject, ctx: unknown) => unknown) =>
      register(name, config, (args, ctx) => callback(bindArgs(toolsByName.get(name)!, args, bound, opts.binding), ctx)),
  } as unknown as McpServer;

  for (const tool of opts.tools ?? generatedTools) {
    const op = operation(tool);
    const route = routes.get(`${op.method} ${op.path}`);
    if (!route) throw new Error(`${tool.name}: ${op.method} ${op.path} is not in the spec; regenerate out/`);
    if (!isReadOnly(tool) && !opts.allowWrites) continue;
    toolsByName.set(tool.name, tool);
    registerTools(binder, [withoutBound(tool, bound)], { baseUrl: PLACEHOLDER, fetch: routedFetch(route, opts) });
  }
  return server;
}

function required(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name];
  if (!value) throw new Error(`set ${name}`);
  return value;
}

/** The SDK auth the environment names: an API key (demo/onboarding) or the connected-app JWT flow. */
export function authFromEnv(env: NodeJS.ProcessEnv = process.env): ContextAuth | ApiKeyAuth {
  const aid = required(env, 'AGENT_MEMORY_AGENT_ID');
  const xid = required(env, 'AGENT_MEMORY_OWNER_ID');
  // stdout is the MCP channel: the SDK's audit lines (key fingerprint only) go to stderr.
  const logger = { info: console.error, warn: console.error };
  if (env.AGENT_MEMORY_API_KEY) return new ApiKeyAuth({ apiKey: env.AGENT_MEMORY_API_KEY, aid, xid, logger });
  return new ContextAuth({
    privateKey: readFileSync(required(env, 'SF_PRIVATE_KEY_PATH'), 'utf8'),
    consumerKey: required(env, 'SF_CONSUMER_KEY'),
    subject: required(env, 'SF_SUBJECT'),
    loginUrl: required(env, 'SF_LOGIN_URL'),
    aid,
    xid,
  });
}

function httpsOnly(url: string): string {
  if (!url.startsWith('https://')) throw new Error('AGENT_MEMORY_BASE_URL must be https:// (it receives the bearer token)');
  return url;
}

export function optionsFromEnv(env: NodeJS.ProcessEnv = process.env): ServerOptions {
  const auth = authFromEnv(env);
  return {
    auth,
    binding: {
      agentId: auth.aid,
      ownerId: auth.xid,
      ownerType: auth.defaultOwnerType,
      dataspace: env.CDP_DATASPACE || 'default',
      apiVersion: env.AGENT_MEMORY_API_VERSION || '66.0',
    },
    allowWrites: env.AGENT_MEMORY_ALLOW_WRITES === '1',
    ...(env.AGENT_MEMORY_BASE_URL && { beaconBaseUrl: httpsOnly(env.AGENT_MEMORY_BASE_URL) }),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const opts = optionsFromEnv();
  await createServer(opts).connect(new StdioServerTransport());
  console.error(`agent-memory MCP server on stdio (writes ${opts.allowWrites ? 'enabled' : 'disabled'})`);
}
