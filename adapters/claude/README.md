# agentic-context-claude

> Step-by-step integration with a complete example: [`docs/adapters/claude-agent-sdk.md`](../../docs/adapters/claude-agent-sdk.md). Auth setup: [`docs/AUTH.md`](../../docs/AUTH.md).

Claude Agent SDK adapter for agent-context-sdk.

## Usage

The adapter holds no credentials. One adapter serves every end user; each
Beacon call passes that user's auth as `auth=`.

```python
from agentic_context import ContextAuth
from agentic_context_claude import ClaudeAdapter

adapter = ClaudeAdapter(agent_id="support-agent")

# One auth per end user, reused for all of that user's conversations.
# aid and xid are required; the owner is xid. ContextAuths sharing the same
# service-account credentials share the JWT login; the CDP exchange is per xid.
auth = ContextAuth(
    private_key=open("server.key").read(),   # PEM RSA private key
    consumer_key="3MVG...",                   # Connected App consumer key
    subject="you@example.com",                # Salesforce username for JWT bearer
    login_url="login.salesforce.com",         # login host (no scheme)
    aid="support-agent",                      # registered agent id
    xid="customer@corp.com",                  # end user (the owner)
)

options = adapter.apply_to(options, session_id, auth=auth)  # hooks + tools + prompt
# ...run the Claude agent with `options`...

await adapter.release(auth)   # when this user is done (final for that auth object)
await adapter.close()         # at app shutdown
```

`auth=` can be a `ContextAuth(..., aid=, xid=)`, an `ApiKeyAuth(api_key,
aid=, xid=)` or a signed-in user's `UserContextAuth` (`aid=` required; owner =
the user, and an `owner_id=` passed too must match). Every Beacon call takes
it — `hooks`, `apply_to`, `push`, `ingest`, `get_context`, `get_session`, the
tool factories, … — and a call without it raises `ValueError`
(`get_context_pack_instruction()` alone falls back to the bundled text).

Rules:

- **Reuse one auth object per end user.** Connections are keyed by the auth
  object; a new object per request means a new token exchange each time.
- **One session serves one owner.** Another owner on a known `session_id`
  raises `ValueError`; the same owner with a new auth (re-sign-in) is fine.
  This check is per process: the adapter remembers which owner used a
  session only in memory, so with several processes behind a load balancer
  it can't stop a second owner on a process that hasn't seen the session.
  Beacon still enforces read access with the token; pick session ids that
  are unique per user, or route each session to one process.
- **The app owns the lifecycle.** `release(auth)` is final — later calls with
  that object raise. `end_session(session_id)` is local cleanup for a finished
  conversation and leaves the auth open. `close()` releases everyone.
- With `session_id=None`, a call uses the caller's most recently written
  session (never another owner's).

### Several processes, one conversation

Turns of one conversation can run in different processes (pods behind a load
balancer, or a process that resumes a saved transcript). The UserPromptSubmit
hook reads the transcript to tell what the conversation already holds: memory
context is seeded only on the conversation's real first turn, and the
context-pack instruction and catalog aren't attached again when they are
already in the transcript (they are again after a compaction, or if their text
changed). The Stop hook reads each turn from the transcript, so a turn is sent
once whichever process runs it.

These checks read the transcript the SDK gives each hook (`transcript_path`),
which is the same file the SDK loads when you continue a conversation with
`resume=<session_id>`. They work when every process continues the conversation
that way. If your app instead passes earlier turns into a new SDK session
itself, that session's transcript doesn't hold them: memory context is seeded
and the instruction and catalog are attached again on each new process, as if
the conversation had just started. Turns are still sent once.

The hook spends at most 5 seconds on Beacon reads before the model sees the
prompt (async mode); a read that doesn't answer in time is skipped for that
turn and logged. The turn that seeds memory context waits up to 50 seconds,
so its read gets every retry.

### Redacting before send

`record_filter=` is called with every batch of records before it is sent (the
Stop hook, `push`, `ingest`) and returns the records to send:

```python
def redact(records):
    return [r.model_copy(update={"content": scrub(r.content)}) if r.content else r
            for r in records]

adapter = ClaudeAdapter(agent_id="support-agent", record_filter=redact)
```

Tool inputs and outputs are in `r.variable` (`InputValueText`,
`OutputValueText`), not `content`; scrub those too. Return `[]` to send none of
the records. If the filter raises or returns anything other than a list of
`Record`, none are sent and an error is logged. The SDK's own tools
(`recall_customer_context`, `get_context_pack`) skip the filter and are always
sent. Details: [docs/adapters/claude-agent-sdk.md](../../docs/adapters/claude-agent-sdk.md#redacting-before-send).

See `docs/DESIGN.md` §3 for the full design specification.
