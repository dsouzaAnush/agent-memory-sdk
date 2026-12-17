# Agentforce integration (`AgentforceAdapter`)

Community adapter: in this repository, not in the upstream
[salesforce-misc/agent-context-sdk](https://github.com/salesforce-misc/agent-context-sdk).

| | |
|---|---|
| Install | `pip install "agent-context-sdk @ git+https://github.com/dsouzaAnush/agent-memory-sdk"` |
| Import | `from agentic_context import AgentforceAdapter` |
| You need | A Beacon-registered `agent_id` and a per-user auth ([AUTH.md](../AUTH.md)). An Agent API access token from your own connected app. |

Agentforce runs the agent in Salesforce; the adapter talks to it through the
Agent API. Add a Text context variable named `customer_context` to the agent
and reference it in the agent's instructions. Then send each turn:

```python
from agentic_context import AgentforceAdapter

adapter = AgentforceAdapter(
    your_agent_id,  # one, shared by every user
    agentforce_agent_id=AGENTFORCE_AGENT_ID,          # 0Xx...
    instance_url="https://your-domain.my.salesforce.com",
)
turn = await adapter.send(user_input, session_id=session_id, auth=user_auth,
                          agentforce_token=agent_api_token)
print(turn.text)
...
await adapter.end(session_id, auth=user_auth, agentforce_token=agent_api_token)
```

The first `send()` opens an Agent API session with the conversation's context
in `customer_context`; later turns reuse it. Each turn is posted with the
agent's replies. `agentforce_token` is the Agent API access token from your
own connected app; the adapter stores none. Agentforce runs its actions in
Salesforce, so there is no client-side recall tool.
