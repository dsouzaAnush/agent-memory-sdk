# Copyright (c) 2026, Salesforce, Inc.,
# All rights reserved.
# For full license text, see the LICENSE.txt file

"""LlamaIndexAdapter: real LlamaIndex agents on a scripted LLM, Beacon clients mocked."""
from __future__ import annotations

import asyncio
import json
from unittest.mock import AsyncMock

import pytest
from agentic_context_llamaindex import LlamaIndexAdapter
from llama_index.core.agent.workflow import AgentStream, AgentWorkflow, FunctionAgent, ToolCallResult
from llama_index.core.memory import ChatMemoryBuffer
from llama_index.core.tools import FunctionTool
from llama_index.core.workflow import Context

from agentic_context import ContextSource

from ._auth import ctx_auth
from ._llm import ScriptedLLM, call, final, scripted, system_text

CONTEXT = {"userContext": [{"sourceType": "ProfileFact", "entry": "Gold tier"}]}


def _entries(mocks) -> list[dict]:
    return [e for c in mocks["ingestion"].add_entries.await_args_list for e in c.args[2]]


def lookup_order(order_id: str) -> str:
    """Look up an order."""
    return json.dumps({"order_id": order_id, "status": "shipped"})


def _agent(llm: ScriptedLLM, adapter: LlamaIndexAdapter, **kwargs) -> FunctionAgent:
    return FunctionAgent(llm=llm, system_prompt="You are brief.",
                         tools=[FunctionTool.from_defaults(lookup_order), *adapter.default_tools(**kwargs)])


def test_is_a_context_source() -> None:
    assert isinstance(LlamaIndexAdapter("bot"), ContextSource)


async def test_run_requires_auth() -> None:
    with pytest.raises(ValueError):
        await LlamaIndexAdapter("bot").run(object(), "hi", session_id="ses-1")


async def test_agent_turn_is_ingested_with_tool_traces(mock_async_clients) -> None:
    adapter = LlamaIndexAdapter("bot", context_mode="manual")
    llm = scripted(call("lookup_order", {"order_id": "A1"}), final("Order A1 shipped."))

    output = await adapter.run(_agent(llm, adapter), "Where is A1?", session_id="ses-1",
                               auth=ctx_auth("alice", aid="bot"))
    await adapter.close()

    assert str(output) == "Order A1 shipped."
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
    adapter = LlamaIndexAdapter("bot")
    llm = scripted(call("recall_customer_context", {"topic": "tier"}), final("You're Gold tier."),
                   final("Anything else?"))
    agent = _agent(llm, adapter)
    memory = ChatMemoryBuffer.from_defaults()

    await adapter.run(agent, "What tier am I?", session_id="ses-1", auth=ctx_auth("alice", aid="bot"),
                      memory=memory)
    await adapter.run(agent, "Thanks", session_id="ses-1", auth=ctx_auth("alice", aid="bot"), memory=memory)
    await adapter.close()

    for seen in llm.seen:
        system = system_text(seen)
        assert system.count("Gold tier") == 1
        assert "[Available context packs]" in system
        assert seen[0].content == "You are brief."  # the agent's own prompt stays first
    # The second turn saw the first in its history; the context never lands in memory.
    assert [m.content for m in llm.seen[-1] if m.role == "user"] == ["What tier am I?", "Thanks"]
    assert all(m.role != "system" for m in memory.get_all())
    retrieval = mock_async_clients["retrieval"]
    # The tool read is alice's conversation, though the tool was built unbound.
    assert retrieval.get_context.await_args_list[-1].args[:2] == ("ses-1", "alice")
    tool_result = next(e for e in _entries(mock_async_clients) if e["type"] == "tool_result")
    assert json.loads(tool_result["variable"]["OutputValueText"]) == CONTEXT
    second = mock_async_clients["ingestion"].add_entries.await_args_list[-1].args[2]
    assert [(e["type"], e.get("content")) for e in second] == [
        ("user_message", "Thanks"), ("agent_response", "Anything else?"),
    ]


async def test_concurrent_runs_keep_their_users_apart(mock_async_clients) -> None:
    adapter = LlamaIndexAdapter("bot", context_mode="manual")

    async def turn(user: str) -> None:
        llm = scripted(call("recall_customer_context", {}), final(f"Hi {user}."))
        await adapter.run(_agent(llm, adapter), f"I am {user}", session_id=f"ses-{user}",
                          auth=ctx_auth(user, aid="bot"))

    await asyncio.gather(turn("alice"), turn("bob"))
    await adapter.close()

    reads = {c.args[:2] for c in mock_async_clients["retrieval"].get_context.await_args_list}
    assert reads == {("ses-alice", "alice"), ("ses-bob", "bob")}
    posts = [c.args for c in mock_async_clients["ingestion"].add_entries.await_args_list]
    by_session = {args[0]: [e["participantId"] for e in args[2] if e["type"] == "user_message"]
                  for args in posts}
    assert by_session == {"ses-alice": ["alice"], "ses-bob": ["bob"]}


async def test_agent_workflow_handoff_gets_context_on_every_agent(mock_async_clients) -> None:
    mock_async_clients["retrieval"].get_context.return_value = CONTEXT
    adapter = LlamaIndexAdapter("bot")
    triage_llm = scripted(call("handoff", {"to_agent": "orders", "reason": "order question"}))
    orders_llm = scripted(call("lookup_order", {"order_id": "B2"}, "call-2"), final("B2 shipped."))
    triage = FunctionAgent(name="triage", description="Routes questions.", llm=triage_llm,
                           can_handoff_to=["orders"], tools=adapter.default_tools())
    orders = FunctionAgent(name="orders", description="Answers order questions.", llm=orders_llm,
                           tools=[FunctionTool.from_defaults(lookup_order), *adapter.default_tools()])
    workflow = AgentWorkflow(agents=[triage, orders], root_agent="triage")

    output = await adapter.run(workflow, "Where is B2?", session_id="ses-2", auth=ctx_auth("carol", aid="bot"))
    await adapter.close()

    assert str(output) == "B2 shipped."
    assert all("Gold tier" in system_text(seen) for seen in [*triage_llm.seen, *orders_llm.seen])
    assert [(e["type"], e.get("variable", {}).get("Name")) for e in _entries(mock_async_clients)] == [
        ("user_message", None), ("tool_call", "handoff"), ("tool_result", "handoff"),
        ("tool_call", "lookup_order"), ("tool_result", "lookup_order"), ("agent_response", None),
    ]


async def test_on_event_streams_and_a_resumed_context_keeps_its_memory(mock_async_clients) -> None:
    adapter = LlamaIndexAdapter("bot", context_mode="manual")
    llm = scripted(call("lookup_order", {"order_id": "C3"}), final("C3 shipped."), final("Yes."))
    agent = _agent(llm, adapter)
    ctx = Context(agent)
    events: list[object] = []

    async def collect(event: object) -> None:
        events.append(event)

    await adapter.run(agent, "Where is C3?", session_id="ses-3", auth=ctx_auth("d", aid="bot"), ctx=ctx,
                      on_event=collect)
    await adapter.run(agent, "Sure?", session_id="ses-3", auth=ctx_auth("d", aid="bot"), ctx=ctx)
    await adapter.close()

    assert any(isinstance(e, ToolCallResult) for e in events)
    assert any(isinstance(e, AgentStream) for e in events)
    assert [m.content for m in llm.seen[-1] if m.role == "user"] == ["Where is C3?", "Sure?"]
    assert type(await ctx.store.get("memory")) is ChatMemoryBuffer  # the plain memory, after the run


async def test_seeding_and_ingest_failures_never_fail_the_run(mock_async_clients) -> None:
    mock_async_clients["retrieval"].get_context_pack_list = AsyncMock(side_effect=RuntimeError("down"))
    mock_async_clients["ingestion"].add_entries = AsyncMock(side_effect=RuntimeError("down"))
    adapter = LlamaIndexAdapter("bot", context_mode="manual")

    output = await adapter.run(_agent(scripted(final("Still here.")), adapter), "Hello", session_id="ses-4",
                               auth=ctx_auth("e", aid="bot"))
    await adapter.close()

    assert str(output) == "Still here."


async def test_unbound_tool_outside_run_is_not_ready() -> None:
    recall, pack = LlamaIndexAdapter("bot").default_tools()
    ctx = Context(FunctionAgent(llm=scripted(), tools=[]))
    assert json.loads((await recall.acall(ctx=ctx, topic="x")).content)["status"] == "not_ready"
    assert json.loads((await pack.acall(ctx=ctx, context_pack_id="P")).content)["status"] == "not_ready"


def test_tool_schemas_match_the_official_tools() -> None:
    recall, pack = LlamaIndexAdapter("bot").default_tools()
    assert recall.metadata.name == "recall_customer_context"
    assert pack.metadata.name == "get_context_pack"
    schema = pack.metadata.get_parameters_dict()
    assert set(schema["properties"]) == {"context_pack_id", "params", "context_pack_version"}
    assert schema["required"] == ["context_pack_id"]
    assert all(p.get("description") for p in schema["properties"].values())


async def test_push_posts_one_exchange(mock_async_clients) -> None:
    adapter = LlamaIndexAdapter("bot", context_mode="manual")
    await adapter.push("ses-5", "Hi", "Hello.", auth=ctx_auth("f", aid="bot"), interaction_id="t1")
    await adapter.close()
    assert [(e["type"], e["content"], e["interactionId"]) for e in _entries(mock_async_clients)] == [
        ("user_message", "Hi", "t1"), ("agent_response", "Hello.", "t1"),
    ]


async def test_react_agent_turn_is_ingested_without_its_reasoning(mock_async_clients) -> None:
    from llama_index.core.agent.workflow import ReActAgent

    adapter = LlamaIndexAdapter("bot", context_mode="manual")
    llm = scripted(
        final('Thought: I need the order.\nAction: lookup_order\nAction Input: {"order_id": "D4"}'),
        final("Thought: I can answer without using any more tools.\nAnswer: D4 shipped."),
    )
    agent = ReActAgent(llm=llm, tools=[FunctionTool.from_defaults(lookup_order), *adapter.default_tools()])

    output = await adapter.run(agent, "Where is D4?", session_id="ses-6", auth=ctx_auth("g", aid="bot"))
    await adapter.close()

    assert str(output) == "D4 shipped."
    assert [(e["type"], e.get("content")) for e in _entries(mock_async_clients)] == [
        ("user_message", "Where is D4?"), ("tool_call", None), ("tool_result", None),
        ("agent_response", "D4 shipped."),
    ]
    assert "[Available context packs]" in system_text(llm.seen[0])


async def test_memory_blocks_come_before_the_context(mock_async_clients) -> None:
    from llama_index.core.memory import Memory, StaticMemoryBlock

    mock_async_clients["retrieval"].get_context.return_value = CONTEXT
    adapter = LlamaIndexAdapter("bot")
    llm = scripted(final("Hi."))
    memory = Memory.from_defaults(session_id="ses-7", memory_blocks=[
        StaticMemoryBlock(name="house_rules", static_content="Always be polite.")])

    await adapter.run(_agent(llm, adapter), "Hello", session_id="ses-7", auth=ctx_auth("h", aid="bot"),
                      memory=memory)
    await adapter.close()

    system = system_text(llm.seen[0])
    assert system.index("You are brief.") < system.index("Always be polite.") < system.index("Gold tier")
    assert [m.role for m in await memory.aget_all()] == ["user", "assistant"]


async def test_a_return_direct_tool_is_ingested(mock_async_clients) -> None:
    adapter = LlamaIndexAdapter("bot", context_mode="manual")
    direct = FunctionTool.from_defaults(lookup_order, return_direct=True)
    agent = FunctionAgent(llm=scripted(call("lookup_order", {"order_id": "E5"})), tools=[direct])

    await adapter.run(agent, "Where is E5?", session_id="ses-8", auth=ctx_auth("i", aid="bot"))
    await adapter.close()

    assert [e["type"] for e in _entries(mock_async_clients)] == [
        "user_message", "tool_call", "tool_result", "agent_response"]


async def test_a_failing_on_event_cancels_the_run_and_restores_the_memory(mock_async_clients) -> None:
    adapter = LlamaIndexAdapter("bot", context_mode="manual")
    agent = _agent(scripted(call("lookup_order", {"order_id": "F6"}), final("F6 shipped.")), adapter)
    ctx = Context(agent)
    memory = ChatMemoryBuffer.from_defaults()

    def hang_up(event: object) -> None:
        raise ConnectionError("client went away")

    with pytest.raises(ConnectionError):
        await adapter.run(agent, "Where is F6?", session_id="ses-9", auth=ctx_auth("j", aid="bot"), ctx=ctx,
                          memory=memory, on_event=hang_up)
    await adapter.close()

    assert await ctx.store.get("memory") is memory
    mock_async_clients["ingestion"].add_entries.assert_not_awaited()


async def test_bound_tools_without_a_session_leave_it_to_the_fallback(mock_async_clients) -> None:
    adapter = LlamaIndexAdapter("bot", context_mode="manual")
    adapter._beacon.get_context = AsyncMock(return_value=CONTEXT)
    recall, _ = adapter.default_tools(auth=ctx_auth("k", aid="bot"))

    await recall.acall(topic="")
    await adapter.close()

    # None, not "": the Beacon side falls back to the owner's latest conversation only on None.
    assert adapter._beacon.get_context.await_args.args[0] is None
