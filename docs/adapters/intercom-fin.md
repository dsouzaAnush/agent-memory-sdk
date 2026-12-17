# Intercom Fin integration (`FinAdapter`)

Community adapter: in this repository, not in the upstream
[salesforce-misc/agent-context-sdk](https://github.com/salesforce-misc/agent-context-sdk).

| | |
|---|---|
| Install | `pip install "agent-context-sdk @ git+https://github.com/dsouzaAnush/agent-memory-sdk"` |
| Import | `from agentic_context import FinAdapter` |
| You need | A Beacon-registered `agent_id` and a per-user auth ([AUTH.md](../AUTH.md)). An Intercom data connector and webhook pointed at your backend. |

Fin runs in Intercom and calls your backend. Serve its data connector and
Intercom's webhook with the adapter:

```python
from agentic_context import FinAdapter

adapter = FinAdapter(your_agent_id)

# POST /fin/context: Fin asks for the verified customer's context
answer = await adapter.context(conversation_id, auth=customer_auth)
answer = await adapter.context(conversation_id, auth=customer_auth,
                               context_pack="Order_and_Delivery", params={"order_id": order_id})

# POST /intercom/webhook: save the conversation's new messages
if not FinAdapter.verify_signature(raw_body, x_hub_signature, INTERCOM_CLIENT_SECRET):
    raise PermissionError
conversation = await adapter.fetch_conversation(conversation_id, access_token=INTERCOM_TOKEN)
customer = FinAdapter.customer_id(conversation)  # map to your verified user, then their auth
await adapter.push_conversation(conversation, auth=customer_auth)
```

The Intercom conversation maps to `intercom-<id>`. Each `context()` call is
saved there as Fin's tool call (`fin_data_connector`) with its result, so the
conversation keeps what Fin looked up as well as what it said
(`record_lookups=False` turns that off). Intercom sends the whole
conversation on every webhook, so the adapter posts only parts it has not
posted before; pass `store=` to keep that record in your database across
workers. Internal notes are never posted. Bind `auth` and pack `params` from
the verified Intercom user, never from Fin's input.
