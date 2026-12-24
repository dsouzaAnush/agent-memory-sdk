# Pydantic AI integration (`PydanticAIAdapter`)

Community adapter: in this repository, not in the upstream
[salesforce-misc/agent-context-sdk](https://github.com/salesforce-misc/agent-context-sdk).

| | |
|---|---|
| Install | `pip install "agent-context-sdk @ git+https://github.com/dsouzaAnush/agent-memory-sdk" pydantic-ai-slim` |
| Import | `from agentic_context import PydanticAIAdapter` |
| You need | A Beacon-registered `agent_id` and a per-user auth ([AUTH.md](../AUTH.md)). Python 3.11+. |

```python
from pydantic_ai import Agent  # your existing Pydantic AI code
from agentic_context import PydanticAIAdapter  # Agentic Context SDK

adapter = PydanticAIAdapter(agent_id=your_agent_id)  # one, shared by every user
agent = Agent("<model>", instructions=MY_PROMPT)

result = await agent.run(
    user_input,
    message_history=history,
    capabilities=[adapter.capability(session_id, auth=user_auth)],
)
```

The capability adds the two tools every adapter offers, `recall_customer_context`
and `get_context_pack`, adds the conversation's FAST context to the instructions
(read once per `session_id`; `context_mode="manual"` turns that off) followed by
the context-pack instruction and `[Available context packs]` catalog, and posts the run's new messages when it finishes: the user
prompt, thinking, tool calls and results, and the answer (a structured output
is the answer). Works with `run`, `run_stream` and `iter`. To post messages
yourself, `await adapter.push(session_id, result.new_messages(), auth=user_auth)`;
stored histories (`ModelMessagesTypeAdapter` JSON) map the same way. Needs
Python 3.11+.

Pass `valid_pack_ids=[...]` to `capability()` to pin the packs this agent
advertises until the server's catalog loads, as with `make_get_context_pack_tool`
on the other adapters. The tools are also available alone, with the same names
as on the official adapters: `default_tools()`, `make_context_retrieval_tool()`
and `make_get_context_pack_tool(valid_pack_ids, ...)`.
