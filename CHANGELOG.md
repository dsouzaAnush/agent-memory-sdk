# Changelog

All notable changes to `agent-context-sdk` (formerly `agentic-context`) are documented here. This project
follows [Semantic Versioning](https://semver.org/).

## [Unreleased]

### Added — Java adapters and single-user client
- **Java** (`java/`, not published): `AgentContextClient`, the single-user
  tool facade, in core; and new modules `adk` (`GoogleAdkAdapter`, Google ADK
  for Java 2.x), `agentforce` (`AgentforceAdapter`), `bedrock-agents`
  (`BedrockAgentsAdapter`, AWS SDK v2), `semantic-kernel`
  (`SemanticKernelAdapter`, Semantic Kernel for Java 1.x), `fin`
  (`FinAdapter`) and `otel` (`AgentMemoryInstrumentor`, one span per HTTP
  request). `java/parity.json` has no pending entries; each adapter module
  checks its own package against the Python surface.

### Added — LlamaIndex adapter
- **`LlamaIndexAdapter`** (Python, `agentic_context_llamaindex`,
  `llama-index-core` >= 0.14): `run(agent, user_msg, session_id=, auth=,
  memory=)` runs one turn of a `FunctionAgent`, `ReActAgent`
  or a multi-agent `AgentWorkflow`. For that run it wraps the agent's memory so
  every model call gets the context and context-pack catalog as a system
  message (nothing extra is stored in your memory), and `default_tools()`
  gives `recall_customer_context` and `get_context_pack` as `FunctionTool`s
  that read the conversation and user from the run's `Context`, so one set
  serves every user. The turn posts from LlamaIndex's `AgentOutput`: your
  message, each tool call and result (handoffs included), and the final
  answer. `on_event=` receives streamed workflow events.

### Added — CrewAI adapter
- **`CrewAIAdapter`** (Python, `agentic_context_crewai`, `crewai` >= 1.15.25):
  `kickoff(agent_or_crew, ..., session_id=, auth=)` runs one turn with the
  conversation and user bound for that run (a context variable, so
  concurrent kickoffs never mix). `default_tools()` gives
  `recall_customer_context` and `get_context_pack` once, at agent build;
  every agent's model calls get the context and context-pack catalog as a
  system message through execution-scoped CrewAI hooks; the turn posts as
  your message, tool calls and results, and the final answer. Its tests run in
  their own `crewai` dependency group (CrewAI pins `openai<3`).

### Added — Strands Agents (Python) and Mastra (TypeScript) adapters
- **`StrandsAdapter`** (Python, `agentic_context_strands`, `strands-agents`
  >= 1.60): `plugin(session_id, auth=...)` is a Strands plugin that adds
  `recall_customer_context` and `get_context_pack`, adds the context and the
  context-pack catalog to the system prompt for each invocation (and puts the
  caller's prompt back), and posts each invocation's messages. The Python
  reference for the existing TypeScript `StrandsAdapter`, which gains
  `push()` and `PLUGIN_NAME`; its tool-result ids are now `{toolUseId}-out`,
  as in Python.
- **`MastraAdapter`** (TypeScript, `@anushdsouza/agent-memory-sdk/mastra`,
  `@mastra/core` >= 1.50): `processor()` is one input and output processor
  for every user. A request bound with `requestContext(sessionId, { auth })`
  gets the memory tools on each step, the context and catalog as a system
  message, and one ingest of its input and response; an unbound request
  passes through. The auth is kept out of a serialized request context.

### Added — OpenTelemetry spans for Agent Memory calls
- **`agentic_context_otel.AgentMemoryInstrumentor`** (Python) and
  **`AgentMemoryInstrumentor` / `instrumentAgentMemory`** (TypeScript,
  `@anushdsouza/agent-memory-sdk/otel`): one span per Agent Memory call in the
  OpenTelemetry GenAI memory conventions (`search_memory`, `create_memory`,
  `update_memory`, `delete_memory`, `upsert_memory` for ingestion, `retrieval`
  for context packs), exported by your own OTLP exporter to any backend.
  Content capture is opt-in (`capture_content` or
  `OTEL_INSTRUMENTATION_GENAI_CAPTURE_CONTENT`). Backend setup for Datadog,
  Langfuse, LangSmith, Arize, Honeycomb, Grafana Cloud, New Relic, Google Cloud
  and AWS is in `docs/adapters/opentelemetry.md`.

### Added — Semantic Kernel, Pydantic AI and Bedrock Agents adapters
- **`SemanticKernelAdapter`** (Microsoft Semantic Kernel): `run(agent, ...)`
  invokes a copy of any SK agent with the `agent_context` plugin
  (`recall_customer_context`) and seeded instructions, and posts the turn with
  its function calls and results. Kernel-only apps use `plugin()` and
  `push_chat_history()`.
- **`PydanticAIAdapter`**: `capability(session_id, auth=...)` is a Pydantic AI
  capability that adds the recall tool and context and posts each run's new
  messages (thinking, tool calls, structured output) when it finishes.
  Python 3.11+.
- **`BedrockAgentsAdapter`** (Amazon Bedrock Agents): `invoke()` wraps
  `InvokeAgent` with traces, answers `recall_customer_context` as a
  `RETURN_CONTROL` action group (`action_group()` gives the setup request),
  passes context as a prompt session attribute, and posts rationale,
  reasoning, action group, knowledge base, code interpreter and collaborator
  traces.
- All three take per-call `auth=` and pass the shared adapter contract. They
  share the OpenAI adapter's Beacon path through
  `agentic_context_openai.items_adapter.ItemsAdapterBase`, and label the
  agent participant `SemanticKernel` / `PydanticAI` / `BedrockAgents`.

### Added — Agentforce, Heroku and Fin adapters
- **`AgentforceAdapter`**: `send()` runs a turn through the Agentforce Agent
  API, opening the session with the conversation's context in the agent's
  `customer_context` variable, and posts the user's message and the agent's
  replies. `end()` closes the Agent API session. Agent API tokens are per call.
- **`HerokuAdapter`** (Heroku Managed Inference and Agents): `run()` streams
  `/v1/agents/heroku` (Heroku-run `heroku_tool` and `mcp` tools) with context
  in the system message; `chat()` runs `/v1/chat/completions` with a local
  tool loop that answers `recall_customer_context` and your tool handlers.
  Each turn is posted with its tool calls and results.
- **`FinAdapter`** (Intercom Fin): `context()` answers Fin's data connector
  (memory, or a named context pack); `verify_signature()`,
  `fetch_conversation()` and `push_conversation()` handle Intercom's webhook,
  posting each customer and Fin message once and never internal notes.
  "Once" holds within one process: workers sharing a store can post a
  message twice, and a crash mid-webhook can post it twice or, once the
  webhook was answered, not at all (`typescript/formal/fin_store_model.py`).
  Each `context()` lookup is also posted as Fin's `fin_data_connector` tool
  call with its result (`record_lookups=False` turns that off).
- `ItemsAdapterBase.get_context_pack()` reads a named pack with the owner
  bound from `auth`.

### Added — TypeScript SDK (community package, `agent-context-sdk` on npm)
- **`typescript/`**: the core (`ContextAuth`, `UserContextAuth`, `ApiKeyAuth`,
  the Context Service client, `SessionManager`, `AgentContextClient`) and the
  LangGraph, OpenAI, Claude and Google ADK adapters, with the same per-call
  `auth` model and Python names in camelCase. Foundry is Python-only.
- **Kept in step with Python by three checks**: the transport is generated
  from `typescript/spec/openapi.yaml` (Cloudflare Forge); `npm run parity`
  fails unless every public Python name is ported or marked not applicable in
  `typescript/parity.json`; and `typescript/scripts/build_fixtures.py` runs the
  Python SDK to write the fixtures the TypeScript tests must match byte for
  byte.
- **TypeScript-only adapters**: Vercel AI SDK (`./vercel-ai`), eve memory
  provider (`./eve`), any LLM API's chat messages (`./messages`),
  OpenTelemetry GenAI spans (`./otel`), Strands, Bedrock Agents, Azure AI
  Foundry Agent Service, Claude Managed Agents, Codex, Agentforce and
  ElevenLabs. All use per-call `auth`; the frameworks are optional peer
  dependencies.
- **Fin (`./fin`)** is a port of the Python `FinAdapter`: `context()` for the
  data connector (saved as Fin's `fin_data_connector` tool call),
  `pushConversation()` / `handleWebhook()` for Intercom's webhook, and the same
  records as Python. Pass `store` (a `SavedParts`) so a restart does not post
  the conversation again.
- **More checks against Python**: a differential test runs generated inputs
  through both SDKs (every numeric character reference exhaustively), plus
  property, model-based and OpenAPI contract tests, a model check of the Fin
  posting protocol (`typescript/formal/`), and `npm run mutation` (Stryker).
  They found and fixed these TypeScript differences: Fin message text now
  decodes entities exactly as `html.unescape` does (legacy names without `;`,
  invalid references) and strips the same whitespace; `X-Hub-Signature` must
  be exactly `sha1=<lowercase hex>`; JSON floats below 1e-4 are written as
  Python writes them (`1.3e-05`); and the context-pack prompt text matches
  upstream 0.11.0.

## [0.11.0] - 2026-12-14

### Fixed — every request retries the same transient failures
- Beacon reads (`get_context`, `get_context_pack_list`, `get_conversation`,
  `list_conversations`, `list_memory`, `delete_memory`, `get_context_pack`)
  now retry a request that timed out or whose connection was refused or
  dropped. They used to retry only 408/429/5xx responses, so a read that hung
  failed after one attempt. A context-pack read still doesn't retry a read
  timeout: each of its attempts can take 60 seconds, including a timeout
  while reading the response body.
- A connection the server dropped (a stale kept-alive connection) is retried
  on every request, ingestion and token exchange included.
- `SessionManager` retries creating the conversation, session and
  participants, as `AsyncSessionManager` does. A transient failure there used
  to fail the batch at once.
- Ingestion and token-exchange retries wait for a response's `Retry-After`,
  as Beacon reads already did. `IngestionError` has a new `retry_after`
  attribute (seconds, or `None`).
- When `SessionManager.ingest` splits a large batch across requests and one
  fails, the error it raises has a new `records_sent` attribute: how many of
  the records, from the start, Beacon already accepted.

### Fixed — Claude adapter catch-up after a failed send
- A Stop that sends a batch too large for one request, where part was
  accepted before a request failed, no longer has the next Stop send that
  part again.
- A failed send is caught up even when another Stop on the same transcript
  ran while it was sending. The next Stop used to skip it, so its entries
  were never sent. Entries the other Stop sent meanwhile may be sent again.
- A tool result whose call was sent before the failed send keeps the tool's
  name when it is caught up. It used to go out with an empty name, so a
  `record_filter` that matches on the name could drop it.
- Checking whether a user message is only slash-command tags no longer slows
  down sharply on text with many tags (a message of about 700 characters
  could block the hook for seconds).

### Fixed — Claude adapter sends each turn exactly once
- The Stop hook no longer sends earlier turns again. It used to keep one read
  position for every conversation, so a turn that followed another
  conversation's turn, or the first turn a new process handled for a resumed
  conversation, re-read the transcript from the start. Re-sent entries were
  written to Beacon again, all grouped under the oldest turn's
  `interaction_id`.
- Stop hooks running at the same time on different threads no longer drop or
  mix entries.
- Each turn is now read from the transcript's own content (the last user
  prompt and everything after it), so the adapter works when one process
  serves many conversations and when consecutive turns run in different
  processes. If a Stop hook returns `"block"` and Stop fires again in the same
  turn, only what came after is sent.
- Text the user didn't type is no longer sent as the user speaking. Text the
  CLI inserts (skill instructions, system reminders, image placeholders) and
  compaction summaries are no longer sent: they aren't conversation, and a
  summary only repeats turns already sent. A subagent's prompts are now
  `agent_reasoning` Traces from the agent, and its replies, which were
  dropped, are kept as `agent_reasoning` Traces too.

### Fixed — Claude adapter review fixes
- Interrupt notices (`[Request interrupted by user]`), slash-command and
  local-command output, and hook feedback are no longer sent as user
  messages or taken as the start of a turn. A notice no longer hides the
  prompt and tool calls before it, and CLI-written entries between queued
  prompts no longer drop the earlier prompt.
- If a turn's send fails, the next Stop in the same process sends it too.
  This doesn't cover a process restart, or a failure during async
  background delivery after `ingest()` has returned.
- Stop hooks for one conversation running at the same time can no longer
  move its progress backwards or send entries twice.
- A reply with the same text as the previous one is sent when the model
  produced it anew (after a blocked Stop).
- A context-pack catalog is attached again when a different catalog has
  replaced it in the conversation since.
- `record_filter` is skipped only for the SDK tools on the server this
  adapter built; a same-named tool on another MCP server is filtered.
- A `record_filter` error raises from `push()` and `ingest()` (nothing is
  sent); hooks still log it and drop the batch.
- `get_context_pack` answers `not_ready` while the catalog hasn't loaded,
  instead of `invalid_pack`.

### Fixed — Claude adapter across processes and slow reads
- A conversation whose turns run in different processes (pods behind a load
  balancer, or a resumed transcript) is no longer treated as new on each
  process. The UserPromptSubmit hook reads the transcript: memory context is
  seeded only on the conversation's real first turn, and the context-pack
  instruction and catalog aren't attached again when the transcript already
  has them.
- An empty catalog placeholder is no longer attached when no catalog fetch has
  succeeded; it told the model there were no packs.
- In async mode, the UserPromptSubmit hook spends at most 5 seconds on Beacon
  reads; a read that doesn't answer in time is skipped for the turn and
  logged. The turn that seeds memory context waits up to 50 seconds, so its
  read gets every retry (four 10-second attempts with backoff). A first-turn
  memory read that times out is tried again on the next turn. After the context-pack instruction read times out, the bundled (or
  already pinned) instruction is used for 10 seconds without asking the
  server again. The hook's Claude Agent SDK timeout is 60 seconds.
- The `get_context_pack` tool loads the catalog itself when no hook has, so
  it works without `hooks()`.
- In async mode, the UserPromptSubmit hook's reads (memory context, pack
  catalog, context-pack instruction) run in parallel, so the wait before the
  first token is the slowest read rather than their sum. Until a catalog has
  loaded, the instruction is fetched alongside it, so an agent with no packs
  makes one extra instruction read per process.
- The context-pack catalog is kept per org. It was one copy for the whole
  adapter, so when one adapter served users from several orgs, a user could
  be shown another org's packs, and `get_context_pack` could answer
  `invalid_pack` for one of their own.

### Fixed — ADK, Foundry, LangGraph and OpenAI keep the pack catalog per org
- Same fix as the Claude adapter: the context-pack catalog and the
  context-pack instruction are kept per org. They were one copy for the whole
  adapter, so when one adapter served users from several orgs, a user could
  be shown another org's packs, and `get_context_pack` could answer
  `invalid_pack` for one of their own.
- The reads before each turn (memory context, pack catalog, context-pack
  instruction) run in parallel, so the wait before the first token is the
  slowest read rather than their sum. Until an org's catalog has loaded, the
  instruction is fetched alongside it, so an agent with no packs makes an
  extra instruction read for each session that opens before the org's
  catalog first loads. A read that fails still fails the turn as before, once
  the other reads finish.
- A pack tool called with no connection for the session answers
  `not_ready` again, instead of `invalid_pack`.
- An org whose catalog hasn't loaded (it failed, or was dropped from the
  cache) fetches it again on a later turn instead of showing no packs.

### Added — Claude adapter `record_filter`
- `ClaudeAdapter(record_filter=...)` is called with every batch of records
  before it is sent (the Stop hook, `push`, `ingest`) and returns the records
  to send, for redaction. If it raises or returns something other than a list
  of `Record`, none of the records it was given are sent.
- Calls to and results from the SDK's own tools (`recall_customer_context`,
  `get_context_pack`) skip the filter and are always sent in their place in the
  turn, so a filter written for the app's tools can't drop them.
- The result of the Claude SDK's internal `ToolSearch` tool is no longer sent.
  Its call was already skipped; the result went out with an empty tool name.
  Both skips are logged at debug level.

### Docs — the Claude adapter's one-owner check is per process
- The README says the session-owner check is kept in memory, so it doesn't
  hold across processes.
- The docs say that multi-process apps should continue each conversation with
  `resume`, that nothing deduplicates entries, and that pods should call
  `close()` on SIGTERM.

### Fixed — Claude adapter memory on long-lived processes
- The record of which sessions have had their first turn keeps the 10,000 most
  recent sessions instead of growing until `end_session`. A session that drops
  out is checked against its transcript, so its memory context isn't seeded
  again.

### Fixed — ADK adapter no longer re-sends an earlier prompt
- A turn whose newest user content is a tool response (for example, resuming
  after a long-running tool) no longer sends the previous turn's prompt again
  as a `user_message`. Only the newest user content is read; if it has no
  text, the turn has no user message.

## [0.10.0] - 2026-12-11

### Docs — check the installed version
- The Quickstart shows how to find the installed version: `pip show
  agent-context-sdk`, or `agentic_context.__version__` from Python. Every
  adapter module reports the same version as the core.

## [0.9.0] - 2026-12-11

### Added — context lineage through AttributeText
- Instrumented hosts can attach a content-free `LineageEvent` to a Trace
  `Record` (new `Record.lineage` field). The SDK writes it under
  `ace.context_lineage` in the entry's `variable.AttributeText`, keeping any
  attributes already there. Only typed metadata and hashes are sent, never
  message content.
- A lineage record is sent with a stable entry id derived from the event id
  and revision, so retrying the same event does not write a new entry. Other
  records are unchanged (their `event_id` is still not sent).
- `AgentContextClient.ingest_lineage(event, interaction_id=..., observed_at=...)`
  records a lineage step in an open conversation. `observe_model_admission`
  and `observe_model_citations` in `agentic_context.lineage` build events from
  the serialized model request and its finalized JSON output.
- See [`docs/ATTRIBUTETEXT_LINEAGE.md`](docs/ATTRIBUTETEXT_LINEAGE.md).

### Changed — AgentContextClient is stable
- `AgentContextClient` is now part of the semver-committed public surface. It
  was preview in 0.7.0. `allocate_session_id` stays preview.

### Changed — context packs are no longer preview
- The context pack tool's `not_ready` message no longer calls retrieval a
  preview capability. It now reads "Context pack retrieval is not available in
  this environment yet. Fall back to the context you already have." The status
  and fields are unchanged.

### Docs — developer guide restructure
- `docs/DEVELOPER_GUIDE.md` is now a short hub: what the SDK does, which auth
  to pick, a framework table linking to each guide, the five-step pattern,
  lifecycle rules, context modes, context packs, troubleshooting and an adapter
  comparison.
- New per-framework guides in `docs/adapters/` (`claude-agent-sdk.md`,
  `langgraph.md`, `google-adk.md`, `openai-agents.md`, `microsoft-foundry.md`):
  steps 1–5, a complete example, options, variations, gotchas and a go-live
  checklist each.
- New `docs/AUTH.md` covering `ContextAuth` and `UserContextAuth` end to end:
  Connected App / ECA setup, local and backend-hosted login, token stores,
  `ReauthRequired`, and lifecycle.
- Removed `docs/LANGGRAPH_LLD.md`, an internal low-level design that was
  superseded by the shipped code; `docs/DESIGN.md` is the current reference.
- Removed `docs/ADVANCED.md`, an older copy of what is now
  `docs/API_REFERENCE.md`. Auth content lives in `docs/AUTH.md`.
- Removed `docs/Lifecycle-Design.md`, `docs/Resilient-Delivery-Plan.md` and
  `docs/Retrieval-Design.md`, internal design notes for features that have
  shipped. Their key decisions are summarized in `docs/DESIGN.md`.
- Folded `docs/API_LIMITS.md` into `docs/API_REFERENCE.md` §2.8 (Limits and
  delivery) and fixed its `IngestionCallbacks` example, which can't be
  constructed with keyword arguments.
- `docs/API_REFERENCE.md` is now a pure reference: each adapter has the same
  sections (constructor, methods, tools, adapter features, gotchas), shared
  auth, lifecycle and context-pack rules are stated once, and troubleshooting
  is keyed by error-message text. Walkthroughs and examples moved to the
  per-framework guides.
- Renamed `docs/Design.md` to `docs/DESIGN.md` to match the other doc names.
- The guides and reference say "context" where they meant the customer's
  context ("Memory modes" is now "Context modes", after `context_mode`). The
  PyPI description no longer uses the internal service name.
- `README.md` rewritten: a supported-frameworks table, a complete quick-start
  script, "context" rather than "memory" wording, and relative links.
- `docs/QUICKSTART.md` examples are self-contained: a shared `my_auth.py`
  (with `ContextAuth` or `UserContextAuth`), a complete script per framework,
  and a complete `AgentContextClient` example for other runtimes.

### Added — opt-in mid-session refresh of the context-pack catalog
- Every adapter (LangGraph, Claude, Google ADK, OpenAI, Foundry) fetches
  `GET /api/v1/agentic/runtime-context-packs` at a session's first turn.
  Pass `context_pack_catalog_ttl_s=<seconds>` to also refetch it on any turn
  once the cached copy is that old, so packs added, removed, or republished
  during a long session reach the model. `AgentContextClient` accepts the
  same argument and refreshes its per-conversation catalog the same way,
  checked on each `get_context_pack` call.
- The default is `None`: no mid-session refresh, the catalog is fetched only
  when a session opens (unchanged behaviour). `0` refetches every turn. A
  negative or non-numeric value raises `ValueError`. A failed refetch keeps
  the cached catalog and waits a full interval before trying again.
- The version a refresh reports now updates pack calls: when the model omits
  `context_pack_version` or echoes one older than the cached catalog's, the
  adapter sends the catalog's version (before, only an omitted version was
  filled in).
- New tool status `pack_removed`: returned for a pack that an earlier catalog
  listed but a refresh no longer does, or that Beacon answers with 404/410.
  The pack is dropped from the cached catalog and allowlist, and
  `CONTEXT_PACK_INSTRUCTION` tells the model to stop calling it and not to
  answer from its earlier results. A pack that reappears in a later catalog
  is callable again.
- The model now re-fetches a republished pack instead of answering from the
  old result in its history. An `ok` pack result carries the
  `context_pack_version` it was read at; a refresh that sees a pack's version
  go up adds a `notice` to that catalog entry (until the next refresh); and
  `CONTEXT_PACK_INSTRUCTION` / `CONTEXT_PACK_VERSION_GUIDANCE` say to call a
  pack again when the catalog lists a higher `version` than the earlier
  result's. Otherwise FETCH ONCE, THEN REUSE is unchanged.

## [0.8.0] - 2026-12-09

### Changed — one version for every package
- Each release's version comes from the repository's `vX.Y.Z` tags and is
  stamped into the build. The adapter packages now re-export the core
  `__version__`, so `agentic_context_langgraph.__version__` (and the other
  adapters') always equals `agentic_context.__version__`.

## [0.7.0] - 2026-12-09

### Changed — one adapter, per-call auth for every user (breaking)
- **No credentials on any adapter constructor.** Claude, OpenAI, LangGraph,
  Foundry and Google ADK are built from agent settings only, e.g.
  `ClaudeAdapter(agent_id="my-agent")`. Building an adapter opens no
  connection.
- **Every Beacon call takes a per-call `auth=`**: a `UserContextAuth`, a
  `ContextAuth` or an `ApiKeyAuth`. A call without one raises `ValueError`
  ("auth= is required"); a wrong type raises too. The one exception is
  `get_context_pack_instruction()`, which falls back to the bundled
  instruction text.
- **`ContextAuth(..., aid=, xid=)`** and **`ApiKeyAuth(api_key, aid=, xid=)`**
  now represent one end user: `aid` and `xid` are required, and the owner is
  the `xid` (an `owner_id=` passed too is ignored). The SDK does not compare
  `aid` with the adapter's `agent_id`; Beacon does.
- **`UserContextAuth` requires `aid=`.** The owner is `auth.user_id`; an
  `owner_id=` passed too must match it exactly or the call raises.
- **Shared login:** `ContextAuth`s with the same service-account credentials
  share the JWT → core-token login and its refresh; the per-user exchange
  (with `aid`/`xid`) stays per auth. A cached login rejected by the per-user
  exchange (400/401/403) is retried with a fresh login at most once per
  credential set every 30 s, so one misconfigured user can't exhaust the
  login rate limit. `ApiKeyAuth`s with the same key share one secret-server
  fetch.
- **Google ADK and Foundry** bind a user to a session with
  `await adapter.bind_auth(session_id, auth)`, because framework callbacks
  only see the session id. Foundry's `run` / `stream(auth=)` bind for you.
- **One session, one owner.** A session belongs to the owner of its first
  call; another owner on it raises `ValueError` before anything is sent. The
  same owner with a new auth (re-sign-in) keeps the session.
  `end_session(session_id)` frees the id.
- **The app owns the lifecycle.** `release(auth)` closes that user's
  connection and is final: the auth, and hooks or tools built with it, raise
  `RuntimeError` afterwards. `end_session` is local cleanup and never closes
  an auth. `close()` at shutdown. The SDK does no eviction.
- **Session fallback:** a call with `session_id=None` (Claude, OpenAI, ADK)
  uses the calling owner's own last-*written* session, never another owner's.
  A write with no session and no earlier write raises `ValueError`.
- **User records** carry `participantId` = the owner, so Beacon marks them
  `role="owner"`. LangGraph `snapshot()` leaves the participant empty and
  `ingest(records, auth=)` fills in that auth's owner.
- The context-pack catalog is per agent: one adapter-wide catalog shared by
  every user.
- All users of an adapter send through one shared cookie-free HTTP client;
  the token and owner are set per request. `http_observer` events (ADK,
  Claude) carry an `ownerId` field.
- Released auths are refused when building hooks, tools or instructions
  providers; anything already built stops quietly (tools return
  `not_ready`).
- `release(auth)` during a turn: LangGraph, OpenAI and ADK post what the turn
  captured so far; Foundry delivers the whole turn; Claude reads the
  transcript at `Stop`, so a turn released before `Stop` is not sent.
- Foundry: `snapshot(session_id, auth=)` requires `auth=` and refuses another
  owner's session; a second concurrent turn on one session raises.
- LangGraph: `_SHARED_POLICY_STATE` is keyed by tenant as well as owner,
  agent and session. The recall and pack tools only work inside `stream()`.
- `close_sync()` on an async adapter raises `RuntimeError` (it used to leak
  the clients).
- `AgentContextClient.authenticate` takes the owner from `xid`,
  then `user_id` (an `owner_id=` must match), then `owner_id`.
- LangGraph: `release(auth)` keeps its sessions' owners (only `end_session`
  frees a session id for another owner), as in the other adapters.
- LangGraph and Foundry interaction ids are `turn-<session_id>-<uuid>`, unique
  per turn (was a per-session counter that restarted at `-0` after
  `end_session`/`release`, grouping a resumed session's turns with earlier ones).
- ADK: the first `bind_auth` drops records buffered while the session had no
  auth, instead of posting them under the auth being bound.

### Removed
- Adapter constructor credentials and owners: `owner_id=`, `auth=`,
  `api_key=`, `base_url=`, the inline credentials (`private_key=`,
  `consumer_key=`, `subject=`, `login_url=`), `secrets_api_key=` /
  `secrets_url=` / `agent_api_key=` / `secret_server_url=`, and the default
  connection. Passing any of them raises `TypeError`.
- LangGraph: `user_participant_id=`, the `CDP_TOKEN` / `CDP_BASE_URL`
  environment fallbacks (`CDP_DATASPACE` stays), and the deferred
  `ApiKeyAuth` agent-id path (`agent_id` is always required).
- Google ADK: `set_owner()`, `make_start_session_tool()`, `apply(owner_id=)`
  and the sync model callbacks.
- Claude, OpenAI: the `adapter.session_id` property (it wasn't scoped to an
  owner).
- LangGraph: the `session_manager=` and `retrieval_client=` constructor
  kwargs, and the option to load a saved checkpoint file (its path and
  allow-flag kwargs). The `mode` and `is_self_driving` properties are gone
  too: there is only one way to build the adapter. For an end-of-session
  snapshot, call
  `records = adapter.snapshot(sid)` and then
  `await adapter.ingest(records, auth=...)`.
- Google ADK: the `session_manager=` and `retrieval_client=` constructor
  kwargs, together with the `agent_participant_variable` +
  `session_manager` conflict check.

### Changed — packaging
- The distribution is now `agent-context-sdk` (`pip install agent-context-sdk`).
  Import names are unchanged (`agentic_context`, `agentic_context_langgraph`, …).
- Released under the Salesforce Public Code License (`LICENSE.txt`), replacing
  the Apache-2.0 metadata. `LICENSE.txt` now ships in the sdist.

### Fixed — adapters label their agent type in Beacon
- The LangGraph, Claude, Google ADK and Foundry adapters now send their
  framework as Beacon's `AiAgentType` (`"LangGraph"`, `"ClaudeAgentSDK"`,
  `"GoogleADK"`, `"MicrosoftAgentFramework"`) instead of the SDK default
  `"Custom"`, so Beacon analytics can tell the frameworks apart. This
  matches what the OpenAI adapter already did.
- Each of the four constructors takes a new `agent_participant_variable=`
  kwarg, a full override of the `AiAgentParticipant` block (same semantics
  as `OpenAIAdapter`). LangGraph and ADK raise `ValueError` if it is
  combined with an injected `session_manager=`; set it on that manager
  instead.

### Fixed — LangGraph: a cancelled tool is not a tool error
- With newer `langchain-core`, which reports `CancelledError` to
  `on_tool_error`, a tool cancelled mid-turn was recorded as
  `"Tool raised CancelledError"` and fired `on_error(phase="tool")`. It now
  gets the documented `"Tool did not finish before the turn ended"` result
  and no `on_error`, whatever the `langchain-core` version.

### Fixed — a turn's entries share one `interaction_id`
- Claude: every record from one Stop hook now carries the same
  `interaction_id`, `turn-<session_id>-<first transcript uuid>`, so a re-read
  of the same entries gets the same id (a random suffix is used if no entry
  has a `uuid`). Entries written to the transcript after the Stop hook fires
  are grouped with the next turn. Previously `RecordTransformer` set none, so no
  entries were grouped. `RecordTransformer.transform()` takes a new
  `interaction_id=` kwarg.

### Changed — OpenAI `run_hooks`: one turn, one `interaction_id`, one POST
- One `run_hooks(...)` instance is one turn. It mints one `interaction_id`
  (exposed as `hooks.interaction_id`), buffers every record of the run, and
  ingests them in one `/entries` POST from `on_agent_end`. Previously it
  POSTed after every model call and every tool result and minted a new
  `interaction_id` per model call, so a tool turn made 4 POSTs across
  several groups.
- New `user_input=` kwarg records the user message in the same batch and
  group. Pass the user message here instead of a separate `push(...)`.
- New `await hooks.flush()` ingests whatever was captured. Call it in a
  `finally`, because `on_agent_end` does not fire when the run raises
  (including max turns), trips an input guardrail, stops for approval or is
  cancelled mid-stream. It is idempotent. With `Runner.run_streamed`, wrap the
  `stream_events()` loop in the `try`.
- **Migration:** partial runs used to be posted as they happened. Now they are
  held in memory until `flush()`. If you don't call it, `adapter.close()`
  posts them at shutdown, with a warning for each, and they are lost if the
  process crashes first. Existing code that pushes the user message itself
  keeps working, but that message gets its own `interaction_id`, so pass it
  as `user_input=` instead.
- Local fallback `event_id`s (Chat Completions `__fake_id__` items,
  reasoning without an id) stay distinct across a run's model calls.
  `RecordTransformer.transform()` takes a new `fallback_offset=` kwarg.
- Under `context_mode="auto"`, the once-per-session fast-context seed now
  runs from `on_agent_start`, since the user message no longer goes through
  `push()`. The first model call of a session's first run waits on it.

### Changed — LangGraph streaming matches the other adapters
- `LangGraphAdapter.stream()` now always captures `tool_call` /
  `tool_result` records. Previously they were captured only when an
  `on_tool_start`, `on_tool_end` or `on_error` hook was passed, so the
  documented basic setup silently dropped them. The tool hooks are now
  observation only.
- `stream()` ingests each turn as one batch — one `/entries` POST per turn,
  in chronological order — instead of one POST per record. Tool records are
  also yielded from `stream()` / returned by `run()` in order. If the graph
  raises, the caller stops iterating early, or `close()` / `end_session()`
  runs while a turn is unfinished, the records captured so far are still
  ingested in that batch. Beacon now receives a turn's records when the
  turn ends rather than as each one is produced, as with the Claude, ADK
  and Foundry adapters. A process crash mid-turn therefore loses the whole
  turn, including the user message, which used to be posted before the
  graph ran.
- Yielded / returned records now include tool records, which have
  `content=None`, and a turn can end on one. Code that reads
  `records[-1].content` or treats every non-user record as agent text
  should filter on `event_type`.
- A tool that raises now gets a `tool_result` record
  (`OutputValueText="Tool raised <ExceptionType>"`, `metadata["error"]=True`).
  Only the exception type is written to Beacon — messages can carry URLs,
  tokens or DSNs; the full exception still goes to `on_error`. A tool still
  running when the turn ends (for example, cancelled) gets a
  `"Tool did not finish before the turn ended"` error result. A tool that
  calls `interrupt()` is not treated as an error: its `tool_call` stays
  open, and on resume the tool runs again with a new call/result pair.
- `tool_result.OutputValueText` is now the tool's content rather than a
  repr — a `ToolMessage`'s content, a `Command`'s `ToolMessage` content,
  dicts and lists as JSON — capped at 2000 characters as in the ADK adapter
  (in both streaming and snapshot mode; snapshot list content was
  previously `str(list)`). This includes the SDK's own recall and
  context-pack tools, whose output is now always written to Beacon as
  traces.
- `close()`, `end_session()` and `__aexit__` now ingest any unfinished
  `stream()` turn before closing its manager. If another task is still
  driving that turn, it is cut off there: later records are not ingested.
- `ErrorEvent.phase` gains `"ingest"` (typing-visible: exhaustive `match` /
  `assert_never` over `phase` needs a new arm). It reports a failed ingest
  of a turn cut short by an error or early exit (logged, not raised, so it
  can't mask the original error), and records produced after
  `close()` / `end_session()` already sent the turn.
- The tool-capture handler ignores LangChain's chain, LLM, chat-model,
  retriever, retry and custom events, so always registering it adds no
  per-event overhead outside tool calls.

### Fixed
- A 2xx response with a non-JSON body from an ingestion POST is now treated as
  success (logged as a warning). Previously the sync client raised
  `requests.JSONDecodeError` (an `OSError`), so the retry layer re-sent the
  batch and wrote duplicate entries; the async client reported the delivered
  batch to `on_error`. A JSON body that isn't an object (`null`, a string, a
  list) is also returned as `{}`. The warning includes the content type and
  the first 200 bytes of the body.
- `RetrievalClient` / `AsyncRetrievalClient` now raise `IngestionError` (with
  the 2xx status, content type and a body snippet) on a 2xx non-JSON body,
  such as an HTML page from a proxy or a wrong `base_url`, instead of a raw
  `JSONDecodeError`. It is not retried. JSON objects and lists pass through;
  other JSON values (`null`, a string, a number) are returned as `{}`.

### Removed (breaking)
- The deprecated `BeaconAuth` / `UserBeaconAuth` aliases (from 0.6.0) are
  removed from `agentic_context` and `agentic_context.auth`. This is earlier
  than the 1.0 removal announced in 0.6.0. Import `ContextAuth` / `UserContextAuth` instead.

### Added — AgentContextClient (preview)
- `AgentContextClient`: an adapter-free client for custom agent loops. The
  host opens the conversation (`start_conversation`) and ingests each message
  (`ingest_customer_message` / `ingest_agent_message`); the model gets two
  mid-turn tools, `ace_get_context` and `ace_get_context_pack`, via
  `tool_specs()` / `call_tool()`. Preview: exported, not yet
  semver-committed.
- `start_conversation` raises `ValueError` unless a later `auth` is provably
  the bound identity without a token fetch: same auth class, agent id, login
  host, consumer key, `subject` / `xid`, and for `UserContextAuth` a resolved
  `user_id` equal to the bound one. Pass the bound auth object or omit `auth`.
- Guide: `docs/AGENT_CONTEXT_CLIENT.md`.

### Deprecated
- `AceSdkClient`, the pre-release name of `AgentContextClient`, still imports
  from `agentic_context` and `agentic_context.ace_sdk_client` but emits a
  `DeprecationWarning`. It is not in `__all__`, so `from agentic_context import *`
  does not bind it. Code that used it must also follow the stricter
  `start_conversation` auth check above: before, a later `auth` was ignored;
  now a fresh `UserContextAuth` (no token fetched yet) raises.

### Added — server-side system prompts
- `RetrievalClient.get_system_prompt` / `AsyncRetrievalClient.get_system_prompt`
  call `GET /api/v1/agentic/prompts/system/{type}`. They return the
  `text/plain` prompt body as-is, or `None` on 404/410.
- `SYSTEM_PROMPT_TYPE_CONTEXT_PACK` is public.
- Every adapter now injects the context-pack instruction automatically on each
  turn, in front of the `[Available context packs]` catalog and after the
  customer's own prompt, whenever the session's catalog lists at least one pack.
  No customer code is needed. The first turn of a session
  fetches the server-published instruction and pins it for the rest of that
  session. A 404/410 or a fetch error pins the bundled
  `CONTEXT_PACK_INSTRUCTION` for that session instead. After a fetch error, new
  sessions skip the fetch and use the bundled text for 10 s, so a Beacon outage
  doesn't stall every new session's first turn. If the customer's prompt already
  contains the instruction (server or bundled text), ADK, OpenAI, Foundry and
  Claude don't add it again. LangGraph can't see the prompt inside the graph, so
  it doesn't check (see the QUICKSTART note). Pinned instructions are capped per
  adapter (least recently used session dropped first) and cleared on `close()`.
- `get_context_pack_instruction(session_id)` on every adapter returns the pinned
  instruction. It is an escape hatch for customers who opt out of injection and
  build their own prompt. LangGraph gains `retrieval_client=` (manager-injection
  mode) for the prompt fetch.

### Changed — retrieval client and Claude `apply_to`
- All retrieval endpoints honour `Retry-After` on retryable responses (408/429/5xx),
  capped at 30 s, instead of always using jittered backoff.
- A 401 refresh only re-fetches the token if no concurrent caller has already
  rotated it.
- `get_context_pack_list` treats a page missing `contextPacks` / `hasMore` as
  empty / last instead of raising `KeyError`.
- Claude `apply_to` no longer edits `system_prompt`. The context-pack
  instruction now rides in the `UserPromptSubmit` hook's `additionalContext`,
  ahead of the catalog. `add_system_prompt_guidance=False` turns that off. The
  hook skips the instruction when `system_prompt` already contains it (server or
  bundled text, in a `str`, a preset's `append`, or a custom `prompt`). For
  manual wiring, the new `hooks(..., inject_context_pack_instruction=False)`
  kwarg turns it off, and `hooks(..., system_prompt=...)` enables the
  already-present check.
- Claude attaches the instruction and the `[Available context packs]` catalog
  once per Claude conversation instead of on every turn. `additionalContext`
  stays in Claude's history, so repeating it only cost tokens. The hook attaches
  them again for a new Claude conversation id, after a compaction (new
  `PreCompact` hook), and when the catalog text changes (a `version_expired`
  patch). They count as delivered only once that turn's `Stop` hook fires, so a
  turn that fails first gets them again on the next turn. If the hook input has
  no conversation id, it still attaches every turn.

### Fixed
- ADK: a prompt that already contained the context-pack instruction never got
  the `[Available context packs]` catalog, because the duplicate guard matched
  the instruction's quoted mention of the marker. The guard now matches only the
  catalog block header.
- Claude: calling `apply_to` (or `hooks(existing_hooks=...)`) twice on the same
  options registered the adapter's hooks twice, so every turn was ingested
  twice. The adapter now replaces its own earlier matchers and keeps yours.

### Changed — `get_context` is now a POST
- `RetrievalClient.get_context` and `AsyncRetrievalClient.get_context` send
  `POST /api/v1/agentic/context` with a JSON body (`conversation_id`,
  `owner_id`, `agent_id`, `owner_type`) instead of a GET with query string.
  Matches the merged `GetContextRequest` schema in
  the server API spec, which is `additionalProperties: false`
  and defines only those four identifier fields today.

### Removed — deep-mode kwargs and helpers
- `RetrievalClient.get_context` / `AsyncRetrievalClient.get_context` no longer
  accept `mode`, `query`, `latency_sensitivity`, or `token_budget`. The merged
  `GetContextRequest` schema (the server API spec) is
  `additionalProperties: false` so the kwargs could never reach the wire;
  retiring them matches the server contract. SessionManager delegates lose
  the same kwargs.
- LangGraph adapter: dropped `deep_context_latency_sensitivity`,
  `deep_context_token_budget` constructor kwargs; removed `get_deep_context`,
  `make_deep_context_node`, and the deep plumbing in the recall tool.
  `context_mode="per-turn"` now seeds fast context every turn without a
  parallel deep instruction.
- Claude and ADK adapters: dropped the equivalent `get_deep_context` methods,
  deep ctor kwargs, and the `[Context guidance]` sufficiency instruction
  injected under `context_mode="auto"`. ADK's `_resolve_context_mode` collapses
  to a single `inject_at_open` bool; the recall tool signature narrows to one
  optional `topic` hint.
- OpenAI adapter: dropped `deep_context_latency_sensitivity`,
  `deep_context_token_budget` constructor kwargs and `get_deep_context`; the
  `recall_customer_context` function tool now takes a single optional `topic`
  hint and always does the fast profile read (parity with the other adapters).

### Changed — participant ids on the wire
- Owner and agent participant ids are now sent to Beacon as the plain owner id /
  agent id, without the `-participant` suffix (previously `{owner_id}-participant`
  and `{agent_id}-participant`). Affects `create_session` participants in the
  sync and async clients, the session managers, and the ADK and LangGraph
  adapters' `participant_id` on emitted `Record`s. The adapter docs
  (`docs/DEVELOPER_GUIDE.md`) now describe the
  new convention.
- **Data compatibility:** anything keyed on the old `...-participant` ids
  (analytics, queries, governance scoping) will see old and new values side by
  side for sessions written before and after this change. There is no backfill.

### Added — consumer-key-only user login
- **`UserContextAuth.login(consumer_key=..., login_url=..., aid=...)`** signs the
  user in through their browser (OAuth web-server flow + PKCE) using only the ECA
  consumer key — no private key, no consumer secret. It is for local tools (CLI,
  notebook, desktop) with no web server of their own: the SDK runs a short-lived
  loopback listener for the one OAuth redirect, hence the `port` argument. A
  backend that serves users hosts its own callback instead (see "backend-hosted
  user login" below). The returned auth acts as that user. Requires the loopback callback
  `http://localhost:<port>/callback` registered on the ECA and every requested
  `scope` (default `api refresh_token cdp_ingest_api`) granted to it.
  The default port is `53682` (rarely occupied, unlike `8080`); pass `port=` to
  change it. If the port is busy, `login()` raises an `OSError` naming the port
  rather than trying another one, since only a registered callback URL works.
- `UserContextAuth(consumer_secret=...)` is now optional (public client).
- `on_refresh_token` callback on `UserContextAuth` / `login()` reports a rotated
  refresh token so callers can persist it; the instance also uses the new value
  for its next refresh.

### Added — backend-hosted user login
- **`UserContextAuth.authorization_request(consumer_key=..., login_url=..., redirect_uri=...)`**
  returns an `AuthorizationRequest` (authorize `url`, `state`, PKCE
  `code_verifier`) for a backend `/login` route. `redirect_uri` must be
  `https://` (`http://` only on loopback) and registered on the ECA.
- **`UserContextAuth.redeem_code(...)` / `aredeem_code(...)`** finish the flow in
  the backend `/callback`: they check `state` in constant time, send
  `client_secret` (confidential client) together with the PKCE verifier, and
  return a `UserLogin` (`refresh_token`, `user_id`, `org_id`, `instance_url`).
  Secrets are left out of `repr`.
- **`ReauthRequired`** is raised when Salesforce rejects the refresh token or
  code (`invalid_grant`, or a bare 401), and when no refresh token is stored.
  It is never retried. Previously this surfaced as a raw `httpx.HTTPStatusError`.
  `invalid_client` and other errors are unchanged.
- **Pluggable storage** (`agentic_context.stores`): `LoginStateStore`
  (`save` / one-time `consume` of state + PKCE verifier + redirect URI) and
  `RefreshTokenStore` (`load` / `save` / `delete` by `(org_id, user_id)`), each
  with in-memory and file implementations. The file stores keep plaintext
  secrets (mode 0600) and are for development only.
- **`UserContextAuth.from_store(store, org_id=..., user_id=..., ...)`** wires a
  `RefreshTokenStore` in: it loads before each refresh, saves a rotated token,
  and deletes a dead one before `ReauthRequired` propagates. The delete is a
  compare-and-delete (`delete(..., if_token=<rejected token>)`), so a fresh login
  saved in the meantime is never wiped; custom stores must implement `if_token` atomically.
- **Sign-in audit records**: `login()`, `redeem_code()` and `aredeem_code()` log an
  `audit: user_login` record (INFO on success, WARNING on denial) with method,
  outcome, org/user id, source IP and a failure reason — never codes or tokens.
  `redeem_code`/`aredeem_code` take an optional `client_ip` for the callback's
  source address (logged as `unknown` otherwise).
- `UserContextAuth` never sends an a360 `xid` and takes no `xid` argument: the
  token already belongs to the signed-in employee. `xid` stays on `ContextAuth`
  for the integration-user model.
- **`UserContextAuth(load_refresh_token=...)`** reads the latest stored refresh
  token before each refresh, and once more after an `invalid_grant`, so backend
  replicas that share a user's rotating token don't force a re-login. With a
  loader, `refresh_token=` is optional.

## [0.6.0]

### Added
- `FoundryAdapter` integrates Microsoft Agents (Foundry) with the context service.
    The adapter reads Foundry agent turns and emits them as `Records` for ingestion into 
    the Context Service, and also retrieves context for 
    the agent with `GET /context`.


### Changed — rename (BeaconAuth → ContextAuth)
- Auth class `BeaconAuth` renamed to **`ContextAuth`**. The old name is kept
  as a backwards-compatible alias (`BeaconAuth = ContextAuth`) so existing
  imports (`from agentic_context import BeaconAuth`) keep working — both names
  resolve to the same class object and instances are interchangeable.
- **Deprecation:** the `BeaconAuth` alias will be **removed in 1.0**. Migrate
  imports to `ContextAuth` before then.
- Test files renamed: `tests/test_beacon_auth.py` → `tests/test_context_auth.py`
  and `adapters/langgraph/tests/test_beacon_auth_wiring.py` →
  `adapters/langgraph/tests/test_context_auth_wiring.py`.

## [0.5.0]

The **memory → context** rebrand and single-install packaging release.

### Changed — packaging
- **One install, no extras.** `pip install agentic-context` now ships the core
  SDK plus all three framework adapters (ADK, Claude, LangGraph) in a single
  wheel. The old per-framework extras (`[adk]` / `[claude]` / `[langgraph]` /
  `[all]` / `[auth]`) are **removed** (#39).
- Framework SDKs (`google-adk`, `claude-agent-sdk`, `langgraph` /
  `langchain-core`) are **no longer runtime dependencies** — you already run
  your framework. They live in the `dev` extra for contributors only.
- `cryptography` is now a core dependency (JWT signing for `BeaconAuth`).
- Missing-SDK UX: constructing an adapter without its framework SDK installed
  emits a soft warning; the first method that needs the SDK raises a friendly
  `ImportError` naming the exact `pip install …` fix (original error chained).

### Changed — rename (memory → context)
- Distribution renamed `agentic-memory` → **`agentic-context`**; core package
  `agentic_memory` → **`agentic_context`**; adapters → `agentic_context_adk`,
  `agentic_context_claude`, `agentic_context_langgraph` (#35).
- ADK adapter class → **`GoogleAdkAdapter`** (was `GoogleADKAdapter`). A lazy
  top-level façade means `from agentic_context import GoogleAdkAdapter` works.
- `MemorySource` → **`ContextSource`**.
- **All three adapters** now share one recall surface: constructor kwarg
  `memory_mode` → **`context_mode`** and recall tool `recall_customer_memory` →
  **`recall_customer_context`**. ADK also renamed its system-prompt markers
  `[Memory guidance]` / `[Memory lookup required]` /
  `[Cross-session memory from Data Cloud]` → `[Context guidance]` /
  `[Context lookup required]` / `[Cross-session context from Data Cloud]`.
  Claude, ADK, and LangGraph are now identical on this surface.
- Secret-server env var `AGENTIC_MEMORY_SECRET_SERVER_URL` →
  **`AGENTIC_CONTEXT_SECRET_SERVER_URL`** (clean rename — the SDK is
  pre-release, so no old name to preserve).

### Changed — retrieval
- **Always-deep recall.** The recall tool always calls `get_deep_context(query)`;
  an empty `query` passes through and Beacon falls back to fast profile context
  **server-side**. The audit log line is now `mode=deep has_intent=<bool>`
  (was a `mode=fast|deep` client-side branch). Applied to ADK and LangGraph;
  Claude tracks this in a separate in-flight change.

### Added
- `context_mode="per-turn"` on ADK hard-forces the recall tool call every turn
  via Gemini `FunctionCallingConfigMode.ANY` + a per-session release latch, so
  the lookup is guaranteed to run (the deep-vs-fast choice stays the agent's).
