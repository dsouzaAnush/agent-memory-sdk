# Copyright (c) 2026, Salesforce, Inc.,
# All rights reserved.
# For full license text, see the LICENSE.txt file

"""The context-pack catalog is kept per org (the connection's server address),
and the pre-turn reads run in parallel."""
from __future__ import annotations

import asyncio
import time
import warnings
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from .conftest import register_auth
from .test_per_user_auth import _ADK_WARNINGS, BOB, ALICE, cust, ctx, in_turn, user_only

CAROL = "005000000000003AAA"


def _packs(*ids: str) -> dict:
    return {"contextPacks": [{"contextPackId": i, "description": "d"} for i in ids]}


def _rc(base_url: str | None, packs: dict | None, instruction: str | None = None):
    rc = AsyncMock()
    if base_url is not None:
        rc.base_url = base_url
    rc.get_context_pack_list = AsyncMock(return_value=packs)
    rc.get_system_prompt = AsyncMock(return_value=instruction)
    rc.get_context_pack = AsyncMock(return_value={"userContext": []})
    return rc


def _req() -> SimpleNamespace:
    return SimpleNamespace(config=SimpleNamespace(system_instruction="BASE"))


async def _two_orgs():
    a = user_only()
    alice, bob = cust(ALICE), cust(BOB)
    rc_a = _rc("https://a.example.com", _packs("OrgAPack"), "INSTR-A")
    rc_b = _rc("https://b.example.com", _packs("OrgBPack"), "INSTR-B")
    conn_a = register_auth(a, alice, AsyncMock(), rc_a)
    conn_b = register_auth(a, bob, AsyncMock(), rc_b)
    await a.bind_auth("s-a", alice)
    await a.bind_auth("s-b", bob)
    return a, conn_a, conn_b, rc_a, rc_b


async def test_each_org_keeps_its_own_catalog() -> None:
    a, conn_a, conn_b, rc_a, rc_b = await _two_orgs()
    ra, rb = _req(), _req()
    await a._inject_context_pack_list(ra, True, "s-a")
    # Org A's fetch did not touch org B's catalog.
    assert a._org_packs_for(conn_a).catalog.ids == {"OrgAPack"}
    assert a._org_packs_for(conn_b).catalog.ids == set()
    assert a._org_packs_for(conn_b).fetched_at is None
    rc_b.get_context_pack_list.assert_not_awaited()

    await a._inject_context_pack_list(rb, True, "s-b")
    assert a._org_packs_for(conn_b).catalog.ids == {"OrgBPack"}
    assert a._org_packs_for(conn_a).catalog.ids == {"OrgAPack"}
    assert "OrgAPack" in ra.config.system_instruction
    assert "OrgBPack" not in ra.config.system_instruction
    assert "OrgBPack" in rb.config.system_instruction
    assert "OrgAPack" not in rb.config.system_instruction
    # Each org's instruction is its own, too.
    assert "INSTR-A" in ra.config.system_instruction
    assert "INSTR-B" in rb.config.system_instruction
    assert a._org_packs_for(conn_a) is not a._org_packs_for(conn_b)
    await a.close()


async def test_pack_tool_checks_the_callers_org_catalog() -> None:
    pytest.importorskip("google.adk")
    a, _, _, rc_a, rc_b = await _two_orgs()
    await a._inject_context_pack_list(_req(), True, "s-a")
    await a._inject_context_pack_list(_req(), True, "s-b")
    with warnings.catch_warnings():
        for w in _ADK_WARNINGS:
            warnings.filterwarnings(*w)
        tool = a.make_get_context_pack_tool([])
    a._current_manager = lambda: SimpleNamespace(_session_id="conv")

    def call(sid, pack):
        return in_turn(sid, lambda: tool.func(context_pack_id=pack))

    assert (await call("s-b", "OrgBPack"))["status"] == "ok"
    assert (await call("s-b", "OrgAPack"))["status"] == "invalid_pack"
    assert (await call("s-a", "OrgAPack"))["status"] == "ok"
    assert (await call("s-a", "OrgBPack"))["status"] == "invalid_pack"
    rc_a.get_context_pack.assert_awaited_once()
    rc_b.get_context_pack.assert_awaited_once()
    await a.close()


async def test_same_org_users_share_one_catalog() -> None:
    a = user_only()
    alice, bob = cust(ALICE), cust(BOB)
    rc_a = _rc("https://a.example.com", _packs("P"))
    rc_b = _rc("https://a.example.com", _packs("P"))
    conn_a = register_auth(a, alice, AsyncMock(), rc_a)
    conn_b = register_auth(a, bob, AsyncMock(), rc_b)
    await a.bind_auth("s-a", alice)
    await a.bind_auth("s-b", bob)
    await a._inject_context_pack_list(_req(), True, "s-a")
    assert a._org_packs_for(conn_a) is a._org_packs_for(conn_b)
    assert a._org_packs_for(conn_b).catalog.ids == {"P"}
    await a.close()


async def test_connection_without_a_url_uses_the_shared_key() -> None:
    a = user_only()
    assert a._org_packs_for(None) is a._org_packs_for(SimpleNamespace(retrieval=SimpleNamespace()))
    assert a._org_packs_for(None) is a._org_packs_for(
        SimpleNamespace(retrieval=SimpleNamespace(base_url=object())),
    )
    assert list(a._org_packs) == [""]


async def test_catalogs_are_bounded_lru() -> None:
    a = user_only()
    a._MAX_CATALOGS = 3

    def conn(url):
        return SimpleNamespace(retrieval=SimpleNamespace(base_url=url))

    first = a._org_packs_for(conn("u0"))
    for i in (1, 2):
        a._org_packs_for(conn(f"u{i}"))
    a._org_packs_for(conn("u0"))  # u0 is now the most recently used
    a._org_packs_for(conn("u3"))  # evicts u1
    assert list(a._org_packs) == ["u2", "u0", "u3"]
    assert a._org_packs_for(conn("u0")) is first


async def test_end_session_and_close_forget_pins_in_every_org() -> None:
    a, conn_a, conn_b, _, _ = await _two_orgs()
    await a._inject_context_pack_list(_req(), True, "s-a")
    await a._inject_context_pack_list(_req(), True, "s-b")
    # Pin the same session id in both orgs' prompts.
    prompts = [a._org_packs_for(c).prompt for c in (conn_a, conn_b)]
    for p, conn in zip(prompts, (conn_a, conn_b)):
        await p.get("shared", conn.retrieval)
        assert "shared" in p._by_session
    await a.end_session("shared")
    assert all("shared" not in p._by_session for p in prompts)

    assert prompts[0]._by_session and prompts[1]._by_session  # s-a / s-b pins remain
    await a.close()
    assert not prompts[0]._by_session and not prompts[1]._by_session


# ─── pre-turn reads run in parallel ───────────────────────────────────────


def _slow(value, delay=0.4):
    async def fn(*_, **__):
        await asyncio.sleep(delay)
        return value
    return fn


async def test_catalog_and_instruction_reads_overlap() -> None:
    a = user_only()
    auth = cust(ALICE)
    rc = _rc("https://a.example.com", _packs("P"), "INSTR")
    register_auth(a, auth, AsyncMock(), rc)
    await a.bind_auth("s-1", auth)
    await a._inject_context_pack_list(_req(), True, "s-1")  # catalog now lists packs

    rc.get_context_pack_list = AsyncMock(side_effect=_slow(_packs("P")))
    rc.get_system_prompt = AsyncMock(side_effect=_slow("INSTR"))
    await a.bind_auth("s-2", auth)
    req = _req()
    start = time.monotonic()
    await a._inject_context_pack_list(req, True, "s-2")
    elapsed = time.monotonic() - start
    assert "INSTR" in req.config.system_instruction
    assert "[Available context packs]" in req.config.system_instruction
    assert elapsed < 0.7, f"reads ran one after another ({elapsed:.2f}s)"
    await a.close()


async def test_memory_and_catalog_reads_overlap_in_the_turn() -> None:
    a = user_only(context_mode="auto")
    auth = cust(ALICE)
    rc = _rc("https://a.example.com", _packs("P"), "INSTR")
    rc.get_context_pack_list = AsyncMock(side_effect=_slow(_packs("P")))
    register_auth(a, auth, AsyncMock(), rc)
    await a.bind_auth("s-1", auth)
    a.get_context = AsyncMock(
        side_effect=_slow({"userContext": [{"entry": "MEMORY"}]}),
    )
    req = _req()
    start = time.monotonic()
    await a.wrap_before_model()(ctx("s-1"), req)
    elapsed = time.monotonic() - start
    text = req.config.system_instruction
    # Same layout as sequential: memory in front, then base, then catalog.
    assert text.startswith("[Cross-session context from Data Cloud]\nMEMORY\n\nBASE")
    assert text.endswith("[Available context packs]\n" + text.split("[Available context packs]\n")[1])
    assert elapsed < 0.7, f"reads ran one after another ({elapsed:.2f}s)"
    await a.close()


async def test_an_unhandled_read_error_fails_the_turn_after_the_others_finish() -> None:
    """A read error nothing handles still fails the turn, as when the reads
    ran one after another, but only once the other reads are done."""
    a = user_only(context_mode="auto")
    auth = cust(ALICE)
    rc = _rc("https://a.example.com", None)
    rc.get_context_pack_list = AsyncMock(side_effect=_slow(_packs("P"), 0.2))
    conn = register_auth(a, auth, AsyncMock(), rc)
    await a.bind_auth("s-1", auth)

    async def boom(*_, **__):
        raise RuntimeError("memory down")

    a._fetch_memory_context = boom  # type: ignore[method-assign]
    with pytest.raises(RuntimeError, match="memory down"):
        await a.wrap_before_model()(ctx("s-1"), _req())
    # Raised after the slow catalog read finished, not while it ran.
    assert a._org_packs_for(conn).loaded
    await a.close()


async def test_a_read_cancelled_from_inside_cancels_the_turn() -> None:
    a = user_only(context_mode="auto")
    auth = cust(ALICE)
    register_auth(a, auth, AsyncMock(), _rc("https://a.example.com", _packs("P")))
    await a.bind_auth("s-1", auth)

    async def cancelled(*_, **__):
        raise asyncio.CancelledError

    a._fetch_memory_context = cancelled  # type: ignore[method-assign]
    req = _req()
    with pytest.raises(asyncio.CancelledError):
        await a.wrap_before_model()(ctx("s-1"), req)
    assert req.config.system_instruction == "BASE"
    await a.close()


async def test_cancelling_the_turn_cancels_every_read() -> None:
    a = user_only(context_mode="auto")
    auth = cust(ALICE)
    rc = _rc("https://a.example.com", None)
    rc.get_context_pack_list = AsyncMock(side_effect=_slow(_packs("P"), 5))
    register_auth(a, auth, AsyncMock(), rc)
    await a.bind_auth("s-1", auth)
    memory_cancelled = asyncio.Event()

    async def slow_memory(*_, **__):
        try:
            await asyncio.sleep(5)
        except asyncio.CancelledError:
            memory_cancelled.set()
            raise

    a._fetch_memory_context = slow_memory  # type: ignore[method-assign]
    turn = asyncio.ensure_future(a.wrap_before_model()(ctx("s-1"), _req()))
    await asyncio.sleep(0.05)
    turn.cancel()
    with pytest.raises(asyncio.CancelledError):
        await turn
    assert memory_cancelled.is_set()
    await a.close()


async def test_pack_tool_without_a_connection_is_not_ready() -> None:
    """An unbound session has no org to check the id against: the tool says
    retrieval isn't ready, never that a real pack is invalid."""
    pytest.importorskip("google.adk")
    a, conn_a, _, _, _ = await _two_orgs()
    await a._inject_context_pack_list(_req(), True, "s-a")
    with warnings.catch_warnings():
        for w in _ADK_WARNINGS:
            warnings.filterwarnings(*w)
        tool = a.make_get_context_pack_tool([])
    a._current_manager = lambda: SimpleNamespace(_session_id="conv")
    before = len(a._all_org_packs())
    out = await in_turn("unbound", lambda: tool.func(context_pack_id="OrgAPack"))
    assert out["status"] == "not_ready"
    assert len(a._all_org_packs()) == before  # no empty org entry made
    await a.close()


async def test_pack_tool_before_the_org_catalog_loads_is_not_ready() -> None:
    """No catalog has loaded for the caller's org and no ids are pinned: the
    tool says retrieval isn't ready, not that a real pack is invalid. Once
    the catalog loads, an unknown id is invalid again."""
    pytest.importorskip("google.adk")
    a, _, _, rc_a, rc_b = await _two_orgs()
    rc_b.get_context_pack_list.side_effect = RuntimeError("down")
    await a._inject_context_pack_list(_req(), True, "s-b")  # org B fails to load
    await a._inject_context_pack_list(_req(), True, "s-a")
    with warnings.catch_warnings():
        for w in _ADK_WARNINGS:
            warnings.filterwarnings(*w)
        tool = a.make_get_context_pack_tool([])
    a._current_manager = lambda: SimpleNamespace(_session_id="conv")
    out = await in_turn("s-b", lambda: tool.func(context_pack_id="OrgBPack"))
    assert out["status"] == "not_ready"
    rc_b.get_context_pack.assert_not_awaited()
    out = await in_turn("s-a", lambda: tool.func(context_pack_id="Nope"))
    assert out["status"] == "invalid_pack"
    await a.close()


async def test_an_evicted_org_catalog_is_refetched_on_the_next_turn() -> None:
    a, conn_a, conn_b, rc_a, _ = await _two_orgs()
    a._MAX_CATALOGS = 1  # type: ignore[misc]
    await a._inject_context_pack_list(_req(), True, "s-a")
    await a._inject_context_pack_list(_req(), True, "s-b")  # drops org A's
    assert rc_a.get_context_pack_list.await_count == 1
    req = _req()
    await a._inject_context_pack_list(req, False, "s-a")  # not the open
    assert rc_a.get_context_pack_list.await_count == 2
    assert "OrgAPack" in req.config.system_instruction
    assert a._org_packs_for(conn_a).loaded
    await a.close()


async def test_a_failing_first_fetch_is_retried_at_an_interval() -> None:
    a = user_only()
    auth = cust(ALICE)
    rc = _rc("https://a.example.com", None)
    rc.get_context_pack_list = AsyncMock(side_effect=RuntimeError("down"))
    conn = register_auth(a, auth, AsyncMock(), rc)
    await a.bind_auth("s-1", auth)
    await a._inject_context_pack_list(_req(), True, "s-1")
    await a._inject_context_pack_list(_req(), False, "s-1")
    assert rc.get_context_pack_list.await_count == 1  # not every turn
    a._org_packs_for(conn).fetched_at -= a._CATALOG_RETRY_S
    rc.get_context_pack_list = AsyncMock(return_value=_packs("P"))
    req = _req()
    await a._inject_context_pack_list(req, False, "s-1")
    rc.get_context_pack_list.assert_awaited_once()
    assert "[Available context packs]" in req.config.system_instruction
    await a.close()


async def test_packs_appearing_in_a_fresh_catalog_fetch_the_instruction() -> None:
    a = user_only()
    auth = cust(ALICE)
    rc = _rc("https://a.example.com", {"contextPacks": []}, "INSTR")
    register_auth(a, auth, AsyncMock(), rc)
    await a.bind_auth("s-1", auth)
    first = _req()
    await a._inject_context_pack_list(first, True, "s-1")
    assert "INSTR" not in first.config.system_instruction
    rc.get_system_prompt.reset_mock()
    await a.bind_auth("s-1b", auth)
    await a._inject_context_pack_list(_req(), True, "s-1b")
    rc.get_system_prompt.assert_not_awaited()  # known empty: no fetch

    rc.get_context_pack_list = AsyncMock(return_value=_packs("P"))
    await a.bind_auth("s-2", auth)
    second = _req()
    await a._inject_context_pack_list(second, True, "s-2")
    assert "INSTR" in second.config.system_instruction
    await a.close()


async def test_first_open_overlaps_catalog_and_instruction() -> None:
    """No catalog loaded yet: the instruction is fetched alongside it."""
    a = user_only()
    auth = cust(ALICE)
    rc = _rc("https://a.example.com", None)
    rc.get_context_pack_list = AsyncMock(side_effect=_slow(_packs("P")))
    rc.get_system_prompt = AsyncMock(side_effect=_slow("INSTR"))
    register_auth(a, auth, AsyncMock(), rc)
    await a.bind_auth("s-1", auth)
    req = _req()
    start = time.monotonic()
    await a._inject_context_pack_list(req, True, "s-1")
    elapsed = time.monotonic() - start
    assert "INSTR" in req.config.system_instruction
    assert elapsed < 0.7, f"reads ran one after another ({elapsed:.2f}s)"
    await a.close()


async def test_first_open_with_empty_catalog_injects_no_instruction() -> None:
    a = user_only()
    auth = cust(ALICE)
    rc = _rc("https://a.example.com", {"contextPacks": []}, "INSTR")
    register_auth(a, auth, AsyncMock(), rc)
    await a.bind_auth("s-1", auth)
    req = _req()
    await a._inject_context_pack_list(req, True, "s-1")
    rc.get_system_prompt.assert_awaited_once()  # speculative read
    assert "INSTR" not in req.config.system_instruction
    assert req.config.system_instruction == "BASE\n\n[Available context packs]\n{}"
    await a.close()
