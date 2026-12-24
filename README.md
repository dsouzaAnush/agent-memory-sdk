# agent-memory-sdk

> **Community edition** of [salesforce-misc/agent-context-sdk](https://github.com/salesforce-misc/agent-context-sdk),
> the Agent Memory SDK. It tracks every upstream release and adds what upstream
> doesn't have yet: **more framework adapters**, a **TypeScript SDK**
> ([`typescript/`](typescript/)) and a **Java SDK** ([`java/`](java/)). Not an official Salesforce release and not
> supported by Salesforce; for the supported SDK, use upstream.

| Added here | |
|---|---|
| Python adapters | Pydantic AI, Semantic Kernel, Bedrock Agents, Agentforce, Heroku, Intercom Fin, Strands Agents, CrewAI, LlamaIndex |
| TypeScript SDK | The same client and auth, with LangGraph, OpenAI, Claude, Google ADK, Vercel AI SDK, Mastra, eve, Strands, Azure, Codex, Bedrock Agents, Agentforce, ElevenLabs, Fin, chat messages and OpenTelemetry adapters |
| Java SDK | The same client and auth, with Spring AI, LangChain4j, Google ADK, Agentforce, Bedrock Agents, Semantic Kernel, Intercom Fin and OpenTelemetry adapters ([java/](java/)) |
| Tests | A smoke tier that drives the adapters with a real model on Heroku Managed Inference |

Give your AI agent the customer's context in every conversation, backed by
Salesforce Data Cloud: facts, preferences, past conversations, memories and
structured data your org publishes.

The SDK connects an agent you already run to Beacon, the Salesforce Data Cloud
service that stores agent conversations and serves customer context. It does
two things:

- **Ingests** every conversation turn into Beacon, in the background, without
  slowing the agent down.
- **Recalls** the customer's context in later turns and conversations. It adds
  the context to the agent's prompt and gives the model tools to fetch more
  (`recall_customer_context`, and context packs for structured data).

## Supported frameworks

All fourteen adapters ship in this one package. The last nine are community adapters, only in this repository.

| Framework | Adapter | Guide |
|---|---|---|
| Claude Agent SDK | `ClaudeAdapter` | [claude-agent-sdk.md](https://github.com/salesforce-misc/agent-context-sdk/blob/main/docs/adapters/claude-agent-sdk.md) |
| LangGraph | `LangGraphAdapter` | [langgraph.md](https://github.com/salesforce-misc/agent-context-sdk/blob/main/docs/adapters/langgraph.md) |
| Google ADK | `GoogleAdkAdapter` | [google-adk.md](https://github.com/salesforce-misc/agent-context-sdk/blob/main/docs/adapters/google-adk.md) |
| OpenAI Agents SDK | `OpenAIAdapter` | [openai-agents.md](https://github.com/salesforce-misc/agent-context-sdk/blob/main/docs/adapters/openai-agents.md) |
| Microsoft Foundry | `FoundryAdapter` | [microsoft-foundry.md](https://github.com/salesforce-misc/agent-context-sdk/blob/main/docs/adapters/microsoft-foundry.md) |
| Pydantic AI | `PydanticAIAdapter` | [pydantic-ai.md](https://github.com/dsouzaAnush/agent-memory-sdk/blob/main/docs/adapters/pydantic-ai.md) |
| Microsoft Semantic Kernel | `SemanticKernelAdapter` | [semantic-kernel.md](https://github.com/dsouzaAnush/agent-memory-sdk/blob/main/docs/adapters/semantic-kernel.md) |
| Amazon Bedrock Agents | `BedrockAgentsAdapter` | [bedrock-agents.md](https://github.com/dsouzaAnush/agent-memory-sdk/blob/main/docs/adapters/bedrock-agents.md) |
| Agentforce | `AgentforceAdapter` | [agentforce.md](https://github.com/dsouzaAnush/agent-memory-sdk/blob/main/docs/adapters/agentforce.md) |
| Heroku Managed Inference and Agents | `HerokuAdapter` | [heroku.md](https://github.com/dsouzaAnush/agent-memory-sdk/blob/main/docs/adapters/heroku.md) |
| Intercom Fin | `FinAdapter` | [intercom-fin.md](https://github.com/dsouzaAnush/agent-memory-sdk/blob/main/docs/adapters/intercom-fin.md) |
| AWS Strands Agents | `StrandsAdapter` | [strands.md](https://github.com/dsouzaAnush/agent-memory-sdk/blob/main/docs/adapters/strands.md) |
| CrewAI | `CrewAIAdapter` | [crewai.md](https://github.com/dsouzaAnush/agent-memory-sdk/blob/main/docs/adapters/crewai.md) |
| LlamaIndex | `LlamaIndexAdapter` | [llamaindex.md](https://github.com/dsouzaAnush/agent-memory-sdk/blob/main/docs/adapters/llamaindex.md) |
| OpenTelemetry (Datadog, Langfuse, LangSmith, Arize, Honeycomb, Grafana, New Relic, ...) | `AgentMemoryInstrumentor` | [opentelemetry.md](https://github.com/dsouzaAnush/agent-memory-sdk/blob/main/docs/adapters/opentelemetry.md) |

Running something else, or can't use SDK? Use [`AgentContextClient`](#any-other-runtime-agentcontextclient).

## Install

```bash
pip install "agent-context-sdk @ git+https://github.com/dsouzaAnush/agent-memory-sdk"
```

That installs this repository, community adapters included. `pip install
agent-context-sdk` installs the upstream release from PyPI, which has only the
first five. TypeScript: see [typescript/](typescript/). Java: see [java/](java/).

Requires Python 3.10+. The agent frameworks themselves are not bundled.
Install the one your agent runs on, for example `pip install claude-agent-sdk`.
If it's missing, the adapter's error names the package to install.

## Quick start

This example uses the Claude Agent SDK and a `ContextAuth`, which lets your
backend act for one of your customers. Set `SF_PRIVATE_KEY_FILE`,
`SF_CONSUMER_KEY`, `SF_INTEGRATION_USER` and `SF_LOGIN_HOST` to your Connected
App's settings first
([setup](https://github.com/salesforce-misc/agent-context-sdk/blob/main/docs/AUTH.md#3-contextauth-connected-app-acting-for-your-customers)).

```python
import asyncio
import os
from pathlib import Path

from claude_agent_sdk import ClaudeAgentOptions, query
from agentic_context import ClaudeAdapter, ContextAuth

AGENT_ID = "support-bot"   # the agent id registered for your org

auth = ContextAuth(
    private_key=Path(os.environ["SF_PRIVATE_KEY_FILE"]).read_text(),
    consumer_key=os.environ["SF_CONSUMER_KEY"],
    subject=os.environ["SF_INTEGRATION_USER"],   # the Connected App's integration user
    login_url=os.environ["SF_LOGIN_HOST"],       # e.g. acme.my.salesforce.com
    aid=AGENT_ID,
    xid="customerId-123",                        # your customerId; owns the context
)
adapter = ClaudeAdapter(agent_id=AGENT_ID)       # one per app, shared by every customer


async def main() -> None:
    options = adapter.apply_to(
        ClaudeAgentOptions(model="claude-sonnet-4-5", system_prompt="You are a helpful support agent."),
        session_id="ses-1",
        auth=auth,
    )
    try:
        async for message in query(prompt="Where is order A-1001?", options=options):
            if getattr(message, "result", None):
                print(message.result)
    finally:
        await adapter.close()   # waits for pending ingests


asyncio.run(main())
```

The turn is ingested, and the next conversation for `customerId-123` starts with
that customer's context, including this conversation. Adapters hold no credentials: you pass the
user's auth on each call, so one adapter serves every customer.

For Salesforce users who sign in to your app, use `UserContextAuth` instead.
The [Quickstart](https://github.com/salesforce-misc/agent-context-sdk/blob/main/docs/QUICKSTART.md)
covers both auth types and has a complete script for each framework.

## Any other runtime: `AgentContextClient`

If your agent doesn't run on one of these frameworks, `AgentContextClient`
gives your own agent loop the same ingest and recall. Your code opens the
conversation and ingests each message, and the model gets two tools
(`ace_get_context`, `ace_get_context_pack`) from `tool_specs()` and
`call_tool()`. See the
[AgentContextClient guide](https://github.com/salesforce-misc/agent-context-sdk/blob/main/docs/AGENT_CONTEXT_CLIENT.md).

## Documentation

| Guide | What's in it |
|---|---|
| [Quickstart](https://github.com/salesforce-misc/agent-context-sdk/blob/main/docs/QUICKSTART.md) | Start here: credentials and a complete script for every framework |
| [Developer guide](https://github.com/salesforce-misc/agent-context-sdk/blob/main/docs/DEVELOPER_GUIDE.md) | How the SDK fits together, lifecycle and context modes, with links to each framework guide |
| [Authentication](https://github.com/salesforce-misc/agent-context-sdk/blob/main/docs/AUTH.md) | `ContextAuth` and `UserContextAuth` setup, web sign-in, token stores |
| [Examples](https://github.com/salesforce-misc/agent-context-sdk/tree/main/examples) | Runnable demos for various use cases |
| [AgentContextClient](https://github.com/salesforce-misc/agent-context-sdk/blob/main/docs/AGENT_CONTEXT_CLIENT.md) | Adapter-free client for custom agent loops |
| [API reference](https://github.com/salesforce-misc/agent-context-sdk/blob/main/docs/API_REFERENCE.md) | Every parameter and method, limits and troubleshooting |
| [Changelog](https://github.com/salesforce-misc/agent-context-sdk/blob/main/CHANGELOG.md) | Release notes |

## How it works

```
            each turn, in the background
Your agent ──► Adapter ─────────────────────────────► Beacon
                  ▲                                     │
                  └─────────────────────────────────────┘
                      customer context, for the prompt
                      and the model's tools
```

1. You pass the customer's auth with each call. It decides whose context is
   read and written.
2. When a conversation opens, the adapter adds the customer's context to the
   prompt and gives the model tools to fetch more.
3. After each turn, the adapter sends the turn to Beacon in the background.
   Failed sends are retried.

Resending a turn writes it again: nothing is deduplicated.

## Development

```bash
pip install -e ".[dev]"     # SDK plus the framework SDKs the adapter tests need
pytest                      # core tests
pytest adapters/<fw>/tests  # one adapter's tests (adk, agentforce, bedrock_agents, claude,
                            #   fin, foundry, heroku, langgraph, openai, otel, pydantic_ai)
# Semantic Kernel conflicts with the dev pins, so its suite has its own env:
UV_PROJECT_ENVIRONMENT=.venv-sk uv sync --group semantic-kernel
cd adapters/semantic_kernel && ../../.venv-sk/bin/python -m pytest tests
ruff check src tests        # lint
mypy src/agentic_context    # type-check
```

The core lives in `src/agentic_context/`. Each adapter lives in
`adapters/<fw>/src/` and is built into the same wheel. Design notes:
[docs/DESIGN.md](https://github.com/salesforce-misc/agent-context-sdk/blob/main/docs/DESIGN.md).

## Support

Issues and pull requests for the community adapters and the TypeScript SDK go
to [this repository](https://github.com/dsouzaAnush/agent-memory-sdk/issues);
see [CONTRIBUTING.md](CONTRIBUTING.md). Bugs in the core SDK that also happen
upstream go to
[salesforce-misc/agent-context-sdk](https://github.com/salesforce-misc/agent-context-sdk/issues).

## Security

Do not report security issues in GitHub Issues. See
[SECURITY.md](https://github.com/salesforce-misc/agent-context-sdk/blob/main/SECURITY.md).

## License

Licensed under the Salesforce Public Code License. See
[LICENSE.txt](https://github.com/salesforce-misc/agent-context-sdk/blob/main/LICENSE.txt).
