# LlamaIndex integration (`LlamaIndexAdapter`)

Community adapter: in this repository, not in the upstream
[salesforce-misc/agent-context-sdk](https://github.com/salesforce-misc/agent-context-sdk).
Python only: LlamaIndex.TS is deprecated and no longer maintained, so there is no
TypeScript port.

| | |
|---|---|
| Install | `pip install "agent-context-sdk @ git+https://github.com/dsouzaAnush/agent-memory-sdk" "llama-index-core>=0.14"` |
| Import | `from agentic_context import LlamaIndexAdapter` |
| You need | A Beacon-registered `agent_id` and a per-user auth ([AUTH.md](../AUTH.md)). |

```python
from llama_index.core.agent.workflow import FunctionAgent  # your existing LlamaIndex code
from llama_index.core.memory import Memory
from agentic_context import LlamaIndexAdapter  # Agentic Context SDK

adapter = LlamaIndexAdapter(agent_id=your_agent_id)  # one, shared by every user

# Give the agent the memory tools once, when you build it.
agent = FunctionAgent(llm=llm, system_prompt=SYSTEM_PROMPT,
                      tools=[*my_tools, *adapter.default_tools(valid_pack_ids=["PlanRules"])])

# Each turn, with the conversation's own LlamaIndex memory.
memory = Memory.from_defaults(session_id=session_id)
output = await adapter.run(agent, user_input, session_id=session_id, auth=user_auth, memory=memory)
print(output)
...
await adapter.release(user_auth)  # when this user is done
await adapter.close()             # at app shutdown
```

`run` calls `agent.run(user_msg, memory=...)` with the conversation and its
end user bound for that run only, so one agent and one set of tools serve
every user and concurrent runs never mix. It works for `FunctionAgent`,
`ReActAgent` and a multi-agent `AgentWorkflow`. During the run:

- `recall_customer_context` and `get_context_pack`, the tools every adapter
  offers, answer for the bound conversation and user. They are
  `FunctionTool`s that read the run from its workflow `Context`.
- Every model call gets the conversation's FAST context (read once per
  `session_id`; `context_mode="manual"` turns that off) followed by the
  context-pack instruction and `[Available context packs]` catalog, as a
  system message after the agent's system prompt and any memory blocks.
  `context_pack_catalog=False` leaves the catalog out.

The context reaches the model through a wrapper around your memory for that
run; nothing extra is written to the memory, which holds the chat history
exactly as it would without the adapter. Without `memory=` the run gets the
`ChatMemoryBuffer` LlamaIndex itself would build, sized to the agent's model. To resume a run's `Context`, pass
`ctx=ctx`: the memory stored in it is used, and it is stored back unwrapped
when the run ends.

When the run ends it posts the turn from the `AgentOutput` LlamaIndex
returns: your message, each tool call and result (handoffs between agents
included), and the final answer. A ReAct agent's "Thought: ..." text is not
posted. Agent Memory failures are logged and never fail the run.

To stream, pass `on_event=`: it is called (or awaited) with each workflow
event (`AgentStream` tokens, `ToolCall`, `ToolCallResult`, ...) before `run`
returns the output. If it raises, the run is cancelled and the error propagates.

To bind the tools to one conversation instead, pass `session_id` and
`auth=` to `default_tools()`, `make_context_retrieval_tool()` or
`make_get_context_pack_tool(valid_pack_ids, ...)`. To post a run you made
yourself, `await adapter.push(session_id, user_message, answer, auth=user_auth)`.
