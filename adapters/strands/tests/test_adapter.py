# Copyright (c) 2026, Salesforce, Inc.,
# All rights reserved.
# For full license text, see the LICENSE.txt file

"""StrandsAdapter: real Strands agents on a scripted model, Beacon clients mocked."""
from __future__ import annotations

import json
from unittest.mock import AsyncMock

import pytest
from agentic_context_strands import StrandsAdapter
from strands import Agent, tool

from agentic_context import ContextSource

from ._auth import ctx_auth
from ._model import ScriptedModel, reasoning, text, tool_use

CONTEXT = {"userContext": [{"sourceType": "ProfileFact", "entry": "Gold tier"}]}


def _entries(mocks) -> list[dict]:
    return [e for call in mocks["ingestion"].add_entries.await_args_list for e in call.args[2]]


@tool
def lookup_order(order_id: str) -> dict:
    """Look up an order.

    Args:
        order_id: The order id.
    """
    return {"order_id": order_id, "status": "shipped"}


def _agent(model: ScriptedModel, plugin, system_prompt="Be brief.") -> Agent:
    return Agent(model=model, system_prompt=system_prompt, tools=[lookup_order], plugins=[plugin],
                 callback_handler=None)


def test_is_a_context_source() -> None:
    assert isinstance(StrandsAdapter("bot"), ContextSource)


def test_requires_auth() -> None:
    with pytest.raises(ValueError):
        StrandsAdapter("bot").plugin("ses-1")


async def test_plugin_ingests_one_invocation_with_tool_traces(mock_async_clients) -> None:
    adapter = StrandsAdapter("bot", context_mode="manual")
    auth = ctx_auth("alice", aid="bot")
    model = ScriptedModel(
        [reasoning("Check the order."), tool_use("call_1", "lookup_order", {"order_id": "A1"})],
        [text("Order A1 shipped.")],
    )
    agent = _agent(model, adapter.plugin("ses-1", auth=auth))

    result = await agent.invoke_async("Where is A1?")
    await adapter.close()

    assert str(result).strip() == "Order A1 shipped."
    assert mock_async_clients["ingestion"].add_entries.await_count == 1
    entries = _entries(mock_async_clients)
    assert [(e["type"], e["participantId"]) for e in entries] == [
        ("user_message", "alice"),
        ("agent_reasoning", "bot"),
        ("tool_call", "bot"),
        ("tool_result", "bot"),
        ("agent_response", "bot"),
    ]
    assert entries[0]["content"] == "Where is A1?"
    assert entries[2]["variable"] == {"Name": "lookup_order", "InputValueText": '{"order_id":"A1"}'}
    assert json.loads(entries[3]["variable"]["OutputValueText"]) == {"order_id": "A1", "status": "shipped"}
    assert entries[4]["content"] == "Order A1 shipped."
    assert len({e["interactionId"] for e in entries}) == 1
    # Ids follow the messages' tracking ids, so a re-read maps the same way.
    snapshot = adapter.snapshot("ses-1", agent.messages, owner_id="alice")
    user, answer = agent.messages[0]["tracking_id"], agent.messages[1]["tracking_id"]
    assert [r.event_id for r in snapshot][:3] == [user, f"{answer}-0", "call_1"]


async def test_context_is_added_per_invocation_and_the_prompt_restored(mock_async_clients) -> None:
    mock_async_clients["retrieval"].get_context.return_value = CONTEXT
    adapter = StrandsAdapter("bot")
    auth = ctx_auth("alice", aid="bot")
    model = ScriptedModel(
        [tool_use("c1", "recall_customer_context", {"topic": "tier"})],
        [text("You're Gold tier.")],
        [text("Anything else?")],
    )
    agent = _agent(model, adapter.plugin("ses-1", auth=auth))

    await agent.invoke_async("What tier am I?")
    assert agent.system_prompt == "Be brief."
    await agent.invoke_async("Thanks")
    await adapter.close()

    assert all(set(call["tools"]) == {"lookup_order", "recall_customer_context", "get_context_pack"}
               for call in model.calls)
    for call in model.calls:
        assert call["system_prompt"].startswith("Be brief.")
        assert call["system_prompt"].count("Gold tier") == 1
        assert "[Available context packs]" in call["system_prompt"]
    assert agent.system_prompt == "Be brief."
    # One FAST read seeds the conversation; one more is the tool call.
    assert mock_async_clients["retrieval"].get_context.await_count == 2
    tool_result = next(e for e in _entries(mock_async_clients) if e["type"] == "tool_result")
    assert json.loads(tool_result["variable"]["OutputValueText"]) == CONTEXT
    second = mock_async_clients["ingestion"].add_entries.await_args_list[1].args[2]
    assert [(e["type"], e.get("content")) for e in second] == [
        ("user_message", "Thanks"), ("agent_response", "Anything else?"),
    ]


async def test_prompt_blocks_keep_their_cache_points(mock_async_clients) -> None:
    mock_async_clients["retrieval"].get_context.return_value = CONTEXT
    adapter = StrandsAdapter("bot")
    blocks = [{"text": "Be brief."}, {"cachePoint": {"type": "default"}}]
    model = ScriptedModel([text("Hi.")])
    agent = _agent(model, adapter.plugin("ses-2", auth=ctx_auth("bob", aid="bot")), system_prompt=blocks)

    await agent.invoke_async("Hello")
    await adapter.close()

    sent = model.calls[0]["system_prompt_content"]
    assert sent[:2] == blocks
    assert "Gold tier" in sent[2]["text"]
    assert agent.system_prompt_content == blocks


async def test_context_pack_tool_can_be_left_out(mock_async_clients) -> None:
    mock_async_clients["retrieval"].get_context_pack_list = AsyncMock(return_value={"contextPacks": []})
    adapter = StrandsAdapter("bot", context_mode="manual")
    model = ScriptedModel([text("Hi.")])
    agent = _agent(model, adapter.plugin("ses-3", auth=ctx_auth("c", aid="bot"), context_pack_tool=False))

    await agent.invoke_async("Hello")
    await adapter.close()

    assert set(model.calls[0]["tools"]) == {"lookup_order", "recall_customer_context"}
    assert model.calls[0]["system_prompt"] == "Be brief."
    mock_async_clients["retrieval"].get_context_pack_list.assert_not_awaited()


async def test_seeding_failure_never_fails_the_invocation(mock_async_clients) -> None:
    mock_async_clients["retrieval"].get_context_pack_list = AsyncMock(side_effect=RuntimeError("down"))
    mock_async_clients["ingestion"].add_entries = AsyncMock(side_effect=RuntimeError("down"))
    adapter = StrandsAdapter("bot", context_mode="manual")
    model = ScriptedModel([text("Still here.")])
    agent = _agent(model, adapter.plugin("ses-4", auth=ctx_auth("d", aid="bot")))

    result = await agent.invoke_async("Hello")
    await adapter.close()

    assert str(result).strip() == "Still here."
    assert agent.system_prompt == "Be brief."


def test_tool_specs_match_the_official_tools() -> None:
    adapter = StrandsAdapter("bot")
    auth = ctx_auth("e", aid="bot")
    recall, pack = (t.tool_spec for t in adapter.default_tools("ses-5", auth=auth))
    assert recall["name"] == "recall_customer_context"
    assert recall["inputSchema"]["json"]["properties"]["topic"]["type"] == "string"
    assert pack["name"] == "get_context_pack"
    props = pack["inputSchema"]["json"]["properties"]
    assert set(props) == {"context_pack_id", "params", "context_pack_version"}
    assert pack["inputSchema"]["json"]["required"] == ["context_pack_id"]
    assert all(p.get("description") for p in props.values())


async def test_stored_messages_push_as_one_turn(mock_async_clients) -> None:
    adapter = StrandsAdapter("bot", context_mode="manual")
    messages = [
        {"role": "user", "content": [{"text": "Hi"}, {"image": {"format": "png", "source": {"bytes": b""}}}]},
        {"role": "assistant", "content": [{"toolUse": {"toolUseId": "t1", "name": "lookup_order",
                                                        "input": {"order_id": "A1"}}}]},
        {"role": "user", "content": [{"toolResult": {"toolUseId": "t1", "status": "success",
                                                      "content": [{"json": {"ok": True}}, {"text": "done"}]}}]},
        {"role": "assistant", "content": [{"text": "Shipped."}]},
    ]
    await adapter.push("ses-6", messages, auth=ctx_auth("f", aid="bot"))
    await adapter.close()

    entries = _entries(mock_async_clients)
    assert [e["type"] for e in entries] == ["user_message", "tool_call", "tool_result", "agent_response"]
    assert entries[2]["variable"]["OutputValueText"] == '{"ok":true}\ndone'


async def test_recall_is_not_ready_after_release(mock_async_clients) -> None:
    adapter = StrandsAdapter("bot", context_mode="manual")
    auth = ctx_auth("g", aid="bot")
    recall = adapter.make_context_retrieval_tool("ses-7", auth=auth)
    assert json.loads(await recall(topic="x"))["userContext"]
    await adapter.release(auth)
    assert json.loads(await recall(topic="x"))["status"] == "not_ready"
    await adapter.close()
