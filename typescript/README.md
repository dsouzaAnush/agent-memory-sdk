# @anushdsouza/agent-memory-sdk (TypeScript)

The TypeScript counterpart of the Python `agent-context-sdk`: the same Context
Service client, the same auth types, the same record shape and the same
agent-facing tools. It has the LangGraph, OpenAI, Claude and Google ADK
adapters; Foundry is Python-only because Microsoft Agent Framework has no
TypeScript SDK. Names are the Python names in camelCase. It also has adapters
for JavaScript frameworks Python doesn't cover, such as the Vercel AI SDK and
eve.

> **Community package.** Its npm name is `@anushdsouza/agent-memory-sdk`, so it
> doesn't take the official SDK's name, `agent-context-sdk`. Maintained alongside
> the Python SDK, not an official Salesforce release, and published under the same license
> (`LICENSE.txt`, shipped in the package). Tested offline against a fake Beacon and
> live against a Data 360 org with Heroku Managed Inference.

## Install

```sh
npm install @anushdsouza/agent-memory-sdk
```

Node 22 or later. The core has no dependencies; each adapter imports its
framework, so install the one you use (for example `@langchain/core` for
`@anushdsouza/agent-memory-sdk/langgraph`).

## Build and release

```sh
npm run build      # dist/ (JavaScript + types), skills/, LICENSE.txt
npm pack           # builds, then writes anushdsouza-agent-memory-sdk-<version>.tgz
```

Releases run from `.github/workflows/typescript.yml`:
bump `version` in `package.json`, then push the tag `ts-v<version>`.

## Layout

The files mirror `src/agentic_context/` and `adapters/`:

| TypeScript | Python |
|---|---|
| `src/auth.ts`, `pkce.ts`, `stores.ts` | `auth.py`, `_pkce.py`, `stores.py` |
| `src/client.ts` | `client.py`, `client_async.py` (one async client for ingestion and retrieval) |
| `src/connections.ts` | `_connections.py` |
| `src/session.ts`, `retry.ts`, `models.ts` | `session.py`, `_retry.py`, `models.py` |
| `src/retrieval.ts`, `tool-specs.ts` | `retrieval.py` and the tool constants |
| `src/ace-sdk-client.ts`, `ace-sdk-tool-specs.ts` | `ace_sdk_client.py`, `ace_sdk_tool_specs.py` |
| `src/runtime.ts` | the shared adapter base |
| `src/langgraph/`, `adk/`, `claude/`, `openai/` | `adapters/<name>/src/agentic_context_<name>/` |
| `src/vercel-ai/`, `eve/`, `messages/`, `otel/`, … | none: TypeScript-only adapters (below) |
| `src/mappers/` | none: chat-message, Responses-item and OTel span mappers for those adapters |
| `src/generated/` | generated from [`spec/openapi.yaml`](spec/openapi.yaml); never hand-edited |

## Auth

Adapters hold no credentials. Every Beacon-facing call takes `auth` for the end
user it is for, and runs on that auth's own connection:

- `UserContextAuth`: a signed-in user. The owner is `auth.userId`.
- `ContextAuth` / `ApiKeyAuth`: one end user, by `xid`. The owner is the `xid`.

One session serves one owner. `release(auth)` ends a user's connection;
`close()` drains deliveries at shutdown.

```ts
import { ContextAuth } from '@anushdsouza/agent-memory-sdk';

const auth = new ContextAuth({
  privateKey: readFileSync('server.key', 'utf8'),
  consumerKey: '3MVG...',
  subject: 'integration@example.com',
  loginUrl: 'login.salesforce.com',
  aid: 'support-bot',
  xid: endUserId,
});
```

## Adapters

**LangGraph** (`@anushdsouza/agent-memory-sdk/langgraph`)

```ts
const adapter = new LangGraphAdapter({ agentId: 'support-bot' });
const tools = [...myTools, ...adapter.defaultTools(['PlanRules'])];   // once, at graph build
await graph.invoke(input, { callbacks: [adapter.handler({ auth })], configurable: { thread_id: sessionId } });
```

**OpenAI Agents SDK** (`@anushdsouza/agent-memory-sdk/openai`)

```ts
const adapter = new OpenAIAdapter({ agentId: 'support-bot' });
const result = await adapter.run(agent, input, { sessionId, auth, validPackIds: ['PlanRules'] });
```

**Claude Agent SDK** (`@anushdsouza/agent-memory-sdk/claude`)

```ts
const adapter = new ClaudeAdapter({ agentId: 'support-bot' });
const options = adapter.applyTo({ model, systemPrompt: MY_PROMPT }, sessionId, undefined, { auth });
for await (const message of query({ prompt, options })) { /* ... */ }
```

**Google ADK** (`@anushdsouza/agent-memory-sdk/adk`)

```ts
const adapter = new GoogleAdkAdapter({ agentId: 'support-bot' });
const agent = new LlmAgent({ name: 'support', model, tools: adapter.defaultTools() });
const runner = new InMemoryRunner({ agent, plugins: [adapter.plugin()] });
await adapter.bindAuth(session.id, auth);
```

**AWS Strands Agents** (`@anushdsouza/agent-memory-sdk/strands`)

```ts
const adapter = new StrandsAdapter({ agentId: 'support-bot' });
const agent = new Agent({ model, systemPrompt: MY_PROMPT, tools: myTools, plugins: [adapter.plugin(sessionId, { auth })] });
await agent.invoke('Where is my order?');
```

**No framework**: `AgentContextClient` is the adapter-free client
([docs/AGENT_CONTEXT_CLIENT.md](../docs/AGENT_CONTEXT_CLIENT.md)).

```ts
const ace = new AgentContextClient();
const { system_prompt_suffix } = await ace.startConversation(undefined, { auth });
ace.ingestCustomerMessage(userText);
const result = await ace.callTool(call.name, call.arguments);   // ace_get_context / ace_get_context_pack
ace.ingestAgentMessage(reply);
```

### TypeScript-only adapters

Same per-call `auth` model; no Python counterpart, so `parity.json` doesn't
list them. Each is pinned by its own tests, and the mappers by
`test/fixtures/frameworks/*.json`.

**Vercel AI SDK** (`@anushdsouza/agent-memory-sdk/vercel-ai`)

```ts
const adapter = new VercelAiAdapter({ agentId: 'support-bot' });
const result = await generateText({
  model,
  system: `${BASE}\n\n${await adapter.seedContext(sessionId, { auth })}`,
  tools: { ...myTools, ...adapter.tools(sessionId, { auth, validPackIds: ['PlanRules'] }) },
  prompt,
  onFinish: adapter.onFinish({ sessionId, auth, userMessage: prompt }),
});
```

**eve** (`@anushdsouza/agent-memory-sdk/eve`): a memory provider, so agent code doesn't change.

```ts
export default defineMemory({
  description: 'What this customer told us in earlier conversations.',
  provider: adapter.memoryProvider({ auth: ({ session }) => authFor(session.auth.current?.principalId) }),
  scope: byPrincipal,
});
```

**Mastra** (`@anushdsouza/agent-memory-sdk/mastra`): one processor, shared by every user; each request names its conversation and user in its `requestContext`.

```ts
const adapter = new MastraAdapter({ agentId: 'support-bot' });
const memory = adapter.processor();
const agent = new Agent({ id: 'support', name: 'Support', instructions: MY_PROMPT, model, tools: myTools, inputProcessors: [memory], outputProcessors: [memory] });
await agent.generate(prompt, { requestContext: adapter.requestContext(sessionId, { auth }) });
```

| Entry | Framework | Shape |
|---|---|---|
| `./messages` | Any LLM API: Chat Completions and look-alikes, Anthropic, Gemini, Bedrock Converse, Responses, Realtime, Assistants, batches | `tools(format)`, `callTool`, `ingestMessages` |
| `./otel` | Anything emitting OpenTelemetry GenAI spans; and any OTLP backend | `spanProcessor()` ingests GenAI spans (`auth` resolves each conversation's user); `AgentMemoryInstrumentor` / `instrumentAgentMemory` trace every Agent Memory call as GenAI memory spans ([guide](../docs/adapters/opentelemetry.md)) |
| `./bedrock-agents` | Amazon Bedrock Agents (`InvokeAgent`) | `actionGroup()`, `invoke(text, { sessionId, auth })`, `pushInvocations` |
| `./azure` | Azure AI Foundry Agent Service (Responses API) | `respond(input, { conversationId, agentName, auth })` |
| `./claude-managed-agents` | Claude Managed Agents | `answerToolUse`, `ingestSession`, `handleWebhook` |
| `./codex` | OpenAI Codex SDK and `codex exec --json` | `run(thread, prompt, { auth })` |
| `./agentforce` | Salesforce Agent API | `send(text, { sessionId, auth })`, `start` / `end`, `pushMessages` |
| `./elevenlabs` | ElevenLabs Agents | `handleWebhook(body, signature, secret, { auth })` |
| `./fin` | Fin (Intercom) | `context(conversationId, { auth })` for a data connector, `handleWebhook(body, signature, secret, { auth })`; pass `store` to remember posted parts across restarts; starter server in [`examples/fin-server.ts`](examples/fin-server.ts) |

Each framework is an optional peer dependency: install only the ones you use.

Where JavaScript frameworks differ, the adapter adapts and the reason is
recorded in [`parity.json`](parity.json): LangGraph.js runs the graph itself,
so the adapter is a callback handler rather than `run` / `stream`. ADK JS takes
a plugin rather than callback kwargs. The JS Agents SDK has no model-level run
hooks, so the OpenAI adapter reads `RunResult.newItems`.

## Staying in step with Python

Three checks keep this SDK from drifting:

- **Transport**: `src/generated/` is generated from `spec/openapi.yaml` by
  [Cloudflare Forge](https://github.com/cloudflare/forge). `npm run check:generated`
  fails if it is stale.
- **Surface**: `scripts/sdk_surface.py` lists every public Python name into
  `spec/sdk-surface.json`; CI fails if that file is stale. `npm run parity`
  fails unless each one is ported or marked not applicable, with the reason, in
  `parity.json`. A port that exists but is behind Python is marked `pending`
  and listed on every run (none today).
- **Behavior**: `scripts/build_fixtures.py` runs the Python SDK to write
  `test/fixtures/*.json` (record → entry, tool contract, pack versions, retry
  policy, OpenAI and Claude transcript mapping, the Fin adapter). The TypeScript tests must match
  them byte for byte.

## Development

```bash
npm install
npm run generate                 # regenerate src/generated from spec/openapi.yaml
npm run typecheck
npm test
npm run parity
npm run scaffold -- agentic_context_<name>   # start the port of a new Python adapter
```

From the repository root, after a Python change:

```bash
uv run python typescript/scripts/sdk_surface.py      # refresh spec/sdk-surface.json
uv run python typescript/scripts/build_fixtures.py   # refresh test/fixtures
```

`uuid` is a dev dependency only because `@google/adk` 2.5 imports it without
declaring it. The parity check uses the TypeScript compiler API, which
TypeScript 7 dropped, so the package pins `typescript@5.9`.
