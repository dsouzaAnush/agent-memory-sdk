# Copyright (c) 2026, Salesforce, Inc.,
# All rights reserved.
# For full license text, see the LICENSE.txt file

"""The context-pack catalog is kept per org, and the pre-turn reads overlap.

One adapter serves users from several orgs; each org (its connection's server
address) has its own catalog and pinned instruction, so a fetch on org A's
connection never changes what org B's users see.
"""
from __future__ import annotations

import pytest

import asyncio
import time
from typing import Any
from unittest.mock import AsyncMock

from agentic_context import IngestionError

from agentic_context_langgraph import LangGraphAdapter

from ._auth import as_owner
from .conftest import _build_graph, tool_config, use_mock_connection

A_PACK = {"contextPackId": "PackA", "description": "a"}
B_PACK = {"contextPackId": "PackB", "description": "b"}


def _client(base_url: str | None, packs: list[dict], prompt: str | None = None) -> AsyncMock:
    client = AsyncMock()
    if base_url is not None:
        client.base_url = base_url
    client.get_context_pack_list = AsyncMock(return_value={"contextPacks": packs})
    client.get_system_prompt = AsyncMock(return_value=prompt)
    client.get_context_pack = AsyncMock(return_value={"contextPackId": "x", "data": {}})
    return client


def _adapter(**kw: Any) -> LangGraphAdapter:
    return LangGraphAdapter(
        graph=_build_graph(), agent_id="bot", dataspace="default",
        context_mode="manual", **kw,
    )


def _connect(adapter: LangGraphAdapter, owner: str, client: AsyncMock) -> Any:
    return use_mock_connection(adapter, client, auth=as_owner(owner))


async def _load(
    adapter: LangGraphAdapter, conn: Any, session_id: str = "ses", *, is_open: bool = True,
) -> dict:
    """One turn's pre-graph reads on ``conn`` (the path stream() takes)."""
    return await adapter._pre_turn_reads(
        {"messages": []}, session_id, "owner", conn, is_open=is_open,
    )


async def _call_tool(adapter: LangGraphAdapter, owner: str, pack_id: str) -> dict:
    tool = adapter.make_get_context_pack_tool([])
    return await tool.ainvoke(
        {"context_pack_id": pack_id}, config=tool_config("ses", owner),
    )


async def test_two_orgs_get_separate_catalogs() -> None:
    adapter = _adapter()
    conn_a = _connect(adapter, "alice", _client("https://org-a.example.com", [A_PACK]))
    conn_b = _connect(adapter, "bob", _client("https://org-b.example.com", [B_PACK]))

    await _load(adapter, conn_a)
    cat_a, cat_b = adapter._catalog_for(conn_a), adapter._catalog_for(conn_b)
    assert cat_a is not cat_b
    assert cat_a.pack_ids == {"PackA"}
    assert cat_b.pack_ids == set() and not cat_b.loaded  # A's fetch left B alone

    await _load(adapter, conn_b)
    assert cat_b.pack_ids == {"PackB"} and cat_a.pack_ids == {"PackA"}

    # A refetch for org A (its pack disappears) does not touch org B.
    conn_a.retrieval.get_context_pack_list.return_value = {"contextPacks": []}
    await _load(adapter, conn_a)
    assert cat_a.pack_ids == set() and cat_a.removed_pack_ids == {"PackA"}
    assert cat_b.pack_ids == {"PackB"} and cat_b.removed_pack_ids == set()


async def test_injection_uses_the_callers_org_catalog() -> None:
    adapter = _adapter()
    conn_a = _connect(adapter, "alice", _client("https://org-a.example.com", [A_PACK]))
    conn_b = _connect(adapter, "bob", _client("https://org-b.example.com", [B_PACK]))
    out_a = await _load(adapter, conn_a)
    out_b = await _load(adapter, conn_b)
    assert "PackA" in out_a["messages"][0].content and "PackB" not in out_a["messages"][0].content
    assert "PackB" in out_b["messages"][0].content and "PackA" not in out_b["messages"][0].content


async def test_tool_checks_the_callers_org_packs() -> None:
    adapter = _adapter()
    conn_a = _connect(adapter, "alice", _client("https://org-a.example.com", [A_PACK]))
    conn_b = _connect(adapter, "bob", _client("https://org-b.example.com", [B_PACK]))
    await _load(adapter, conn_a)
    await _load(adapter, conn_b)  # B's fetch must not replace A's packs

    assert (await _call_tool(adapter, "alice", "PackA"))["status"] == "ok"
    assert (await _call_tool(adapter, "bob", "PackB"))["status"] == "ok"
    other = await _call_tool(adapter, "bob", "PackA")
    assert other["status"] == "invalid_pack" and other["valid_pack_ids"] == ["PackB"]

    # A pack the server reports gone is forgotten in the caller's org only.
    conn_b.retrieval.get_context_pack.side_effect = IngestionError(404, "gone")
    gone = await _call_tool(adapter, "bob", "PackB")
    assert gone["status"] == "pack_removed"
    assert adapter._catalog_for(conn_b).removed_pack_ids == {"PackB"}
    assert adapter._catalog_for(conn_a).removed_pack_ids == set()
    assert (await _call_tool(adapter, "alice", "PackA"))["status"] == "ok"


async def test_same_org_users_share_one_catalog() -> None:
    adapter = _adapter()
    conn_1 = _connect(adapter, "alice", _client("https://org-a.example.com", [A_PACK]))
    conn_2 = _connect(adapter, "carol", _client("https://org-a.example.com", [B_PACK]))
    assert adapter._catalog_for(conn_1) is adapter._catalog_for(conn_2)
    await _load(adapter, conn_1)
    assert adapter._catalog_for(conn_2).pack_ids == {"PackA"}
    assert (await _call_tool(adapter, "carol", "PackA"))["status"] == "ok"


async def test_no_url_connections_and_no_connection_share_the_blank_key() -> None:
    adapter = _adapter()
    conn_1 = _connect(adapter, "alice", _client(None, [A_PACK]))
    conn_2 = _connect(adapter, "bob", _client(None, [A_PACK]))
    assert adapter._catalog_for(conn_1) is adapter._catalog_for(conn_2)
    assert adapter._catalog_for(None) is adapter._catalog_for(conn_1)
    assert list(adapter._catalogs) == [""]


async def test_catalogs_are_bounded_least_recently_used() -> None:
    adapter = _adapter()
    adapter._MAX_CATALOGS = 2
    conns = [
        _connect(adapter, f"u{i}", _client(f"https://org-{i}.example.com", [A_PACK]))
        for i in range(3)
    ]
    first = adapter._catalog_for(conns[0])
    adapter._catalog_for(conns[1])
    adapter._catalog_for(conns[0])  # touch: org 1 is now the least recently used
    adapter._catalog_for(conns[2])
    assert list(adapter._catalogs) == ["https://org-0.example.com", "https://org-2.example.com"]
    assert adapter._catalog_for(conns[0]) is first


async def test_end_session_forgets_the_pin_in_every_org() -> None:
    adapter = _adapter()
    conn_a = _connect(adapter, "alice", _client("https://org-a.example.com", [A_PACK], "SERVER A"))
    conn_b = _connect(adapter, "bob", _client("https://org-b.example.com", [B_PACK], "SERVER B"))
    assert await adapter._context_pack_instruction("ses", conn_a) == "SERVER A"
    assert await adapter._context_pack_instruction("ses", conn_b) == "SERVER B"
    cat_a, cat_b = adapter._catalog_for(conn_a), adapter._catalog_for(conn_b)
    assert cat_a.prompt._pinned("ses") and cat_b.prompt._pinned("ses")

    await adapter.end_session("ses")
    assert cat_a.prompt._pinned("ses") is None and cat_b.prompt._pinned("ses") is None


async def test_close_clears_the_pins_in_every_org() -> None:
    adapter = _adapter()
    conn_a = _connect(adapter, "alice", _client("https://org-a.example.com", [A_PACK], "SERVER A"))
    conn_b = _connect(adapter, "bob", _client("https://org-b.example.com", [B_PACK], "SERVER B"))
    await adapter._context_pack_instruction("s1", conn_a)
    await adapter._context_pack_instruction("s2", conn_b)
    cat_a, cat_b = adapter._catalog_for(conn_a), adapter._catalog_for(conn_b)

    await adapter.close()
    assert cat_a.prompt._pinned("s1") is None and cat_b.prompt._pinned("s2") is None


# ── the pre-turn reads run at the same time ────────────────────────────────


def _slow(adapter: LangGraphAdapter, conn: Any, delay: float) -> None:
    async def memory(session_id, owner, conn):
        await asyncio.sleep(delay)
        return None

    async def fetch_list(conn):
        await asyncio.sleep(delay)
        return {"contextPacks": [A_PACK]}

    async def prompt(*a, **kw):
        await asyncio.sleep(delay)
        return "SERVER INSTRUCTION"

    adapter._fetch_context_message = memory  # type: ignore[method-assign]
    adapter._fetch_context_pack_list = fetch_list  # type: ignore[method-assign]
    conn.retrieval.get_system_prompt = prompt


async def test_pre_turn_reads_overlap() -> None:
    adapter = _adapter()
    conn = _connect(adapter, "alice", _client("https://org-a.example.com", [A_PACK]))
    _slow(adapter, conn, 0.4)

    start = time.monotonic()
    out = await adapter._pre_turn_reads(
        {"messages": []}, "ses", "alice", conn, is_open=True,
    )
    elapsed = time.monotonic() - start

    assert elapsed < 0.7, f"reads ran one after another ({elapsed:.2f}s)"
    content = out["messages"][0].content
    assert "SERVER INSTRUCTION" in content and "PackA" in content


async def test_packs_appearing_in_a_fresh_catalog_still_fetch_the_instruction() -> None:
    adapter = _adapter()
    client = _client("https://org-a.example.com", [], "SERVER INSTRUCTION")
    conn = _connect(adapter, "alice", client)
    first = await adapter._pre_turn_reads({"messages": []}, "s1", "alice", conn, is_open=True)
    assert "SERVER INSTRUCTION" not in first["messages"][0].content  # no packs: no instruction
    assert adapter._catalog_for(conn).loaded

    client.get_context_pack_list.return_value = {"contextPacks": [A_PACK]}
    out = await adapter._pre_turn_reads({"messages": []}, "s2", "alice", conn, is_open=True)
    content = out["messages"][0].content
    assert content.startswith("SERVER INSTRUCTION") and "PackA" in content


async def test_a_failing_read_does_not_cancel_the_others() -> None:
    """An error a read doesn't handle still fails the turn (as before), but
    only after the other reads have finished."""
    adapter = _adapter()
    conn = _connect(adapter, "alice", _client("https://org-a.example.com", [A_PACK]))

    async def boom(session_id, owner, conn):
        raise RuntimeError("memory down")

    async def slow_list(conn):
        await asyncio.sleep(0.05)
        return {"contextPacks": [A_PACK]}

    adapter._fetch_context_message = boom  # type: ignore[method-assign]
    adapter._fetch_context_pack_list = slow_list  # type: ignore[method-assign]
    with pytest.raises(RuntimeError, match="memory down"):
        await _load(adapter, conn)
    # Raised only once the slower catalog read had finished.
    assert adapter._catalog_for(conn).pack_ids == {"PackA"}


async def test_a_failing_catalog_read_leaves_the_other_reads_alone() -> None:
    adapter = _adapter()
    client = _client("https://org-a.example.com", [A_PACK], "SERVER INSTRUCTION")
    conn = _connect(adapter, "alice", client)
    client.get_context_pack_list.side_effect = RuntimeError("list down")
    out = await _load(adapter, conn)
    assert len(out["messages"]) == 1  # catalog stays empty: placeholder, no instruction


async def test_a_cancelled_read_cancels_the_turn() -> None:
    adapter = _adapter()
    conn = _connect(adapter, "alice", _client("https://org-a.example.com", [A_PACK]))

    async def cancelled(session_id, owner, conn):
        raise asyncio.CancelledError

    adapter._fetch_context_message = cancelled  # type: ignore[method-assign]
    with pytest.raises(asyncio.CancelledError):
        await _load(adapter, conn)


async def test_cancelling_the_turn_stops_the_reads() -> None:
    adapter = _adapter()
    conn = _connect(adapter, "alice", _client("https://org-a.example.com", [A_PACK]))
    _slow(adapter, conn, 10)
    task = asyncio.create_task(_load(adapter, conn))
    await asyncio.sleep(0.05)
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await asyncio.wait_for(task, 1)


async def test_tool_before_the_org_catalog_loads_is_not_ready() -> None:
    """No catalog has loaded for the caller's org and no ids are pinned: the
    tool says retrieval isn't ready, not that a real pack is invalid."""
    adapter = _adapter()
    conn_a = _connect(adapter, "alice", _client("https://org-a.example.com", [A_PACK]))
    conn_b = _connect(adapter, "bob", _client("https://org-b.example.com", [B_PACK]))
    await _load(adapter, conn_a)  # org B has not loaded
    result = await _call_tool(adapter, "bob", "PackB")
    assert result["status"] == "not_ready"
    conn_b.retrieval.get_context_pack.assert_not_awaited()
    assert (await _call_tool(adapter, "alice", "Nope"))["status"] == "invalid_pack"


async def test_pinned_ids_still_decide_before_the_catalog_loads() -> None:
    adapter = _adapter()
    _connect(adapter, "bob", _client("https://org-b.example.com", [B_PACK]))
    tool = adapter.make_get_context_pack_tool(["P1"])
    result = await tool.ainvoke({"context_pack_id": "Other"}, config=tool_config("ses", "bob"))
    assert result["status"] == "invalid_pack"


async def test_tool_with_no_connection_is_not_ready() -> None:
    adapter = _adapter()
    conn = _connect(adapter, "alice", _client("https://org-a.example.com", [A_PACK]))
    await _load(adapter, conn)
    # "mallory" has no connection: no org, so no catalog to check ids against.
    result = await _call_tool(adapter, "mallory", "PackZ")
    assert result["status"] == "not_ready"
    assert "" not in adapter._catalogs


async def test_an_evicted_org_reloads_its_catalog_on_the_next_turn() -> None:
    adapter = _adapter()  # no TTL: only a session's open, or a missing catalog, fetches
    adapter._MAX_CATALOGS = 1
    client_a = _client("https://org-a.example.com", [A_PACK])
    conn_a = _connect(adapter, "alice", client_a)
    conn_b = _connect(adapter, "bob", _client("https://org-b.example.com", [B_PACK]))
    await _load(adapter, conn_a)
    await _load(adapter, conn_b)  # org A's catalog is dropped
    assert "https://org-a.example.com" not in adapter._catalogs

    out = await _load(adapter, conn_a, is_open=False)  # a later turn, not an open
    assert client_a.get_context_pack_list.await_count == 2
    assert "PackA" in out["messages"][0].content
    assert (await _call_tool(adapter, "alice", "PackA"))["status"] == "ok"


async def test_a_failed_first_fetch_is_retried_after_the_retry_interval() -> None:
    adapter = _adapter()
    client = _client("https://org-a.example.com", [A_PACK])
    conn = _connect(adapter, "alice", client)
    client.get_context_pack_list.side_effect = [RuntimeError("down"), {"contextPacks": [A_PACK]}]
    await _load(adapter, conn)
    await _load(adapter, conn, is_open=False)  # within the retry interval: no fetch
    assert client.get_context_pack_list.await_count == 1

    adapter._catalog_for(conn).fetched_at -= adapter._CATALOG_RETRY_S
    await _load(adapter, conn, is_open=False)
    assert client.get_context_pack_list.await_count == 2
    assert adapter._catalog_for(conn).pack_ids == {"PackA"}
