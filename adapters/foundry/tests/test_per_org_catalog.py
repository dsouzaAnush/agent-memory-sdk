# Copyright (c) 2026, Salesforce, Inc.,
# All rights reserved.
# For full license text, see the LICENSE.txt file

"""The context-pack catalog is kept per org; the pre-turn reads overlap."""
from __future__ import annotations

import asyncio
import time
from typing import Any
from unittest.mock import AsyncMock

import pytest
from agent_framework import AgentSession, SessionContext

from agentic_context_foundry.adapter import FoundryAdapter

from ._auth import conn_of, ctx_auth

pytestmark = pytest.mark.usefixtures("offline_prompt")

ORG_A = "https://tse-a.example.com"
ORG_B = "https://tse-b.example.com"


def _payload(*pack_ids: str) -> dict:
    return {"contextPacks": [
        {"contextPackId": p, "description": "d", "dataNeeds": []} for p in pack_ids
    ]}


async def _org(adapter: FoundryAdapter, xid: str, url: str, *packs: str) -> tuple[Any, Any]:
    auth = ctx_auth(xid, base_url=url)
    conn = await conn_of(adapter, auth)
    conn.retrieval.base_url = url
    conn.retrieval.get_context_pack_list = AsyncMock(return_value=_payload(*packs))
    conn.retrieval.get_context_pack = AsyncMock(return_value={"x": 1})
    return auth, conn


async def _before_run(adapter: FoundryAdapter, sid: str, auth: Any) -> SessionContext:
    await adapter.bind_auth(sid, auth)
    provider = adapter.context_provider()
    session = AgentSession(session_id=sid)
    context = SessionContext(session_id=sid, input_messages=[])
    await provider.before_run(
        agent=None, session=session, context=context,
        state=session.state.setdefault(provider.source_id, {}),
    )
    return context


# ── per-org catalogs ──────────────────────────────────────────────────────


async def test_orgs_get_separate_catalogs() -> None:
    adapter = FoundryAdapter("bot")
    a, conn_a = await _org(adapter, "a@x.com", ORG_A, "PackA")
    b, conn_b = await _org(adapter, "b@x.com", ORG_B, "PackB")
    await adapter._maybe_inject_context_pack_list(conn_a, is_open=True)
    assert adapter._catalog_for(conn_a).pack_ids == {"PackA"}
    # A fetch for org A leaves org B untouched.
    assert adapter._catalog_for(conn_b).pack_ids == set()
    assert adapter._catalog_for(conn_b).fetched_at is None
    await adapter._maybe_inject_context_pack_list(conn_b, is_open=True)
    assert adapter._catalog_for(conn_a).pack_ids == {"PackA"}
    assert adapter._catalog_for(conn_b).pack_ids == {"PackB"}
    await adapter.close()


async def test_the_pack_tool_before_the_org_catalog_loads_is_not_ready() -> None:
    """No catalog has loaded for the caller's org and no ids are pinned: the
    tool says retrieval isn't ready, not that a real pack is invalid."""
    adapter = FoundryAdapter("bot")
    a, conn_a = await _org(adapter, "a@x.com", ORG_A, "PackA")
    b, conn_b = await _org(adapter, "b@x.com", ORG_B, "PackB")
    conn_b.retrieval.get_context_pack_list = AsyncMock(side_effect=RuntimeError("down"))
    await adapter._maybe_inject_context_pack_list(conn_a, is_open=True)
    await adapter._maybe_inject_context_pack_list(conn_b, is_open=True)  # fails
    out = await adapter.get_context_pack("PackB", session_id="sb", auth=b)
    assert out["status"] == "not_ready"
    conn_b.retrieval.get_context_pack.assert_not_awaited()
    # Pinned ids still decide, and a loaded org still rejects unknown ids.
    pinned = await adapter.get_context_pack(
        "Other", session_id="sb", auth=b, valid_pack_ids=["P1"],
    )
    assert pinned["status"] == "invalid_pack"
    assert (await adapter.get_context_pack("Nope", session_id="sa", auth=a))["status"] == "invalid_pack"
    await adapter.close()


async def test_the_pack_tool_checks_the_callers_org() -> None:
    adapter = FoundryAdapter("bot")
    a, conn_a = await _org(adapter, "a@x.com", ORG_A, "PackA")
    b, conn_b = await _org(adapter, "b@x.com", ORG_B, "PackB")
    await adapter._maybe_inject_context_pack_list(conn_a, is_open=True)
    await adapter._maybe_inject_context_pack_list(conn_b, is_open=True)

    ok = await adapter.get_context_pack("PackB", session_id="sb", auth=b)
    assert ok["status"] == "ok"
    other = await adapter.get_context_pack("PackA", session_id="sb", auth=b)
    assert other["status"] == "invalid_pack"
    assert other["valid_pack_ids"] == ["PackB"]
    assert (await adapter.get_context_pack("PackA", session_id="sa", auth=a))["status"] == "ok"

    # A pack the server reports gone is forgotten in the caller's org only.
    conn_b.retrieval.get_context_pack = AsyncMock(side_effect=_gone())
    assert (await adapter.get_context_pack("PackB", session_id="sb", auth=b))["status"] == "pack_removed"
    assert adapter._catalog_for(conn_b).removed == {"PackB"}
    assert adapter._catalog_for(conn_a).removed == set()
    await adapter.close()


def _gone() -> Exception:
    from agentic_context import IngestionError
    return IngestionError(404, "gone")


async def test_users_in_one_org_share_a_catalog() -> None:
    adapter = FoundryAdapter("bot")
    _, conn_1 = await _org(adapter, "u1@x.com", ORG_A, "PackA")
    _, conn_2 = await _org(adapter, "u2@x.com", ORG_A, "PackA")
    assert adapter._catalog_for(conn_1) is adapter._catalog_for(conn_2)
    await adapter._maybe_inject_context_pack_list(conn_1, is_open=True)
    assert adapter._catalog_for(conn_2).pack_ids == {"PackA"}
    # Not due for the second user: the org's copy is fresh.
    await adapter._maybe_inject_context_pack_list(conn_2, is_open=False)
    conn_2.retrieval.get_context_pack_list.assert_not_awaited()
    await adapter.close()


async def test_a_connection_without_a_url_uses_the_shared_key() -> None:
    adapter = FoundryAdapter("bot")
    assert adapter._catalog_for(None) is adapter._catalog_for(object())
    await adapter.close()


async def test_catalogs_are_bounded_lru() -> None:
    adapter = FoundryAdapter("bot")
    adapter._MAX_CATALOGS = 3

    class _Conn:
        def __init__(self, url: str) -> None:
            self.retrieval = type("R", (), {"base_url": url})()

    first = adapter._catalog_for(_Conn("https://1"))
    for n in (2, 3):
        adapter._catalog_for(_Conn(f"https://{n}"))
    adapter._catalog_for(_Conn("https://1"))  # touch: 2 is now the oldest
    adapter._catalog_for(_Conn("https://4"))
    assert len(adapter._catalogs) == 3
    assert "https://2" not in adapter._catalogs
    assert adapter._catalog_for(_Conn("https://1")) is first
    await adapter.close()


async def test_end_session_and_close_forget_pins_in_every_org() -> None:
    adapter = FoundryAdapter("bot")
    a, conn_a = await _org(adapter, "a@x.com", ORG_A, "PackA")
    b, conn_b = await _org(adapter, "b@x.com", ORG_B, "PackB")
    cat_a, cat_b = adapter._catalog_for(conn_a), adapter._catalog_for(conn_b)
    for cat in (cat_a, cat_b):
        cat.prompt._pin("s", "pinned")
        cat.prompt._pin("t", "pinned")
    adapter._forget_session("s")
    assert cat_a.prompt._pinned("s") is None and cat_b.prompt._pinned("s") is None
    assert cat_a.prompt._pinned("t") == "pinned" and cat_b.prompt._pinned("t") == "pinned"
    await adapter.close()
    assert cat_a.prompt._pinned("t") is None and cat_b.prompt._pinned("t") is None


# ── parallel pre-turn reads ───────────────────────────────────────────────

_DELAY = 0.4


async def test_pre_turn_reads_overlap() -> None:
    adapter = FoundryAdapter("bot")
    auth, conn = await _org(adapter, "a@x.com", ORG_A, "PackA")

    async def slow_context(*_a: Any, **_k: Any) -> dict:
        await asyncio.sleep(_DELAY)
        return {"userContext": []}

    async def slow_list(**_k: Any) -> dict:
        await asyncio.sleep(_DELAY)
        return _payload("PackA")

    adapter.get_context = slow_context  # type: ignore[method-assign]
    conn.retrieval.get_context_pack_list = slow_list
    start = time.monotonic()
    context = await _before_run(adapter, "s", auth)
    assert time.monotonic() - start < 0.7
    assert any("PackA" in text for text in context.instructions)
    await adapter.close()


async def test_an_unhandled_read_error_fails_the_turn_after_the_others_finish() -> None:
    """A read that raises still fails the turn, as when the reads ran one after
    another, but only once the slower reads have finished."""
    adapter = FoundryAdapter("bot")
    auth, conn = await _org(adapter, "a@x.com", ORG_A, "PackA")
    adapter.get_context = AsyncMock(side_effect=RuntimeError("memory down"))  # type: ignore[method-assign]
    finished: list[str] = []

    async def slow_list(**_: Any) -> dict:
        await asyncio.sleep(0.05)
        finished.append("catalog")
        return _payload("PackA")

    async def slow_prompt(*_: Any, **__: Any) -> str:
        await asyncio.sleep(0.05)
        finished.append("instruction")
        return "SERVER INSTR"

    conn.retrieval.get_context_pack_list = slow_list
    conn.retrieval.get_system_prompt = slow_prompt
    with pytest.raises(RuntimeError, match="memory down"):
        await _before_run(adapter, "s", auth)
    assert sorted(finished) == ["catalog", "instruction"]
    assert adapter._catalog_for(conn).pack_ids == {"PackA"}
    await adapter.close()


async def test_cancelling_the_turn_cancels_the_reads() -> None:
    adapter = FoundryAdapter("bot")
    auth, conn = await _org(adapter, "a@x.com", ORG_A, "PackA")
    adapter.get_context = AsyncMock(return_value=None)  # type: ignore[method-assign]
    started = asyncio.Event()

    async def hang(**_: Any) -> dict:
        started.set()
        await asyncio.Event().wait()
        return {}

    conn.retrieval.get_context_pack_list = hang
    turn = asyncio.create_task(_before_run(adapter, "s", auth))
    await asyncio.wait_for(started.wait(), 1)
    turn.cancel()
    with pytest.raises(asyncio.CancelledError):
        await asyncio.wait_for(turn, 1)
    await adapter.close()


async def test_an_evicted_org_catalog_is_refetched_on_the_next_turn() -> None:
    adapter = FoundryAdapter("bot")
    adapter._MAX_CATALOGS = 1  # type: ignore[misc]
    auth, conn = await _org(adapter, "a@x.com", ORG_A, "PackA")
    _, conn_b = await _org(adapter, "b@x.com", ORG_B, "PackB")
    adapter.get_context = AsyncMock(return_value=None)  # type: ignore[method-assign]
    await _before_run(adapter, "s", auth)
    adapter._catalog_for(conn_b)  # pushes org A out
    conn.retrieval.get_context_pack_list.reset_mock()

    context = await _before_run(adapter, "s", auth)  # same session: not an open
    conn.retrieval.get_context_pack_list.assert_awaited_once()
    assert adapter._catalog_for(conn).pack_ids == {"PackA"}
    assert any("PackA" in str(i) for i in context.instructions)
    await adapter.close()


async def test_a_failed_first_load_is_retried_after_the_interval_not_every_turn() -> None:
    adapter = FoundryAdapter("bot")
    auth, conn = await _org(adapter, "a@x.com", ORG_A, "PackA")
    adapter.get_context = AsyncMock(return_value=None)  # type: ignore[method-assign]
    conn.retrieval.get_context_pack_list = AsyncMock(side_effect=RuntimeError("down"))
    context = await _before_run(adapter, "s", auth)
    assert context.tools  # the catalog read's own failure doesn't fail the turn

    conn.retrieval.get_context_pack_list = AsyncMock(return_value=_payload("PackA"))
    await _before_run(adapter, "s", auth)
    conn.retrieval.get_context_pack_list.assert_not_awaited()  # inside the interval

    catalog = adapter._catalog_for(conn)
    catalog.fetched_at = time.monotonic() - adapter._CATALOG_RETRY_S - 1
    await _before_run(adapter, "s", auth)
    conn.retrieval.get_context_pack_list.assert_awaited_once()
    assert catalog.pack_ids == {"PackA"}
    await adapter.close()


async def test_packs_appearing_in_a_fresh_catalog_still_fetch_the_instruction() -> None:
    adapter = FoundryAdapter("bot", context_pack_catalog_ttl_s=0)
    auth, conn = await _org(adapter, "a@x.com", ORG_A)  # no packs yet
    adapter.get_context = AsyncMock(return_value=None)  # type: ignore[method-assign]
    conn.retrieval.get_system_prompt = AsyncMock(return_value="SERVER INSTR")
    await _before_run(adapter, "s1", auth)
    assert adapter._catalog_for(conn).loaded and not adapter._catalog_for(conn).pack_ids

    # The org publishes a pack; the next conversation's fresh catalog lists it.
    conn.retrieval.get_context_pack_list = AsyncMock(return_value=_payload("PackA"))
    conn.retrieval.get_system_prompt.reset_mock()
    context = await _before_run(adapter, "s2", auth)
    conn.retrieval.get_system_prompt.assert_awaited_once()
    assert "SERVER INSTR" in list(context.instructions)
    await adapter.close()


async def test_no_packs_means_no_instruction() -> None:
    adapter = FoundryAdapter("bot")
    auth, conn = await _org(adapter, "a@x.com", ORG_A)
    adapter.get_context = AsyncMock(return_value=None)  # type: ignore[method-assign]
    conn.retrieval.get_system_prompt = AsyncMock(return_value="SERVER INSTR")
    context = await _before_run(adapter, "s", auth)
    assert "SERVER INSTR" not in list(context.instructions)
    await adapter.close()
