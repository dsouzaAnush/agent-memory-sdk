# Amazon Bedrock Agents integration (`BedrockAgentsAdapter`)

Community adapter: in this repository, not in the upstream
[salesforce-misc/agent-context-sdk](https://github.com/salesforce-misc/agent-context-sdk).

| | |
|---|---|
| Install | `pip install "agent-context-sdk @ git+https://github.com/dsouzaAnush/agent-memory-sdk" boto3` |
| Import | `from agentic_context import BedrockAgentsAdapter` |
| You need | A Beacon-registered `agent_id` and a per-user auth ([AUTH.md](../AUTH.md)) |

Add the memory tools (`recall_customer_context` and `get_context_pack`) to your
Bedrock agent once, as a `RETURN_CONTROL` action group (no Lambda), then prepare
the agent:

```python
import boto3
from agentic_context import BedrockAgentsAdapter

boto3.client("bedrock-agent").create_agent_action_group(
    agentId=BEDROCK_AGENT_ID, agentVersion="DRAFT", **BedrockAgentsAdapter.action_group(),
)
```

Then run each turn through the adapter:

```python
adapter = BedrockAgentsAdapter(
    your_agent_id,  # one, shared by every user
    client=boto3.client("bedrock-agent-runtime"),
    bedrock_agent_id=BEDROCK_AGENT_ID,
    bedrock_agent_alias_id=BEDROCK_ALIAS_ID,
)
turn = await adapter.invoke(user_input, session_id=session_id, auth=user_auth)
print(turn.text)
```

`invoke()` passes the context, the context-pack instruction and the
`[Available context packs]` catalog as the `agent_context` prompt session
attribute, answers `recall_customer_context` and `get_context_pack` in your
process, and posts the turn with its
traces: rationale, reasoning, action group, knowledge base, code interpreter
and collaborator calls with their results. When the agent calls one of your own
`RETURN_CONTROL` action groups, `turn.return_control` is set; answer with
`adapter.invoke(None, session_id=..., return_control_results=[...],
invocation_id=turn.return_control["invocationId"], auth=user_auth)`.
`turn.return_control` is also set when `max_round_trips` (default 5) runs out
while Bedrock still waits on a memory answer. Its inputs are then the adapter's
own (`agent_context`): resume with the same call and no
`return_control_results`, and the held answers are sent (any answer you give
those calls is ignored).
For AgentCore-hosted agents, use the adapter of the framework you host there
(Strands has none yet).

Pass `valid_pack_ids=[...]` to `invoke()` to pin the packs this agent advertises
until the server's catalog loads. An agent whose action group was created
without the pack tool (`action_group(context_pack_tool=False)`, or before it
existed) needs `invoke(..., context_pack_tool=False)` so the model isn't shown a
catalog for a tool it doesn't have.
