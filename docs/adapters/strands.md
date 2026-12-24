# AWS Strands Agents integration (`StrandsAdapter`)

Community adapter: in this repository, not in the upstream
[salesforce-misc/agent-context-sdk](https://github.com/salesforce-misc/agent-context-sdk).
The TypeScript port is `StrandsAdapter` in `@anushdsouza/agent-memory-sdk/strands`.

| | |
|---|---|
| Install | `pip install "agent-context-sdk @ git+https://github.com/dsouzaAnush/agent-memory-sdk" "strands-agents>=1.60"` |
| Import | `from agentic_context import StrandsAdapter` |
| You need | A Beacon-registered `agent_id` and a per-user auth ([AUTH.md](../AUTH.md)). |

```python
from strands import Agent  # your existing Strands code
from agentic_context import StrandsAdapter  # Agentic Context SDK

adapter = StrandsAdapter(agent_id=your_agent_id)  # one, shared by every user

# A Strands Agent holds one conversation: build one per conversation.
agent = Agent(
    model=model,
    system_prompt=MY_PROMPT,
    tools=my_tools,
    plugins=[adapter.plugin(session_id, auth=user_auth)],
)
result = await agent.invoke_async(user_input)
...
await adapter.release(user_auth)  # when this user is done
await adapter.close()             # at app shutdown
```

The plugin adds the two tools every adapter offers, `recall_customer_context`
and `get_context_pack`. Before each invocation it adds the conversation's FAST
context to the system prompt (read once per `session_id`;
`context_mode="manual"` turns that off), followed by the context-pack
instruction and `[Available context packs]` catalog, and puts your own system
prompt back when the invocation ends. Prompt blocks such as cache points stay
where they were; the context is one text block after them.

After each invocation it posts that invocation's messages, read from Strands'
`MessageAddedEvent`s: your prompt, reasoning, tool calls and results, and the
answer. Earlier history is never sent again. Record ids come from each
message's `tracking_id`, so `adapter.snapshot(session_id, agent.messages)`
maps a stored conversation to the same ids. To post messages yourself, `await
adapter.push(session_id, messages, auth=user_auth)` (a re-push writes again:
nothing is deduped).

Agent Memory failures are logged and never fail the invocation.

Use `invoke_async` or `stream_async` from one event loop. The sync
`agent(...)` call runs each invocation on a new event loop, and the adapter's
connections belong to the loop that opened them; the adapter logs a warning
when it sees a second loop.

Pass `valid_pack_ids=[...]` to `plugin()` to pin the packs this agent
advertises until the server's catalog loads, as with `make_get_context_pack_tool`
on the other adapters. `context_pack_tool=False` leaves out `get_context_pack`
and the catalog. The tools are also available alone, with the same names as on
the official adapters: `default_tools()`, `make_context_retrieval_tool()` and
`make_get_context_pack_tool(valid_pack_ids, ...)`.
