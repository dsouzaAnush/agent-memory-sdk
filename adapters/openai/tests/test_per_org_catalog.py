# Copyright (c) 2026, Salesforce, Inc.,
# All rights reserved.
# For full license text, see the LICENSE.txt file

"""The context-pack catalog is kept per org (keyed on the connection's server
address), and the provider's catalog and instruction reads run in parallel."""
from __future__ import annotations

import asyncio
import importlib.util
import json
import time
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

import pytest

from agentic_context_openai import OpenAIAdapter

from ._auth import ctx_auth

needs_sdk = pytest.mark.skipif(
    importlib.util.find_spec("agents") is None, reason="openai-agents not installed",
)

ORG_A = "https://org-a.example.com"
ORG_B = "https://org-b.example.com"


def _packs(*ids: str) -> dict:
    return {"contextPacks": [
        {"contextPackId": i, "description": i, "dataNeeds": [], "version": 1} for i in ids
    ]}


def _conn(base_url, *ids: str, instruction: str = "INSTR") -> SimpleNamespace:
    retrieval = MagicMock()
    retrieval.base_url = base_url
    retrieval.get_context_pack_list = AsyncMock(return_value=_packs(*ids))
    retrieval.get_system_prompt = AsyncMock(return_value=instruction)
    retrieval.get_context_pack = AsyncMock(return_value={"contextPackPayload": {}})
    return SimpleNamespace(retrieval=retrieval, owner_type="individual")


def _adapter(conns: dict[str, SimpleNamespace], **kw) -> OpenAIAdapter:
    """An adapter whose ``_resolve`` returns the connection for the session."""
    adapter = OpenAIAdapter(agent_id="agent-1", context_mode="manual", **kw)

    async def resolve(session_id, owner_id, auth, **_):
        return session_id, "u@test", conns[session_id]

    adapter._resolve = resolve  # type: ignore[method-assign]
    return adapter


async def _turn(adapter, session_id, base="BASE") -> str:
    provider = adapter.instructions_provider(base, session_id, auth=ctx_auth("u@test"))
    return await provider(None, None)


async def test_catalog_key_is_the_connection_address() -> None:
    adapter = OpenAIAdapter(agent_id="agent-1")
    a1, a2, b = _conn(ORG_A), _conn(ORG_A), _conn(ORG_B)
    assert adapter._catalog_for(a1) is adapter._catalog_for(a2)
    assert adapter._catalog_for(a1) is not adapter._catalog_for(b)
    # No connection / no str address share the "" key.
    assert adapter._catalog_for(None) is adapter._catalog_for(SimpleNamespace(retrieval=MagicMock()))
    assert set(adapter._catalogs) == {ORG_A, ORG_B, ""}


async def test_fetch_for_one_org_leaves_the_other_untouched() -> None:
    conns = {"sa": _conn(ORG_A, "PackA"), "sb": _conn(ORG_B, "PackB")}
    adapter = _adapter(conns)
    out_a = await _turn(adapter, "sa")
    assert "PackA" in out_a and "PackB" not in out_a
    assert adapter._catalog_for(conns["sb"]).allowed_ids == set()  # B not fetched yet
    out_b = await _turn(adapter, "sb")
    assert "PackB" in out_b and "PackA" not in out_b
    assert adapter._catalog_for(conns["sa"]).allowed_ids == {"PackA"}
    assert adapter._catalog_for(conns["sb"]).allowed_ids == {"PackB"}


async def test_same_org_users_share_one_catalog() -> None:
    conns = {"s1": _conn(ORG_A, "PackA"), "s2": _conn(ORG_A, "PackA")}
    adapter = _adapter(conns)
    await _turn(adapter, "s1")
    await _turn(adapter, "s2")
    assert len(adapter._catalogs) == 1
    assert adapter._catalog_for(conns["s2"]).allowed_ids == {"PackA"}


async def test_ttl_is_per_org() -> None:
    conns = {"sa": _conn(ORG_A, "PackA"), "sb": _conn(ORG_B, "PackB")}
    adapter = _adapter(conns, context_pack_catalog_ttl_s=900.0)
    await _turn(adapter, "sa")
    await _turn(adapter, "sb")
    adapter._catalog_for(conns["sa"]).fetched_at -= 1000
    await _turn(adapter, "sa")
    await _turn(adapter, "sb")
    assert conns["sa"].retrieval.get_context_pack_list.await_count == 2
    assert conns["sb"].retrieval.get_context_pack_list.await_count == 1


@needs_sdk
async def test_tool_before_the_org_catalog_loads_is_not_ready() -> None:
    """No catalog has loaded for the caller's org and no ids are pinned: the
    tool says retrieval isn't ready, not that a real pack is invalid."""
    from agents.tool_context import ToolContext

    conns = {"sa": _conn(ORG_A, "PackA"), "sb": _conn(ORG_B, "PackB")}
    conns["sb"].retrieval.get_context_pack_list = AsyncMock(side_effect=RuntimeError("down"))
    adapter = _adapter(conns)
    await _turn(adapter, "sa")
    await _turn(adapter, "sb")  # org B fails to load

    async def call(sid, pack):
        tool = adapter.make_get_context_pack_tool([], session_id=sid, auth=ctx_auth("u@test"))
        ctx = ToolContext(context=None, tool_name=tool.name, tool_call_id="c", tool_arguments={})
        raw = await tool.on_invoke_tool(ctx, json.dumps({"context_pack_id": pack, "params": ""}))
        return json.loads(raw)

    assert (await call("sb", "PackB"))["status"] == "not_ready"
    conns["sb"].retrieval.get_context_pack.assert_not_awaited()
    assert (await call("sa", "Nope"))["status"] == "invalid_pack"  # loaded org


@needs_sdk
async def test_pinned_ids_still_answer_before_the_catalog_loads() -> None:
    from agents.tool_context import ToolContext

    conn = _conn(ORG_A, "PackA")
    conn.retrieval.get_context_pack_list = AsyncMock(side_effect=RuntimeError("down"))
    adapter = _adapter({"s": conn})
    tool = adapter.make_get_context_pack_tool(["P1"], session_id="s", auth=ctx_auth("u@test"))
    await _turn(adapter, "s")
    ctx = ToolContext(context=None, tool_name=tool.name, tool_call_id="c", tool_arguments={})
    raw = await tool.on_invoke_tool(ctx, json.dumps({"context_pack_id": "Other", "params": ""}))
    assert json.loads(raw)["status"] == "invalid_pack"  # pinned ids are the allow-list


@needs_sdk
async def test_tool_checks_the_callers_org_catalog() -> None:
    from agents.tool_context import ToolContext

    conns = {"sa": _conn(ORG_A, "PackA"), "sb": _conn(ORG_B, "PackB")}
    adapter = _adapter(conns)
    await _turn(adapter, "sa")
    await _turn(adapter, "sb")

    async def call(sid, pack):
        tool = adapter.make_get_context_pack_tool([], session_id=sid, auth=ctx_auth("u@test"))
        ctx = ToolContext(context=None, tool_name=tool.name, tool_call_id="c", tool_arguments={})
        raw = await tool.on_invoke_tool(ctx, json.dumps({"context_pack_id": pack, "params": ""}))
        return json.loads(raw)

    assert (await call("sb", "PackB"))["status"] == "ok"
    assert (await call("sb", "PackA"))["status"] == "invalid_pack"
    assert (await call("sa", "PackA"))["status"] == "ok"
    assert (await call("sa", "PackB"))["status"] == "invalid_pack"


async def test_catalogs_are_bounded_lru() -> None:
    adapter = OpenAIAdapter(agent_id="agent-1")
    adapter._MAX_CATALOGS = 3
    first = adapter._catalog_for(_conn("https://o0"))
    for i in range(1, 3):
        adapter._catalog_for(_conn(f"https://o{i}"))
    adapter._catalog_for(_conn("https://o0"))  # touch o0: most recent
    adapter._catalog_for(_conn("https://o3"))  # evicts o1, the least recent
    assert list(adapter._catalogs) == ["https://o2", "https://o0", "https://o3"]
    assert adapter._catalog_for(_conn("https://o0")) is first


async def _pin(adapter, conns, sid="s") -> None:
    for conn in conns:
        await adapter._catalog_for(conn).prompt.get(sid, conn.retrieval)


async def test_end_session_forgets_pins_in_every_org(mock_async_clients) -> None:
    adapter = OpenAIAdapter(agent_id="agent-1", context_mode="manual")
    conns = [_conn(ORG_A), _conn(ORG_B)]
    await _pin(adapter, conns)
    assert all("s" in adapter._catalog_for(c).prompt._by_session for c in conns)
    await adapter.end_session("s")
    assert all("s" not in adapter._catalog_for(c).prompt._by_session for c in conns)
    await adapter.close()


async def test_close_clears_pins_in_every_org(mock_async_clients) -> None:
    adapter = OpenAIAdapter(agent_id="agent-1", context_mode="manual")
    conns = [_conn(ORG_A), _conn(ORG_B)]
    await _pin(adapter, conns)
    await adapter.close()
    assert all(not adapter._catalog_for(c).prompt._by_session for c in conns)


# ─── Parallel reads ───────────────────────────────────────────────

def _slow(conn, delay=0.4) -> None:
    async def packs(**_):
        await asyncio.sleep(delay)
        return _packs("PackA")

    async def prompt(_t):
        await asyncio.sleep(delay)
        return "INSTR"

    conn.retrieval.get_context_pack_list = packs
    conn.retrieval.get_system_prompt = prompt


async def test_first_turn_reads_overlap() -> None:
    conn = _conn(ORG_A)
    _slow(conn)
    adapter = _adapter({"s": conn})
    t0 = time.monotonic()
    out = await _turn(adapter, "s")
    assert time.monotonic() - t0 < 0.7
    assert out.split("\n\n")[:2] == ["BASE", "INSTR"]
    assert "PackA" in out


async def test_refresh_overlaps_when_the_catalog_already_lists_packs() -> None:
    conn = _conn(ORG_A, "PackA")
    adapter = _adapter({"s": conn}, context_pack_catalog_ttl_s=900.0)
    await _turn(adapter, "s")
    adapter._catalog_for(conn).fetched_at -= 1000
    adapter._catalog_for(conn).prompt.clear()  # so the instruction is read again
    _slow(conn)
    t0 = time.monotonic()
    await _turn(adapter, "s")
    assert time.monotonic() - t0 < 0.7


async def test_packs_appearing_in_a_fresh_catalog_still_fetch_the_instruction() -> None:
    # The server has listed no packs yet, then lists some on the refresh.
    conn = _conn(ORG_A)
    adapter = _adapter({"s": conn}, context_pack_catalog_ttl_s=900.0)
    adapter._catalog_for(conn).loaded = True  # earlier fetches were conclusive
    out = await _turn(adapter, "s")
    assert "INSTR" not in out  # no packs, no instruction
    conn.retrieval.get_context_pack_list = AsyncMock(return_value=_packs("PackA"))
    adapter._catalog_for(conn).fetched_at -= 1000
    out = await _turn(adapter, "s")
    assert out.split("\n\n")[:2] == ["BASE", "INSTR"] and "PackA" in out


async def test_a_speculative_instruction_is_dropped_when_no_packs_are_listed() -> None:
    conn = _conn(ORG_A)  # catalog lists nothing
    adapter = _adapter({"s": conn})
    out = await _turn(adapter, "s")
    conn.retrieval.get_system_prompt.assert_awaited()  # fetched alongside
    assert "INSTR" not in out


async def test_an_unhandled_read_error_fails_the_turn_after_the_other_read() -> None:
    # A malformed catalog makes the catalog read raise; the instruction read
    # still finishes before the turn fails.
    conn = _conn(ORG_A)
    conn.retrieval.get_context_pack_list = AsyncMock(
        return_value={"contextPacks": [{"noId": 1}]},
    )
    finished = []

    async def prompt(_t):
        await asyncio.sleep(0.2)
        finished.append(True)
        return "INSTR"

    conn.retrieval.get_system_prompt = prompt
    adapter = _adapter({"s": conn})
    with pytest.raises(KeyError):
        await _turn(adapter, "s")
    assert finished == [True]


async def test_cancelling_the_turn_cancels_both_reads() -> None:
    conn = _conn(ORG_A)
    cancelled = []

    async def slow(*_a, **_k):
        try:
            await asyncio.sleep(10)
        except asyncio.CancelledError:
            cancelled.append(True)
            raise

    conn.retrieval.get_context_pack_list = slow
    conn.retrieval.get_system_prompt = slow
    adapter = _adapter({"s": conn})
    task = asyncio.ensure_future(_turn(adapter, "s"))
    await asyncio.sleep(0.05)
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task
    assert cancelled == [True, True]


async def test_a_read_cancelled_from_inside_cancels_the_turn() -> None:
    conn = _conn(ORG_A, "PackA")
    conn.retrieval.get_system_prompt = AsyncMock(side_effect=asyncio.CancelledError)
    adapter = _adapter({"s": conn})
    with pytest.raises(asyncio.CancelledError):
        await _turn(adapter, "s")


async def test_an_org_with_no_packs_reads_the_instruction_only_until_it_loads() -> None:
    conns = {f"s{i}": _conn(ORG_A) for i in range(3)}  # same org, empty catalog
    adapter = _adapter(conns)
    for sid in conns:
        assert "INSTR" not in await _turn(adapter, sid)
    total = sum(c.retrieval.get_system_prompt.await_count for c in conns.values())
    assert total == 1  # only the first session, before the catalog loaded


async def test_an_evicted_org_is_refetched_on_its_next_turn() -> None:
    conns = {"sa": _conn(ORG_A, "PackA"), "sb": _conn(ORG_B, "PackB")}
    adapter = _adapter(conns)
    adapter._MAX_CATALOGS = 1
    await _turn(adapter, "sa")
    await _turn(adapter, "sb")  # evicts org A
    assert ORG_A not in adapter._catalogs
    out = await _turn(adapter, "sa")  # not the session's opening turn
    assert "PackA" in out
    assert conns["sa"].retrieval.get_context_pack_list.await_count == 2


async def test_a_failed_first_fetch_is_retried_after_the_retry_interval() -> None:
    conn = _conn(ORG_A, "PackA")
    conn.retrieval.get_context_pack_list = AsyncMock(side_effect=RuntimeError("down"))
    adapter = _adapter({"s": conn})
    await _turn(adapter, "s")
    await _turn(adapter, "s")  # too soon: no retry
    assert conn.retrieval.get_context_pack_list.await_count == 1
    conn.retrieval.get_context_pack_list = AsyncMock(return_value=_packs("PackA"))
    adapter._catalog_for(conn).fetched_at -= adapter._CATALOG_RETRY_S + 1
    out = await _turn(adapter, "s")
    assert "PackA" in out and adapter._catalog_for(conn).loaded
    await _turn(adapter, "s")  # loaded: no more retries
    assert conn.retrieval.get_context_pack_list.await_count == 1


# ─── Pinned ids seed every org catalog ────────────────────────────

@needs_sdk
async def test_pinned_ids_seed_existing_and_new_org_catalogs() -> None:
    adapter = OpenAIAdapter(agent_id="agent-1", context_mode="manual")
    existing = adapter._catalog_for(_conn(ORG_A))
    adapter.make_get_context_pack_tool(["P1"], session_id="s", auth=ctx_auth("u@test"))
    assert existing.allowed_ids == {"P1"}
    new = adapter._catalog_for(_conn(ORG_B))
    assert new.allowed_ids == {"P1"} and "P1" in new.block
