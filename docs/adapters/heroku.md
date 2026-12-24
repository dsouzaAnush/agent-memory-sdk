# Heroku Managed Inference and Agents integration (`HerokuAdapter`)

Community adapter: in this repository, not in the upstream
[salesforce-misc/agent-context-sdk](https://github.com/salesforce-misc/agent-context-sdk).

| | |
|---|---|
| Install | `pip install "agent-context-sdk @ git+https://github.com/dsouzaAnush/agent-memory-sdk"` |
| Import | `from agentic_context import HerokuAdapter` |
| You need | A Beacon-registered `agent_id` and a per-user auth ([AUTH.md](../AUTH.md)). The Heroku Managed Inference and Agents add-on. |

The adapter reads the add-on's `INFERENCE_URL` and `INFERENCE_KEY`, and the
model from `INFERENCE_MODEL_ID` (set it to the model you attached, such as
`claude-4-5-haiku`, or pass `model=`). `run()` calls `/v1/agents/heroku`, where Heroku runs
the agent loop and its `heroku_tool` and `mcp` tools:

```python
from agentic_context import HerokuAdapter

adapter = HerokuAdapter(your_agent_id)
turn = await adapter.run(
    history,  # the chat so far, ending with the user's message
    session_id=session_id, auth=user_auth,
    tools=[{"type": "heroku_tool", "name": "dyno_run_command",
            "runtime_params": {"target_app_name": "my-app", "tool_params": {...}}}],
)
history += turn.messages
```

The context goes in the system message, and the turn is posted with each tool
call and result. `chat()` calls `/v1/chat/completions` instead and runs the
tool loop in your process: it offers and answers `recall_customer_context` and
`get_context_pack` (with the context-pack catalog in the system message) and
calls your `tool_handlers={"name": fn}`. Pass `valid_pack_ids=[...]` to pin the
packs this agent advertises until the server's catalog loads, or
`context_pack_tool=False` to leave the pack tool out. `run()` has no pack tool,
because Heroku runs that agent's tools.
