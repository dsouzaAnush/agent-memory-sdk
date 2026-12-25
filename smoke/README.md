# Adapter smoke tests

One scenario, one set of checks, every adapter. Each adapter runs the same two-turn conversation through its **real framework**. The Beacon traffic it produces is checked against the core ingestion contract (`docs/DESIGN.md`):

1. "Where is my order A-1001?" → the agent calls `lookup_order` → it replies.
2. "Thanks! Please send me updates by email." → it replies with no tool call.

Tiers 1 and 2 use the same scripted fake model, plugged into each framework's own model seam (Claude gets a fake `claude` CLI). Every run sees the same replies, so the checks are deterministic. Tier 3 swaps in a real model.

| Tier | Marker | Model | Beacon | Needs |
|---|---|---|---|---|
| 1 — offline | `offline` | scripted | `respx` mock that records every call | nothing |
| 2 — live | `live` | scripted | real dev Beacon (traffic passed through and recorded) | `SMOKE_LIVE=1` + Beacon credentials |
| 3 — inference | `inference` | real LLM on Heroku Managed Inference | real dev Beacon | tier 2 setup + `INFERENCE_URL`, `INFERENCE_KEY` |

## Running

```bash
.venv/bin/python smoke/run_smoke.py                         # all adapters, offline
.venv/bin/python smoke/run_smoke.py -a adk openai           # a subset
.venv/bin/python smoke/run_smoke.py -t live -a claude       # one adapter, live
.venv/bin/python smoke/run_smoke.py -t all                  # offline + live, everything
.venv/bin/python smoke/run_smoke.py -t inference -a openai langgraph   # real model
.venv/bin/python smoke/run_smoke.py --list
.venv/bin/python smoke/run_smoke.py -a foundry -- -x -vv    # extra args go to pytest
```

Plain pytest works too. You always need `-c smoke/pytest.ini`, because the root config turns warnings into errors:

```bash
.venv/bin/python -m pytest -c smoke/pytest.ini smoke/test_openai.py -m offline
SMOKE_LIVE=1 .venv/bin/python -m pytest -c smoke/pytest.ini smoke/ -m live
```

## What is checked

These checks live in `harness.SmokeContract` and are shared by every adapter and both tiers. They are exact: a duplicated, missing or misplaced entry fails.

- **Lifecycle**
  - Exactly one each of `create_conversation`, `create_session` and `add_participants`; all are 2xx (Beacon answers `add_participants` with 202), and 409 counts as success.
  - `conversationId` is the session id and `conversationOwnerId` is set.
  - No `close` calls ever.
- **Agent label:** `AiAgentType` matches the framework, e.g. `"LangGraph"`.
- **Entry order:** exactly user → tool_call → tool_result → agent_response, then user → agent_response. `agent_reasoning` entries may appear in between.
- **User messages:** the scripted texts, with `participantId == ownerId`, so `role == "owner"`.
- **Tool calls:** exactly one `tool_call` and one `tool_result`, both `Trace` with no `content`. The call's `variable.Name` is the tool name as the framework reports it and `InputValueText` holds the order id; the result's `OutputValueText` holds the tool output.
- **Replies:** the `agent_response` contents are exactly the scripted replies, posted as the agent participant. The framework also returns those replies to the caller.
- **Turns**
  - Every entry carries its turn's `interactionId`, and no two turns share one.
  - Exactly one `/entries` POST per turn, holding the whole turn.
- **Requests**
  - A bearer token on every call (the fake one offline, a real one live). Recorded calls keep only which kind was sent, never the token.
  - No calls to Beacon paths outside the known endpoints.

A request that fails with a status the SDK retries (408, 429, 5xx) or a connection error, and is then sent again, counts once. Retries don't look like duplicates.

The live tier also reads the conversation back with `GET /conversations/{id}`, polling for up to 15 s, and checks that every user message and reply is there.

### Known gaps

A check an adapter is known to fail goes in that adapter's `known_gaps` dict, along with the reason. It reports as **xfail**. If the adapter is fixed, that check **fails** with "known gap … now passes". Delete the entry at that point; gaps can't quietly linger.

On the live tier, `entries_accepted` also xfails when every failing `/entries` POST was answered with `reject-duplicate-conversation`, and the read-back check xfails when any was. Some dev tenants do this server-side for every write; it is not an adapter bug.

## Live tier setup

Put these variables in `examples/ace_agent.env`, or in your shell; shell values win. Set `SMOKE_ENV_FILE` to use a different file.

**Always required**

| Var | What it is |
|---|---|
| `SF_CONSUMER_KEY` | Connected-app consumer key |
| `SF_LOGIN_URL` | Salesforce login URL |
| `BEACON_AGENT_ID` | A Beacon agent registered on your tenant |

**Plus one auth mode** (pick with `SMOKE_AUTH`)

| Mode | Needs | Notes |
|---|---|---|
| `ent`: service-account JWT | `SF_PRIVATE_KEY_PATH`, `SF_SUBJECT`, `BEACON_OWNER_ID` | Default when `SF_PRIVATE_KEY_PATH` is set. Each call gets `ContextAuth(aid=BEACON_AGENT_ID, xid=BEACON_OWNER_ID)`, so the owner is `BEACON_OWNER_ID`. |
| `emp`: logged-in user | A cached refresh token in `~/.cache/agentic_context_demos/` | Default otherwise. Run any `examples/` demo once to log in; the smoke run never opens a browser. The owner is always the logged-in user (`BEACON_OWNER_ID` is ignored); each call gets the user's `UserContextAuth`. |

In both modes every adapter is built without credentials and the auth is passed per call (`auth=`, or `bind_auth(session_id, auth)` on ADK and Foundry). If a variable is missing, the live tests skip and say which one. Any other `SMOKE_AUTH` value is an error.

## Adding an adapter

Copy `test_openai.py` and follow these steps:

1. Write `drive()` for the framework.
2. Write a fake model that calls `harness.script_next`; both tiers use it.
3. Subclass `SmokeContract` and `LiveContract`, setting `agent_type` and `known_gaps` (and `tool_wire_name` if the framework renames tools, as Claude's MCP does).
4. Add the adapter's marker to `pytest.ini` and its name to `run_smoke.py`.

Agentforce isn't covered yet; its adapter has no tracked source in this repo.

## Inference tier (real model)

Runs the same scenario with a real LLM on [Heroku Managed Inference](https://devcenter.heroku.com/articles/heroku-inference), so a real model decides when to read memory and call `lookup_order`. Today it covers the OpenAI Agents SDK and LangGraph adapters; the TypeScript Vercel AI SDK adapter has the same test in `typescript/test/inference.live.test.ts`.

```bash
# The LangGraph inference driver imports ChatOpenAI in addition to the dev extras.
uv pip install langchain-openai
export INFERENCE_URL=$(heroku config:get INFERENCE_URL -a <app>)
export INFERENCE_KEY=$(heroku config:get INFERENCE_KEY -a <app>)
export INFERENCE_MODEL_ID=claude-sonnet-5-5   # optional; this is the default
.venv/bin/python smoke/run_smoke.py -t inference -a openai langgraph
(cd typescript && SMOKE_LIVE=1 npx vitest run test/inference.live.test.ts)
```

A real model's wording changes run to run, so the checks that pin scripted text check behaviour instead: turn 1 called `lookup_order` with the order id and its reply uses the result, the model called an SDK memory tool, each turn's last saved `agent_response` is the reply the framework returned, and the read-back holds the real replies. Lifecycle, ownership, grouping and one POST per turn are checked exactly as in tier 2.

Heroku's `/v1/chat/completions` differs from OpenAI's in three ways that break stock OpenAI clients. `harness.HerokuChatCompat` rewrites them on the wire; nothing in the SDK changes:

- An assistant tool-call message with empty `content` is rejected, even the one Heroku just returned.
- The JSON Schema `title` keyword in tool parameters is rejected. Pydantic emits it.
- Streamed tool-call deltas after the first carry `"name": ""`. LangGraph's `astream_events(version="v3")`, which the LangGraph adapter drives, then stores the call with an empty name.

Heroku's `/v1/messages` stream labels every event `event: message`, which the Anthropic SDK can't parse, so the Claude adapter isn't on this tier yet.
