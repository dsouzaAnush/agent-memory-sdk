# Agent Memory SDK for Java

A Java port of the Agent Memory SDK: the same Context Service client, auth,
session lifecycle and memory tools as the Python reference
([`src/agentic_context/`](../src/agentic_context/)) and the TypeScript port
([`typescript/`](../typescript/)), with adapters for **Spring AI**, **LangChain4j**,
**Google ADK**, **Agentforce**, **Bedrock Agents**, **Semantic Kernel**,
**Intercom Fin** and **OpenTelemetry**. Community edition, not an official Salesforce release.

Not published to Maven Central yet: build it from this repository (below).

| Module | Artifact | What it holds |
|---|---|---|
| `core/` | `io.github.dsouzaanush:agent-memory-sdk` | `ContextClient`, `ContextAuth` / `UserContextAuth` / `ApiKeyAuth`, token stores, `SessionManager`, the tool contract, `ContextRuntime` (the adapter plumbing) and `AgentContextClient` (the single-user tool facade). Depends only on Jackson. |
| `spring-ai/` | `io.github.dsouzaanush:agent-memory-sdk-spring-ai` | `SpringAiAdapter`: a `ChatClient` advisor plus the memory tools (Spring AI 2.x). |
| `langchain4j/` | `io.github.dsouzaanush:agent-memory-sdk-langchain4j` | `LangChain4jAdapter`: system-message transformer, tool provider and listeners for AI Services (LangChain4j 1.x). |
| `adk/` | `io.github.dsouzaanush:agent-memory-sdk-adk` | `GoogleAdkAdapter`: `LlmAgent` callbacks or a Runner plugin, plus the recall and context-pack tools (Google ADK for Java 2.x). |
| `agentforce/` | `io.github.dsouzaanush:agent-memory-sdk-agentforce` | `AgentforceAdapter`: Agent API client that starts sessions with the context in a context variable and records each turn. No framework dependency. |
| `bedrock-agents/` | `io.github.dsouzaanush:agent-memory-sdk-bedrock-agents` | `BedrockAgentsAdapter`: `InvokeAgent` turns with the memory tools as a RETURN_CONTROL action group (AWS SDK for Java 2.x). |
| `semantic-kernel/` | `io.github.dsouzaanush:agent-memory-sdk-semantic-kernel` | `SemanticKernelAdapter`: memory-tool plugin, agent wrapper and chat-history ingestion (Semantic Kernel for Java 1.x). |
| `fin/` | `io.github.dsouzaanush:agent-memory-sdk-fin` | `FinAdapter`: Intercom Fin data connector, webhook signature check, conversation fetch and push. No framework dependency. |
| `otel/` | `io.github.dsouzaanush:agent-memory-sdk-otel` | `AgentMemoryInstrumentor`: OpenTelemetry GenAI memory spans for Agent Memory calls, through a tracing `Transport` (OpenTelemetry API 1.x). |

Java 17 or later. The framework libraries are `provided` dependencies: your app
brings its own version.

## Build and install

```bash
cd java
mvn install        # builds, runs every test, installs 0.11.0-SNAPSHOT to ~/.m2
```

```xml
<dependency>
  <groupId>io.github.dsouzaanush</groupId>
  <artifactId>agent-memory-sdk-spring-ai</artifactId> <!-- or -langchain4j, or agent-memory-sdk alone -->
  <version>0.11.0-SNAPSHOT</version>
</dependency>
```

## Auth

An adapter holds no credentials. Every call passes the end user's auth, and
the owner of what's written and read comes from that auth, never from the
model:

- `ContextAuth`: a backend acting for one end user (JWT bearer flow, Connected
  App certificate). Owner = its `xid`.
- `UserContextAuth`: a signed-in Salesforce user (refresh token from web or
  loopback sign-in, kept in a `RefreshTokenStore`). Owner = `userId()`.
- `ApiKeyAuth`: an API key exchanged at a secret server for a `ContextAuth`.

```java
ContextAuth auth = ContextAuth.builder()
    .privateKey(System.getenv("SF_PRIVATE_KEY"))   // PEM, PKCS#8 or PKCS#1
    .consumerKey(System.getenv("SF_CONSUMER_KEY"))
    .subject("integration@acme.com")
    .loginUrl("login.salesforce.com")
    .aid("support-bot")                             // the registered agent id
    .xid(customerId)                                // the end user
    .build();
```

## Spring AI

```java
SpringAiAdapter memory = new SpringAiAdapter(AdapterOptions.builder("support-bot").build());
ChatClient chat = ChatClient.builder(model)
    .defaultAdvisors(memory)
    .defaultToolCallbacks(memory.toolCallbacks())
    .build();

String reply = chat.prompt(question)
    .advisors(a -> a.param(SpringAiAdapter.SESSION_ID, sessionId).param(SpringAiAdapter.AUTH, auth))
    .toolContext(SpringAiAdapter.toolContext(sessionId, auth))
    .call().content();

memory.release(auth); // when that user is done
memory.close();       // on shutdown
```

The advisor adds the conversation's context (first read cached) and the
context-pack instruction and `[Available context packs]` catalog to the system
message, then ingests the turn: the user message, reasoning and final text,
streamed or not. It runs outside Spring AI's tool-calling loop, so tool calls
inside that loop aren't recorded. `toolCallbacks()` reads the user from the tool
context, so one set serves every user; `toolCallbacks(sessionId, call, packs,
true)` binds them instead.

## LangChain4j

```java
interface Assistant {
  String chat(@MemoryId String sessionId, @UserMessage String message, InvocationParameters params);
}

LangChain4jAdapter memory = new LangChain4jAdapter(AdapterOptions.builder("support-bot").build());
Assistant assistant = memory.configure(AiServices.builder(Assistant.class)
        .chatModel(model)
        .chatMemoryProvider(id -> MessageWindowChatMemory.withMaxMessages(20)))
    .build();

assistant.chat(sessionId, question, LangChain4jAdapter.params(auth));
```

`configure` installs a system-message transformer (context and catalog), a tool
provider (recall and context-pack tools bound to the invocation's user) and
listeners that ingest each completed invocation: the user message, every tool
call and result, and the answer. A failed invocation ingests nothing. If you
already use a transformer or tool provider, wire `systemMessageTransformer()`,
`toolProvider()` and `listeners()` into yours instead.

## Google ADK

```java
GoogleAdkAdapter memory = new GoogleAdkAdapter(AdapterOptions.builder("support-bot").build());
LlmAgent agent = memory.callbacks().applyTo(LlmAgent.builder()
        .name("support").model(model).instruction(prompt).tools(memory.defaultTools()))
    .build();                       // or: new InMemoryRunner(agent, app, List.of(memory.plugin()))
memory.bindAuth(session.id(), auth); // before the session's turns
```

Every model call gets the context-pack instruction and the `[Available context
packs]` catalog. Python finds the session through a per-task variable; Java
methods such as `getContext` and `ownerId` take the `sessionId` instead, since
ADK runs callbacks on RxJava threads.

## Agentforce, Bedrock Agents and Semantic Kernel

```java
AgentforceAdapter agentforce = AgentforceAdapter.builder(opts)
    .agentforceAgentId("0Xx...").instanceUrl("https://acme.my.salesforce.com").build();
AgentforceTurn turn = agentforce.send(question, conversationId, TurnOptions.of(auth, agentApiToken));

BedrockAgentsAdapter bedrock = new BedrockAgentsAdapter(opts, BedrockAgentRuntimeAsyncClient.create(), agentId, aliasId);
BedrockAgentTurn reply = bedrock.invoke(question, sessionId, CallOptions.of(auth)); // agent built with actionGroup()

SemanticKernelAdapter sk = new SemanticKernelAdapter(opts);
var answer = sk.run(chatCompletionAgent, question, sessionId, CallOptions.of(auth), thread);
```

Bedrock's `invoke` uses the async client and blocks until the event stream
ends, answering the memory tools' return-control calls in between. Semantic
Kernel's `wrapAgent` returns a wrapper `Agent` (Java agents can't be copied
with new settings) that passes the plugin, context and catalog on every
invoke; it needs an agent that honours invoke options, as `ChatCompletionAgent`
does.

## Intercom Fin

```java
FinAdapter fin = new FinAdapter(opts);
Map<String, Object> answer = fin.context(conversationId, CallOptions.of(auth), null, null); // data connector
if (FinAdapter.verifySignature(body, signature, secret)) {
  fin.pushConversation(fin.fetchConversation(id, intercomToken), CallOptions.of(auth));
}
```

`SavedParts` delivery is neither exactly-once nor at-least-once; see
[`typescript/formal/fin_store_model.py`](../typescript/formal/fin_store_model.py).

## OpenTelemetry

```java
AdapterOptions opts = AdapterOptions.builder("support-bot")
    .transport(AgentMemoryInstrumentor.transport())  // or ContextClient.builder().transport(...)
    .build();
new AgentMemoryInstrumentor().instrument();          // global provider, or Options.builder().tracerProvider(p)
```

Java can't patch the client the way Python does, so spans come from a tracing
`Transport`: one span per HTTP request, so a retried call or a paged list is
several spans. Content capture is off unless
`OTEL_INSTRUMENTATION_GENAI_CAPTURE_CONTENT` is `SPAN_ONLY` or
`SPAN_AND_EVENT`, or `captureContent(true)` is set.

## Single-user tool facade

```java
AgentContextClient ace = AgentContextClient.builder().build();
var start = ace.startConversation(null, AgentContextClient.AuthOptions.of(auth));
// add start.get("system_prompt_suffix") to the system prompt
ace.ingestCustomerMessage("Where is my order?");
var pack = ace.callTool("ace_get_context_pack", Map.of("context_pack_id", "Orders"));
ace.ingestAgentMessage("It ships tomorrow.");
```

Calls are serialized on the instance; `flush()` and `reset()` drain ingestion.

## Any other framework

`ContextRuntime` is the framework-neutral core both adapters use; a new
adapter extends `RuntimeAdapter`. Its tool bodies (`recall`, `getContextPack`,
`callTool`) never throw: every outcome is a result or a `status`
(`ok`, `not_ready`, `invalid_pack`, `pack_removed`, `invalid_version`,
`version_expired`) the model can read. For direct calls, use `ContextClient`
and `SessionManager`.

## Behavior worth knowing

- **Blocking and thread-safe.** Calls block the calling thread; ingestion is
  queued and delivered in order per conversation on a shared daemon pool.
  `release(auth)` and `close()` drain it. Works on virtual threads.
- **Retries** follow the shared policy (3 retries on 408, 429, 5xx and network
  errors, full-jitter backoff, `Retry-After` honored up to 30 s). Lifecycle
  writes are not retried; ingestion and reads are.
- **One session serves one owner.** Writing another owner's session throws;
  the tools answer `not_ready` instead. `endSession` frees the id.
- **Logging** goes through `System.Logger`, so it lands in whatever backend
  your app routes JDK logging to. Tokens and keys are logged only as a
  fingerprint.
- **Python is the reference.** Where the TypeScript port differs from Python,
  Java follows Python: `getContext` is a POST with a JSON body, `Retry-After`
  is honored, a pack read's timeout isn't retried, and pack params are
  stringified the way Python's `str()` does.

## No code generator, on purpose

The TypeScript low-level client is generated from
[`typescript/spec/openapi.yaml`](../typescript/spec/openapi.yaml) by Forge,
which has no Java target. This client is handwritten, like the Python one:
OpenAPI Generator's Java output would add an HTTP stack and model classes for
19 operations, and the parts that matter (auth exchange, retries, ownership,
pack versioning, session lifecycle) are handwritten in every SDK anyway.
What keeps it honest:

- `SpecConformanceTest` sends every spec operation through `ContextClient` and
  checks method and path, and checks every wire model's fields against its
  schema. An operation the client skips, or a field that drifts, fails the
  build unless it's listed with its reason.
- `SharedFixturesTest` runs the golden fixtures generated from the Python SDK
  (`typescript/test/fixtures/`): record-to-entry mapping, retry policy, tool
  contract, pack versions.
- `ContextPackContractTest` ports the context-pack contract every Python
  adapter passes.
- `ParityTest` checks [`parity.json`](parity.json): every public Python name
  is ported, marked not applicable, or marked pending, with a reason.

Nothing is pending in `parity.json`. Adapter modules check their own package
with `ParityTest.check(...)`. Not ported, with reasons there: the adapters for
Python-only frameworks (CrewAI, Pydantic AI, LangGraph, Strands, OpenAI Agents,
Claude Agent SDK, Microsoft Agent Framework), `AgentContextClient.ingestLineage`
(Java core has no lineage model yet) and `toolSkillDir` (the jar ships no
skills directory).

## Development

```bash
cd java
mvn verify                          # compile with -Werror, enforcer, all tests
mvn test -pl core -Dtest=ParityTest # one test class
```

Tests use an in-memory Context Service (`FakeContextService`, shared with the
adapter modules through the core test jar). Nothing in the default build
reaches the network.
