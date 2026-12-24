# Copyright (c) 2026, Salesforce, Inc.,
# All rights reserved.
# For full license text, see the LICENSE.txt file

"""CrewAIAdapter: real CrewAI agents and crews on a scripted LLM, Beacon clients mocked."""
from __future__ import annotations

import asyncio
import json
from unittest.mock import AsyncMock

import pytest
from agentic_context_crewai import CrewAIAdapter
from crewai import Agent, Crew, Task
from crewai.tools import BaseTool

from agentic_context import ContextSource

from ._auth import ctx_auth
from ._llm import ScriptedLLM, action, final, scripted

CONTEXT = {"userContext": [{"sourceType": "ProfileFact", "entry": "Gold tier"}]}


def _entries(mocks) -> list[dict]:
    return [e for call in mocks["ingestion"].add_entries.await_args_list for e in call.args[2]]


class LookupOrder(BaseTool):
    name: str = "lookup_order"
    description: str = "Look up an order."

    def _run(self, order_id: str) -> str:
        return json.dumps({"order_id": order_id, "status": "shipped"})


def _agent(llm: ScriptedLLM, adapter: CrewAIAdapter, **kwargs) -> Agent:
    return Agent(role="Support", goal="Help customers.", backstory="You are brief.", llm=llm,
                 tools=[LookupOrder(), *adapter.default_tools(**kwargs)], verbose=False)


def _system(seen: list[dict]) -> str:
    return "\n".join(m["content"] for m in seen if m["role"] == "system")


def test_is_a_context_source() -> None:
    assert isinstance(CrewAIAdapter("bot"), ContextSource)


async def test_kickoff_requires_auth() -> None:
    with pytest.raises(ValueError):
        await CrewAIAdapter("bot").kickoff(object(), "hi", session_id="ses-1")


async def test_agent_turn_is_ingested_with_tool_traces(mock_async_clients) -> None:
    adapter = CrewAIAdapter("bot", context_mode="manual")
    llm = scripted(action("lookup_order", {"order_id": "A1"}), final("Order A1 shipped."))

    output = await adapter.kickoff(_agent(llm, adapter), "Where is A1?", session_id="ses-1",
                                   auth=ctx_auth("alice", aid="bot"))
    await adapter.close()

    assert output.raw == "Order A1 shipped."
    assert mock_async_clients["ingestion"].add_entries.await_count == 1
    entries = _entries(mock_async_clients)
    assert [(e["type"], e["participantId"]) for e in entries] == [
        ("user_message", "alice"),
        ("tool_call", "bot"),
        ("tool_result", "bot"),
        ("agent_response", "bot"),
    ]
    assert entries[0]["content"] == "Where is A1?"
    assert entries[1]["variable"] == {"Name": "lookup_order", "InputValueText": '{"order_id":"A1"}'}
    assert json.loads(entries[2]["variable"]["OutputValueText"]) == {"order_id": "A1", "status": "shipped"}
    assert entries[3]["content"] == "Order A1 shipped."
    assert len({e["interactionId"] for e in entries}) == 1


async def test_context_and_tools_answer_for_the_bound_user(mock_async_clients) -> None:
    mock_async_clients["retrieval"].get_context.return_value = CONTEXT
    adapter = CrewAIAdapter("bot")
    llm = scripted(action("recall_customer_context", {"topic": "tier"}), final("You're Gold tier."),
                   final("Anything else?"))
    agent = _agent(llm, adapter)

    await adapter.kickoff(agent, "What tier am I?", session_id="ses-1", auth=ctx_auth("alice", aid="bot"))
    await adapter.kickoff(agent, "Thanks", session_id="ses-1", auth=ctx_auth("alice", aid="bot"))
    await adapter.close()

    for seen in llm.seen:
        system = _system(seen)
        assert system.count("Gold tier") == 1
        assert "[Available context packs]" in system
    retrieval = mock_async_clients["retrieval"]
    # The tool read is alice's conversation, though the tool was built unbound.
    assert retrieval.get_context.await_args_list[-1].args[:2] == ("ses-1", "alice")
    tool_result = next(e for e in _entries(mock_async_clients) if e["type"] == "tool_result")
    assert json.loads(tool_result["variable"]["OutputValueText"]) == CONTEXT
    second = mock_async_clients["ingestion"].add_entries.await_args_list[-1].args[2]
    assert [(e["type"], e.get("content")) for e in second] == [
        ("user_message", "Thanks"), ("agent_response", "Anything else?"),
    ]


async def test_concurrent_kickoffs_keep_their_users_apart(mock_async_clients) -> None:
    adapter = CrewAIAdapter("bot", context_mode="manual")

    async def turn(user: str) -> None:
        llm = scripted(action("recall_customer_context", {}), final(f"Hi {user}."))
        await adapter.kickoff(_agent(llm, adapter), f"I am {user}", session_id=f"ses-{user}",
                              auth=ctx_auth(user, aid="bot"))

    await asyncio.gather(turn("alice"), turn("bob"))
    await adapter.close()

    reads = {c.args[:2] for c in mock_async_clients["retrieval"].get_context.await_args_list}
    assert reads == {("ses-alice", "alice"), ("ses-bob", "bob")}
    posts = [c.args for c in mock_async_clients["ingestion"].add_entries.await_args_list]
    by_session = {args[0]: [e["participantId"] for e in args[2] if e["type"] == "user_message"]
                  for args in posts}
    assert by_session == {"ses-alice": ["alice"], "ses-bob": ["bob"]}


async def test_crew_turn_uses_user_message_and_every_agent_gets_context(mock_async_clients) -> None:
    mock_async_clients["retrieval"].get_context.return_value = CONTEXT
    adapter = CrewAIAdapter("bot")
    llm = scripted(action("lookup_order", {"order_id": "B2"}), final("B2 shipped."), final("Summary: B2 shipped."))
    researcher = _agent(llm, adapter)
    writer = Agent(role="Writer", goal="Summarize.", backstory="Short.", llm=llm, verbose=False)
    crew = Crew(agents=[researcher, writer], tasks=[
        Task(description="Find: {question}", expected_output="facts", agent=researcher),
        Task(description="Summarize the facts.", expected_output="summary", agent=writer),
    ], verbose=False)

    output = await adapter.kickoff(crew, inputs={"question": "Where is B2?"}, user_message="Where is B2?",
                                   session_id="ses-2", auth=ctx_auth("carol", aid="bot"))
    await adapter.close()

    assert output.raw == "Summary: B2 shipped."
    assert len(llm.seen) == 3
    assert all("Gold tier" in _system(seen) for seen in llm.seen)
    assert [(e["type"], e.get("content")) for e in _entries(mock_async_clients)] == [
        ("user_message", "Where is B2?"), ("tool_call", None), ("tool_result", None),
        ("agent_response", "Summary: B2 shipped."),
    ]


async def test_global_hooks_are_untouched_after_kickoff(mock_async_clients) -> None:
    from crewai.hooks import get_after_tool_call_hooks, get_before_llm_call_hooks

    adapter = CrewAIAdapter("bot", context_mode="manual")
    before = (len(get_before_llm_call_hooks()), len(get_after_tool_call_hooks()))
    await adapter.kickoff(_agent(scripted(final("Hi.")), adapter), "Hello", session_id="ses-3",
                          auth=ctx_auth("d", aid="bot"))
    await adapter.close()
    assert (len(get_before_llm_call_hooks()), len(get_after_tool_call_hooks())) == before


async def test_seeding_and_ingest_failures_never_fail_the_run(mock_async_clients) -> None:
    mock_async_clients["retrieval"].get_context_pack_list = AsyncMock(side_effect=RuntimeError("down"))
    mock_async_clients["ingestion"].add_entries = AsyncMock(side_effect=RuntimeError("down"))
    adapter = CrewAIAdapter("bot", context_mode="manual")
    llm = scripted(final("Still here."))

    output = await adapter.kickoff(_agent(llm, adapter), "Hello", session_id="ses-4", auth=ctx_auth("e", aid="bot"))
    await adapter.close()

    assert output.raw == "Still here."


def test_unbound_tool_outside_kickoff_is_not_ready() -> None:
    recall, pack = CrewAIAdapter("bot").default_tools()
    assert json.loads(recall.run(topic="x"))["status"] == "not_ready"
    assert json.loads(pack.run(context_pack_id="P"))["status"] == "not_ready"


def test_tool_schemas_match_the_official_tools() -> None:
    recall, pack = CrewAIAdapter("bot").default_tools()
    assert recall.name == "recall_customer_context"
    assert pack.name == "get_context_pack"
    schema = pack.args_schema.model_json_schema()
    assert set(schema["properties"]) == {"context_pack_id", "params", "context_pack_version"}
    assert schema["required"] == ["context_pack_id"]
    assert all(p.get("description") for p in schema["properties"].values())


async def test_push_posts_one_exchange(mock_async_clients) -> None:
    adapter = CrewAIAdapter("bot", context_mode="manual")
    await adapter.push("ses-5", "Hi", "Hello.", auth=ctx_auth("f", aid="bot"), interaction_id="t1")
    await adapter.close()
    assert [(e["type"], e["content"], e["interactionId"]) for e in _entries(mock_async_clients)] == [
        ("user_message", "Hi", "t1"), ("agent_response", "Hello.", "t1"),
    ]
