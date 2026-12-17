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

The capability adds `recall_customer_context`, adds the conversation's FAST
context to the instructions (read once per `session_id`; `context_mode="manual"`
turns that off), and posts the run's new messages when it finishes: the user
prompt, thinking, tool calls and results, and the answer (a structured output
is the answer). Works with `run`, `run_stream` and `iter`. To post messages
yourself, `await adapter.push(session_id, result.new_messages(), auth=user_auth)`;
stored histories (`ModelMessagesTypeAdapter` JSON) map the same way. Needs
Python 3.11+.
