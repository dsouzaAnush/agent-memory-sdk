# CrewAI integration (`CrewAIAdapter`)

Community adapter: in this repository, not in the upstream
[salesforce-misc/agent-context-sdk](https://github.com/salesforce-misc/agent-context-sdk).

| | |
|---|---|
| Install | `pip install "agent-context-sdk @ git+https://github.com/dsouzaAnush/agent-memory-sdk" "crewai>=1.15.25"` |
| Import | `from agentic_context import CrewAIAdapter` |
| You need | A Beacon-registered `agent_id` and a per-user auth ([AUTH.md](../AUTH.md)). |

```python
from crewai import Agent, Crew, Task  # your existing CrewAI code
from agentic_context import CrewAIAdapter  # Agentic Context SDK

adapter = CrewAIAdapter(agent_id=your_agent_id)  # one, shared by every user

# Give the agents the memory tools once, when you build them.
support = Agent(role="Support", goal=GOAL, backstory=BACKSTORY,
                tools=[*my_tools, *adapter.default_tools(valid_pack_ids=["PlanRules"])])

# One agent: each turn.
output = await adapter.kickoff(support, user_input, session_id=session_id, auth=user_auth)

# A crew: inputs fill in its tasks; user_message is the customer's own text.
output = await adapter.kickoff(crew, inputs={"question": user_input}, user_message=user_input,
                               session_id=session_id, auth=user_auth)
...
await adapter.release(user_auth)  # when this user is done
await adapter.close()             # at app shutdown
```

`kickoff` runs the agent's `kickoff_async` or the crew's native `akickoff`
with the conversation and its end user bound for that run only, so one set of
tools serves every user and concurrent kickoffs never mix. During the run:

- `recall_customer_context` and `get_context_pack`, the tools every adapter
  offers, answer for the bound conversation and user.
- Every agent's model calls get the conversation's FAST context (read once
  per `session_id`; `context_mode="manual"` turns that off) followed by the
  context-pack instruction and `[Available context packs]` catalog, as a
  system message after the agent's own. `context_pack_catalog=False` leaves
  the catalog out.

When the run ends it posts the turn: `user_message`, each tool call and
result, and the final answer (`output.raw`). The agents' own reasoning
("Thought: ...") and the task prompts CrewAI writes are not posted, so the
conversation reads as the customer's question and the crew's answer.

It works through CrewAI's execution-scoped hooks, so nothing is registered
globally and your own hooks keep running. Agent Memory failures are logged and
never fail the run.

To bind the tools to one conversation instead, pass `session_id` and
`auth=` to `default_tools()`, `make_context_retrieval_tool()` or
`make_get_context_pack_tool(valid_pack_ids, ...)`; they still need a
`kickoff` to run on, because CrewAI calls tools from worker threads and the
adapter's connections belong to the event loop `kickoff` was awaited on. To
post a run you made yourself, `await adapter.push(session_id, user_message,
answer, auth=user_auth)`.

CrewAI pins `openai<3`, so its tests run in their own environment:
`uv sync --group crewai`.
