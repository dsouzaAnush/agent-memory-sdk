// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

// A runnable stdio MCP server built only from Forge's generated tools
// (../out/mcp) plus three things Forge leaves to the server:
//
//   1. Routing and auth. Each tool's operation carries the spec's
//      `x-agent-memory-auth` (derived from its security scheme), which picks the
//      host and the token: `beacon` -> the Beacon (a360) host with the exchanged
//      Data Cloud bearer, `instance` -> the org instance URL with the core OAuth
//      token. Both come from the SDK's auth
//      (ContextAuth / ApiKeyAuth), which runs the exchange and allowlists hosts.
//   2. Identity binding. One trusted binding per server instance, as in the
//      hosted app's agent runtime: every parameter the spec's
//      `x-agent-memory-bindings` names (agent id, owner, owner type, dataspace,
//      API version) comes from the environment, is removed from the tools' input
//      schemas, and is set on every call. Model input never selects identity.
//   3. Write gating. Tools that are not read-only (`readOnlyHint`, or the
//      spec's `x-agent-memory-read-only` for a read-only POST) are registered only with
//      AGENT_MEMORY_ALLOW_WRITES=1 (the hosted app's writesEnabled()).
//
// Run: AGENT_MEMORY_AGENT_ID=... AGENT_MEMORY_OWNER_ID=... AGENT_MEMORY_API_KEY=... \
//      AGENTIC_CONTEXT_SECRET_SERVER_URL=https://... npx tsx mcp/server.ts
// Or the connected-app JWT flow: SF_CONSUMER_KEY, SF_SUBJECT, SF_LOGIN_URL, SF_PRIVATE_KEY_PATH.
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { McpServer } from '@modelcontextprotocol/server';
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import { ApiKeyAuth, ContextAuth, type CoreCredentialsProvider, type TokenProvider } from '../../typescript/src/auth.ts';
import type { Tool } from '../out/mcp/_/tool.js';
import { api, operation, registerTools, tools as generatedTools } from '../out/mcp/index.js';

/** What the server needs from an auth: the SDK's ContextAuth, ApiKeyAuth and UserContextAuth all fit. */
export type Credentials = TokenProvider & CoreCredentialsProvider & { getBaseUrl(): Promise<string> };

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
}

type Route = 'beacon' | 'instance';
type Location = 'path' | 'query' | 'headers' | 'body';
type JsonObject = Record<string, unknown>;
type Args = Readonly<JsonObject>;
/** The values the server sets on a tool's calls, by argument and wire name. */
type Bound = Partial<Record<Location, Record<string, string>>>;

/** The values of the spec's `x-agent-memory-bindings` names. Profile and owner are the same identity. */
const BINDINGS: Record<string, (binding: Binding) => string> = {
  agentId: (b) => b.agentId,
  ownerId: (b) => b.ownerId,
  ownerType: (b) => b.ownerType,
  profileId: (b) => b.ownerId,
  profileType: (b) => b.ownerType,
  dataspace: (b) => b.dataspace,
  apiVersion: (b) => b.apiVersion,
};

/** The route of a tool, from the spec's `x-agent-memory-auth`. Fails on a missing or unknown value. */
function routeOf(tool: Tool): Route {
  const auth = operation(tool).extensions?.['x-agent-memory-auth'];
  if (auth !== 'beacon' && auth !== 'instance')
    throw new Error(`${tool.name}: x-agent-memory-auth is ${JSON.stringify(auth)}, not beacon or instance; regenerate out/`);
  return auth;
}

/** Whether a tool only reads: Forge's `readOnlyHint` (GET/HEAD/OPTIONS), or a read-only POST the spec marks. */
function readsOnly(tool: Tool): boolean {
  return tool.annotations?.readOnlyHint === true || operation(tool).extensions?.['x-agent-memory-read-only'] === true;
}

/**
 * The tool's description as a prompt for a model, in the hosted app's style:
 * the operation's `x-agent-memory-mcp.useWhen` ("Use this when…"), a blank
 * line, then Forge's description (the spec description, or its summary, and
 * any lifecycle or confirmation notes) with hard-wrapped lines joined. Forge's
 * last paragraph, `METHOD /path`, is dropped: the server picks the host and
 * binds identity, so the route is nothing a model can act on. Fails on a
 * missing or malformed useWhen, so no operation ships without one.
 */
function describe(tool: Tool): string {
  const op = operation(tool);
  const hint = op.extensions?.['x-agent-memory-mcp'] as JsonObject | undefined;
  const useWhen = hint?.useWhen;
  if (typeof useWhen !== 'string' || !useWhen.startsWith('Use this when'))
    throw new Error(
      `${tool.name} (${op.method} ${op.path}): x-agent-memory-mcp.useWhen must be a string starting "Use this when", got ${JSON.stringify(useWhen)}; add it in typescript/spec/openapi.yaml and regenerate out/`,
    );
  const route = `\n\n${op.method} ${op.path}`;
  const forge = tool.description?.endsWith(route) ? tool.description.slice(0, -route.length) : (tool.description ?? '');
  const body = forge
    .split(/\n{2,}/)
    .map((paragraph) => paragraph.replace(/\s*\n\s*/g, ' ').trim())
    .filter(Boolean)
    .join('\n\n');
  return body ? `${useWhen.trim()}\n\n${body}` : useWhen.trim();
}

/** The argument that holds a parameter, by the binding's `location` (OpenAPI's `in`, or `body`). */
const ARGUMENTS: Record<string, Location> = { path: 'path', query: 'query', header: 'headers', body: 'body' };

/** The values the binding sets on `tool`'s calls, from the spec's `x-agent-memory-bindings`. Fails on a name it doesn't know. */
function boundOf(tool: Tool, binding: Binding): Bound {
  const refs = (operation(tool).extensions?.['x-agent-memory-bindings'] ?? []) as { location: string; wire: string; binding: string }[];
  const bound: Bound = {};
  for (const ref of refs) {
    const location = Object.hasOwn(ARGUMENTS, ref.location) ? ARGUMENTS[ref.location] : undefined;
    const value = Object.hasOwn(BINDINGS, ref.binding) ? BINDINGS[ref.binding]!(binding) : undefined;
    if (location === undefined || value === undefined) throw new Error(`${tool.name}: unknown binding ${ref.binding} in ${ref.location} ${ref.wire}`);
    (bound[location] ??= {})[ref.wire] = value;
  }
  return bound;
}

type ObjectSchema = JsonObject & { properties?: JsonObject; required?: string[]; $defs?: JsonObject; $ref?: string };

/** `schema` without the `names` properties, or undefined when none are left. */
function without(schema: ObjectSchema, names: string[]): ObjectSchema | undefined {
  if (!schema.properties) return schema;
  const properties = Object.fromEntries(
    Object.entries(schema.properties)
      .filter(([name]) => !names.includes(name))
      .map(([name, value]) => {
        // `params.owner_id` takes `owner_id` out of `params` (an emptied object stays, it may allow more).
        const inner = names.filter((n) => n.startsWith(`${name}.`)).map((n) => n.slice(name.length + 1));
        return [name, inner.length ? (without(value as ObjectSchema, inner) ?? { ...(value as ObjectSchema), properties: {} }) : value];
      }),
  );
  if (Object.keys(properties).length === 0) return undefined;
  return { ...schema, properties, ...(schema.required && { required: schema.required.filter((name) => !names.includes(name)) }) };
}

/** Whether `schema` (or the `$defs` entry its root `$ref` names) describes a JSON object. */
function isObjectSchema(schema: ObjectSchema | undefined): boolean {
  const ref = schema?.$ref?.match(/^#\/\$defs\/(.+)$/)?.[1];
  const root = ref ? (schema?.$defs?.[ref] as ObjectSchema | undefined) : schema;
  return root?.type === 'object';
}

/**
 * The tool as the server lists it: its description rebuilt by {@link describe},
 * and the bound parameters taken out of its input schema, so a
 * model can neither see nor send them (`additionalProperties: false` rejects
 * them). A `$ref` body is inlined from `$defs` to drop its bound fields.
 * Spreading keeps the hidden operation symbol.
 */
function withoutBound(tool: Tool, bound: Bound, readOnly: boolean): Tool {
  const schema = tool.inputSchema as ObjectSchema;
  const properties: JsonObject = { ...schema.properties };
  const defs: JsonObject = { ...schema.$defs };
  let required = [...(schema.required ?? [])];
  for (const [location, values] of Object.entries(bound) as [Location, Record<string, string>][]) {
    let part = properties[location] as ObjectSchema | undefined;
    if (!part) continue;
    const ref = part.$ref?.match(/^#\/\$defs\/(.+)$/)?.[1];
    if (ref && schema.$defs?.[ref]) part = schema.$defs[ref] as ObjectSchema;
    const kept = without(part, Object.keys(values));
    if (kept) properties[location] = kept;
    else delete properties[location];
    // The stripped copy is inlined; drop the original definition if nothing else points at it.
    if (ref && !JSON.stringify({ properties, $defs: { ...schema.$defs, [ref]: undefined } }).includes(`"#/$defs/${ref}"`)) delete defs[ref];
    if (!kept?.required?.length && location !== 'body') required = required.filter((name) => name !== location);
  }
  // A read-only POST (x-agent-memory-read-only) is listed as the read it is.
  const annotations = readOnly && !tool.annotations?.readOnlyHint ? { ...tool.annotations, readOnlyHint: true, destructiveHint: false } : tool.annotations;
  return {
    ...tool,
    description: describe(tool),
    inputSchema: { ...schema, properties, required, ...(schema.$defs && { $defs: defs }) } as Tool['inputSchema'],
    ...(annotations && { annotations }),
    // MCP requires an object outputSchema and object structuredContent. A response that may be a
    // bare list (conversations) stays text only: without outputSchema the generated call sends no structuredContent.
    outputSchema: isObjectSchema(tool.outputSchema as ObjectSchema | undefined) ? tool.outputSchema : undefined,
  };
}

/** The call's arguments with the binding set: bound values win over anything passed. */
function bindArgs(args: Args, bound: Bound): Args {
  const out: JsonObject = { ...args };
  for (const [location, values] of Object.entries(bound)) {
    const given = args[location];
    // A missing body still carries the bound identity; a non-object body has nowhere to put it.
    if (location === 'body' && given !== undefined && (typeof given !== 'object' || given === null || Array.isArray(given)))
      throw new Error('This tool binds identity fields in the request body, so the body must be a JSON object.');
    const merged: JsonObject = { ...(given as JsonObject | undefined) };
    for (const [wire, value] of Object.entries(values)) {
      const [outer, inner] = wire.split('.', 2) as [string, string | undefined];
      if (inner === undefined) merged[outer] = value;
      else merged[outer] = { ...(merged[outer] as JsonObject | undefined), [inner]: value };
    }
    out[location] = merged;
  }
  return out;
}

/**
 * Registers `tool` on `server` with its calls' arguments bound before the
 * generated callback builds the request. registerTools only calls
 * `registerTool`, so this adapter stands in for the server.
 */
function registerTool(server: McpServer, tool: Tool, bound: Bound, options: Parameters<typeof registerTools>[2]): void {
  const adapter = {
    registerTool: (name: string, config: never, callback: (args: Args) => unknown) =>
      server.registerTool(name, config, (args: Args) => callback(bindArgs(args, bound)) as never),
  };
  registerTools(adapter as McpServer, [tool], options);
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
  const target = async (): Promise<[token: string, base: string]> => {
    if (route === 'beacon') return Promise.all([opts.auth.getToken(), opts.beaconBaseUrl ?? opts.auth.getBaseUrl()]);
    const core = await opts.auth.getCoreCreds();
    return [core.accessToken, core.instanceUrl];
  };
  const attempt = async (request: Request, url: URL): Promise<Response> => {
    const [token, base] = await target();
    const headers = new Headers(request.headers);
    headers.set('authorization', `Bearer ${token}`);
    // The body streams through (Node's fetch needs `duplex` for that; lib.dom's RequestInit lacks it).
    const init: RequestInit & { duplex: 'half' } = { method: request.method, headers, body: request.body, redirect: 'error', duplex: 'half' };
    return send(new Request(base.replace(/\/+$/, '') + url.pathname + url.search, init));
  };
  return async (input, init) => {
    const request = input instanceof Request && !init ? input : new Request(input, init);
    const url = new URL(request.url);
    if (url.origin !== PLACEHOLDER) throw new Error('refusing a request outside the routed origin');
    const retry = opts.auth.invalidate ? request.clone() : undefined;
    const response = await attempt(request, url);
    if (response.status !== 401 || !retry) return response;
    opts.auth.invalidate!();
    return attempt(retry, url);
  };
}

/** Builds the MCP server: the generated tools, routed, bound and gated. Not connected to a transport. */
export function createServer(opts: ServerOptions): McpServer {
  const server = new McpServer({ name: 'agent-memory-generated', version: api.version });
  const fetches: Record<Route, typeof globalThis.fetch> = { beacon: routedFetch('beacon', opts), instance: routedFetch('instance', opts) };
  for (const tool of opts.tools ?? generatedTools) {
    const route = routeOf(tool);
    const bound = boundOf(tool, opts.binding);
    const readOnly = readsOnly(tool);
    if (!readOnly && !opts.allowWrites) continue;
    registerTool(server, withoutBound(tool, bound, readOnly), bound, { baseUrl: PLACEHOLDER, fetch: fetches[route] });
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
      // The SDK's default dataspace (AgentContextClient, typescript/src/client.ts).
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
