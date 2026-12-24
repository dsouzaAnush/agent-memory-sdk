# Microsoft Semantic Kernel integration (`SemanticKernelAdapter`)

Community adapter: in this repository, not in the upstream
[salesforce-misc/agent-context-sdk](https://github.com/salesforce-misc/agent-context-sdk).

| | |
|---|---|
| Install | `pip install "agent-context-sdk @ git+https://github.com/dsouzaAnush/agent-memory-sdk" semantic-kernel` |
| Import | `from agentic_context import SemanticKernelAdapter` |
| You need | A Beacon-registered `agent_id` and a per-user auth ([AUTH.md](../AUTH.md)) |

```python
from semantic_kernel.agents import ChatCompletionAgent  # your existing SK code
from agentic_context import SemanticKernelAdapter  # Agentic Context SDK

adapter = SemanticKernelAdapter(agent_id=your_agent_id)  # one, shared by every user

response = await adapter.run(
    agent, user_input, session_id=session_id, thread=thread, auth=user_auth,
)
thread = response.thread
```

`run()` invokes a copy of the agent whose kernel has the `agent_context` plugin
(`recall_customer_context` and `get_context_pack`) and whose instructions carry
the context, the context-pack instruction and the `[Available context packs]`
catalog; your
agent and kernel are not changed. Each function call and result is collected
through `on_intermediate_message` (yours still runs) and the turn goes out in
one POST. Kernel-only apps add `adapter.plugin(session_id, auth=user_auth)` to
their kernel and call `adapter.push_chat_history(session_id, history,
start=..., auth=user_auth)` after each turn.

Pass `valid_pack_ids=[...]` to pin the packs this agent advertises until the
server's catalog loads, and `context_pack_tool=False` to leave the pack tool and
catalog out. The kernel functions are also available alone: `default_tools()`,
`make_context_retrieval_tool()` and `make_get_context_pack_tool(valid_pack_ids, ...)`.
