# Copyright (c) 2026, Salesforce, Inc.,
# All rights reserved.
# For full license text, see the LICENSE.txt file

# ruff: noqa: F811 — pytest fixtures imported from test_hooks
"""UserPromptSubmit across processes and slow reads; record_filter; the
context-pack tool without hooks."""
from __future__ import annotations

import asyncio
import json
import logging
import time
from datetime import datetime, timezone
from pathlib import Path
from unittest.mock import AsyncMock

import httpx
import pytest

# The real SDK, imported before test_hooks (which stubs it when absent).
pytest.importorskip("claude_agent_sdk")

from agentic_context import CONTEXT_PACK_INSTRUCTION, Record  # noqa: E402
from agentic_context_claude import ClaudeAdapter  # noqa: E402

from .test_hooks import (  # noqa: E402, F401 — fixtures
    AUTH, FIXTURES, _run, clients, mock_async_clients, mock_sync_clients,
)

_PACKS = {"contextPacks": [{"contextPackId": "PlanRules", "description": "d"}]}


def _write(path: Path, entries: list[dict]) -> str:
    path.write_text("".join(json.dumps(e) + "\n" for e in entries))
    return str(path)


def _prompt(uuid: str) -> dict:
    return {"type": "user", "uuid": uuid, "message": {"role": "user", "content": "hi"}}


def _reply(uuid: str) -> dict:
    return {"type": "assistant", "uuid": uuid,
            "message": {"role": "assistant", "content": [{"type": "text", "text": "hello"}]}}


def _hook_context(text: str) -> dict:
    return {"type": "attachment", "attachment": {
        "type": "hook_additional_context", "content": [text], "hookEvent": "UserPromptSubmit"}}


def _pod(clients, **kw) -> ClaudeAdapter:
    """A fresh adapter: a new process that has never seen the conversation."""
    retrieval = clients["retrieval"]
    if clients["use_async"]:
        retrieval.get_system_prompt = AsyncMock(return_value="SERVER INSTR")
        retrieval.get_context_pack_list = AsyncMock(return_value=_PACKS)
    else:
        retrieval.get_system_prompt.return_value = "SERVER INSTR"
        retrieval.get_context_pack_list.return_value = _PACKS
    return ClaudeAdapter(agent_id="a", use_async=clients["use_async"], **kw)


async def _submit(
    adapter: ClaudeAdapter, transcript: str, session: str = "conv-x", sdk_session: str = "sdk-1",
) -> str:
    hook = adapter.hooks(session, "u", auth=AUTH)["UserPromptSubmit"][0].hooks[0]
    out = await _run(hook({"session_id": sdk_session, "transcript_path": transcript}, None, {}))
    return out.get("hookSpecificOutput", {}).get("additionalContext", "")


class TestAnotherProcess:
    """A conversation that began in another process (a resumed transcript,
    another pod) isn't treated as new: the transcript says what it holds."""

    @pytest.mark.asyncio
    async def test_resumed_conversation_is_not_reseeded(self, clients, tmp_path):
        path = tmp_path / "t.jsonl"
        _write(path, [_prompt("u1")])
        first = await _submit(_pod(clients, context_mode="auto"), str(path))
        assert clients["fact"] in first
        assert "SERVER INSTR" in first and "PlanRules" in first

        # Turn 1 as the CLI records it, then turn 2 lands on a new process.
        _write(path, [_prompt("u1"), _hook_context(first), _reply("a1"), _prompt("u2")])
        assert await _submit(_pod(clients, context_mode="auto"), str(path)) == ""

    @pytest.mark.asyncio
    async def test_new_process_still_loads_the_catalog(self, clients, tmp_path):
        path = tmp_path / "t.jsonl"
        _write(path, [_prompt("u1")])
        first = await _submit(_pod(clients, context_mode="manual"), str(path))
        _write(path, [_prompt("u1"), _hook_context(first), _reply("a1"), _prompt("u2")])

        pod_b = _pod(clients, context_mode="manual")
        await _submit(pod_b, str(path))
        # Loaded for the context-pack tool's id checks, not re-attached.
        assert pod_b._catalog_for(None).pack_ids == {"PlanRules"}

    @pytest.mark.asyncio
    async def test_changed_catalog_is_reattached(self, clients, tmp_path):
        path = _write(tmp_path / "t.jsonl", [
            _prompt("u1"), _hook_context("SERVER INSTR\n\n[Available context packs]\n{old}"),
            _reply("a1"), _prompt("u2"),
        ])
        text = await _submit(_pod(clients, context_mode="manual"), path)
        assert "PlanRules" in text
        assert "SERVER INSTR" not in text  # unchanged, already there

    @pytest.mark.asyncio
    async def test_after_compaction_everything_is_reattached(self, clients, tmp_path):
        path = tmp_path / "t.jsonl"
        _write(path, [_prompt("u1")])
        first = await _submit(_pod(clients, context_mode="auto"), str(path))
        _write(path, [
            _prompt("u1"), _hook_context(first), _reply("a1"),
            {"type": "system", "subtype": "compact_boundary"}, _prompt("u2"),
        ])
        text = await _submit(_pod(clients, context_mode="auto"), str(path))
        assert "SERVER INSTR" in text and "PlanRules" in text
        assert clients["fact"] not in text  # not a first turn: no memory seed

    @pytest.mark.asyncio
    async def test_missing_transcript_is_a_new_conversation(self, clients, tmp_path):
        text = await _submit(_pod(clients, context_mode="auto"), str(tmp_path / "none.jsonl"))
        assert clients["fact"] in text and "PlanRules" in text

    @pytest.mark.asyncio
    async def test_session_dropped_from_tracking_is_not_reseeded(self, clients, tmp_path, monkeypatch):
        # A long-lived pod tracks a bounded number of sessions; one that falls
        # out is checked against its transcript again, not treated as new.
        monkeypatch.setattr(ClaudeAdapter, "_MAX_TRACKED_CONVERSATIONS", 1)
        pod = _pod(clients, context_mode="auto")
        x = tmp_path / "x.jsonl"
        _write(x, [_prompt("u1")])
        first = await _submit(pod, str(x))
        assert clients["fact"] in first

        _write(tmp_path / "y.jsonl", [_prompt("v1")])
        await _submit(pod, str(tmp_path / "y.jsonl"), session="conv-y", sdk_session="sdk-2")
        assert "conv-x" not in pod._sessions_opened  # pushed out by conv-y

        _write(x, [_prompt("u1"), _hook_context(first), _reply("a1"), _prompt("u2")])
        assert await _submit(pod, str(x)) == ""


class TestRecentSet:
    def test_keeps_only_the_most_recent_keys(self):
        from agentic_context_claude.adapter import _RecentSet

        keys = _RecentSet(2)
        for key in ("a", "b", "a", "c"):  # re-adding "a" makes it recent
            keys.add(key)
        assert "a" in keys and "c" in keys and "b" not in keys
        assert len(keys) == 2
        keys.discard("a")
        keys.clear()
        assert len(keys) == 0


class TestReadBudget:
    @pytest.mark.asyncio
    async def test_slow_reads_are_skipped_within_the_budget(
        self, mock_async_clients, monkeypatch, caplog,
    ):
        monkeypatch.setattr(ClaudeAdapter, "_HOOK_READ_BUDGET_S", 0.05)
        monkeypatch.setattr(ClaudeAdapter, "_HOOK_SEED_READ_BUDGET_S", 0.05)

        async def hang(*a, **k):
            await asyncio.sleep(10)

        retrieval = mock_async_clients["retrieval"]
        retrieval.get_context = AsyncMock(side_effect=hang)
        retrieval.get_context_pack_list = AsyncMock(side_effect=hang)
        adapter = ClaudeAdapter(agent_id="a", context_mode="auto")

        started = time.monotonic()
        with caplog.at_level(logging.WARNING):
            assert await _submit(adapter, "/nonexistent/t.jsonl") == ""
        assert time.monotonic() - started < 1.0
        assert "hook read budget" in caplog.text

    @pytest.mark.asyncio
    async def test_slow_instruction_is_skipped_and_retried(self, mock_async_clients, monkeypatch):
        monkeypatch.setattr(ClaudeAdapter, "_HOOK_READ_BUDGET_S", 0.05)
        monkeypatch.setattr(ClaudeAdapter, "_HOOK_SEED_READ_BUDGET_S", 0.05)

        async def hang(*a, **k):
            await asyncio.sleep(10)

        retrieval = mock_async_clients["retrieval"]
        retrieval.get_context_pack_list = AsyncMock(return_value=_PACKS)
        retrieval.get_system_prompt = AsyncMock(side_effect=hang)
        adapter = ClaudeAdapter(agent_id="a", context_mode="manual")

        text = await _submit(adapter, "/nonexistent/t.jsonl")
        assert "PlanRules" in text
        assert not adapter._catalog_for(None).prompt._by_session  # not pinned

    def test_prompt_hook_has_a_timeout(self, mock_async_clients):
        hooks = ClaudeAdapter(agent_id="a").hooks("conv-t", "u", auth=AUTH)
        assert hooks["UserPromptSubmit"][0].timeout == ClaudeAdapter._HOOK_TIMEOUT_S


def _stop_input() -> dict:
    return {
        "session_id": "sdk-1",
        "transcript_path": str(FIXTURES / "sample_transcript.jsonl"),
        "last_assistant_message": "done",
    }


def _sent(clients) -> list[dict]:
    add = clients["ingestion"].add_entries
    return [e for call in add.call_args_list for e in call.args[2]]


class TestRecordFilter:
    @pytest.mark.asyncio
    async def test_stop_hook_sends_filtered_records(self, clients):
        def redact(records):
            return [r.model_copy(update={"content": "[redacted]"})
                    for r in records if r.event_type == "user_message"]

        adapter = ClaudeAdapter(agent_id="a", use_async=clients["use_async"], record_filter=redact)
        stop = adapter.hooks("conv-f", "u", auth=AUTH)["Stop"][0].hooks[0]
        await _run(stop(_stop_input(), None, {}))
        await asyncio.sleep(0)

        sent = _sent(clients)
        assert sent and all(e["type"] == "user_message" for e in sent)
        assert {e["content"] for e in sent} == {"[redacted]"}

    @pytest.mark.asyncio
    @pytest.mark.parametrize("bad", [
        lambda records: 1 / 0,
        lambda records: None,
        lambda records: [{"content": "not a Record"}],
    ], ids=["raises", "returns-none", "returns-dicts"])
    async def test_failing_filter_sends_nothing(self, clients, bad, caplog):
        adapter = ClaudeAdapter(agent_id="a", use_async=clients["use_async"], record_filter=bad)
        stop = adapter.hooks("conv-f", "u", auth=AUTH)["Stop"][0].hooks[0]
        with caplog.at_level(logging.ERROR):
            await _run(stop(_stop_input(), None, {}))
        await asyncio.sleep(0)

        clients["ingestion"].add_entries.assert_not_called()
        assert "record_filter" in caplog.text

    @pytest.mark.asyncio
    async def test_empty_result_sends_nothing(self, mock_async_clients):
        adapter = ClaudeAdapter(agent_id="a", record_filter=lambda records: [])
        await adapter.push("conv-f", _stop_input(), auth=AUTH)
        await asyncio.sleep(0)
        mock_async_clients["ingestion"].add_entries.assert_not_called()
        mock_async_clients["ingestion"].create_conversation.assert_not_called()

    @pytest.mark.asyncio
    async def test_ingest_is_filtered(self, mock_async_clients):
        record = Record(
            event_id="e1", session_id="conv-f", agent_id="a", event_type="user_message",
            participant_id="u", content="card 4111 1111 1111 1111",
            timestamp=datetime.now(timezone.utc),
        )
        adapter = ClaudeAdapter(agent_id="a", record_filter=lambda records: [
            r.model_copy(update={"content": "card [redacted]"}) for r in records
        ])
        await adapter.ingest("conv-f", [record], auth=AUTH)
        await asyncio.sleep(0)
        assert [e["content"] for e in _sent(mock_async_clients)] == ["card [redacted]"]

    def test_rejects_non_callable(self):
        with pytest.raises(TypeError, match="record_filter"):
            ClaudeAdapter(agent_id="a", record_filter="nope")


def _rec(event_id: str, event_type: str, name: str | None = None) -> Record:
    return Record(
        event_id=event_id, session_id="conv-f", agent_id="a", event_type=event_type,
        participant_id="a", content=None if name else "text",
        category="Trace" if name else "Message",
        variable={"Name": name, "OutputValueText": "out"} if name else None,
        timestamp=datetime.now(timezone.utc),
    )


_TURN = [
    _rec("u1", "user_message"),
    _rec("c1", "tool_call", "mcp__context__recall_customer_context"),
    _rec("r1", "tool_result", "mcp__context__recall_customer_context"),
    _rec("c2", "tool_call", "lookup_order"),
    _rec("r2", "tool_result", "lookup_order"),
    _rec("c3", "tool_call", "mcp__my_server__get_context_pack"),   # custom server name
    _rec("r3", "tool_result", "mcp__my_server__get_context_pack"),
    _rec("a1", "agent_response"),
]


def _filter_adapter(record_filter) -> ClaudeAdapter:
    """An adapter whose mcp_server() built servers "context" and "my_server"."""
    adapter = ClaudeAdapter(agent_id="a", record_filter=record_filter)
    adapter.mcp_server(name="context", auth=AUTH)
    adapter.mcp_server(name="my_server", auth=AUTH)
    return adapter


class TestSdkToolsSkipFilter:
    def test_filter_never_sees_sdk_tools(self):
        seen = []
        adapter = _filter_adapter(lambda rs: seen.extend(rs) or rs)
        out = adapter._filtered(list(_TURN))
        assert [r.event_id for r in seen] == ["u1", "c2", "r2", "a1"]
        assert [r.event_id for r in out] == [r.event_id for r in _TURN]

    def test_dropping_all_tool_results_keeps_sdk_results_in_place(self):
        adapter = _filter_adapter(lambda rs: [
            r for r in rs if r.event_type != "tool_result"])
        out = adapter._filtered(list(_TURN))
        assert [r.event_id for r in out] == ["u1", "c1", "r1", "c2", "c3", "r3", "a1"]

    def test_changed_and_added_records_keep_order(self):
        def f(rs):
            out = []
            for r in rs:
                out.append(r.model_copy(update={"content": "x"}) if r.content else r)
                if r.event_id == "c2":
                    out.append(_rec("new", "agent_reasoning"))
            return out
        adapter = ClaudeAdapter(agent_id="a", record_filter=f)
        out = adapter._filtered(list(_TURN))
        assert [r.event_id for r in out] == ["u1", "c1", "r1", "c2", "new", "r2", "c3", "r3", "a1"]
        assert out[0].content == "x"

    @pytest.mark.parametrize("bad", [lambda rs: 1 / 0, lambda rs: [], lambda rs: None],
                             ids=["raises", "empty", "returns-none"])
    def test_failed_or_empty_filter_still_sends_sdk_tools(self, bad):
        adapter = _filter_adapter(bad)
        out = adapter._filtered(list(_TURN))
        assert [r.event_id for r in out] == ["c1", "r1", "c3", "r3"]

    def test_sdk_tool_name_on_a_server_the_adapter_did_not_build_is_filtered(self):
        # The app's own MCP server exposing a tool with the same name.
        adapter = _filter_adapter(lambda rs: [])
        recs = [_rec("x1", "tool_call", "mcp__crm__get_context_pack"),
                _rec("x2", "tool_result", "mcp__crm__recall_customer_context"),
                _rec("x3", "tool_call", "mcp__context__other_tool")]
        assert adapter._filtered(recs) == []

    def test_unbuilt_default_server_name_is_filtered(self):
        adapter = ClaudeAdapter(agent_id="a", record_filter=lambda rs: [])
        assert adapter._filtered([_rec("c1", "tool_call", "mcp__context__get_context_pack")]) == []

    def test_same_tool_name_without_mcp_prefix_is_filtered(self):
        rec = _rec("c9", "tool_call", "recall_customer_context")   # app's own tool, not ours
        adapter = ClaudeAdapter(agent_id="a", record_filter=lambda rs: [])
        assert adapter._filtered([rec]) == []


class TestPackToolWithoutHooks:
    @pytest.mark.asyncio
    async def test_tool_loads_the_catalog_itself(self, mock_async_clients):
        retrieval = mock_async_clients["retrieval"]
        retrieval.get_context_pack_list = AsyncMock(return_value=_PACKS)
        retrieval.get_context_pack = AsyncMock(return_value={"contextPackId": "PlanRules"})
        adapter = ClaudeAdapter(agent_id="a")
        tool = adapter.make_get_context_pack_tool("conv-p", "u", auth=AUTH)
        handler = getattr(tool, "handler", None) or getattr(tool, "_handler")

        for _ in range(2):
            out = json.loads((await handler({"context_pack_id": "PlanRules"}))["content"][0]["text"])
            assert out["status"] != "invalid_pack"
        retrieval.get_context_pack_list.assert_awaited_once()

    @pytest.mark.asyncio
    async def test_tool_retries_a_catalog_that_never_loaded(self, mock_async_clients, monkeypatch):
        retrieval = mock_async_clients["retrieval"]
        retrieval.get_context_pack_list = AsyncMock(side_effect=[RuntimeError("down"), _PACKS])
        retrieval.get_context_pack = AsyncMock(return_value={"contextPackId": "PlanRules"})
        adapter = ClaudeAdapter(agent_id="a")
        tool = adapter.make_get_context_pack_tool("conv-p", "u", auth=AUTH)
        handler = getattr(tool, "handler", None) or getattr(tool, "_handler")

        async def call() -> str:
            out = await handler({"context_pack_id": "PlanRules"})
            return json.loads(out["content"][0]["text"])["status"]

        # The catalog can't load, so the id can't be checked: not_ready
        # (retryable), never invalid_pack.
        assert await call() == "not_ready"
        assert await call() == "not_ready"  # within the retry interval
        monkeypatch.setattr(ClaudeAdapter, "_CATALOG_RETRY_S", 0.0)
        assert await call() == "ok"
        assert retrieval.get_context_pack_list.await_count == 2


class _Retrieval:
    def __init__(self, base_url: str, pack: str) -> None:
        self.base_url = base_url
        self.calls = 0
        self._pack = pack

    async def get_context_pack_list(self, agent_id):
        self.calls += 1
        return {"contextPacks": [{"contextPackId": self._pack, "description": "d"}]}


def _conn(base_url: str, pack: str):
    from types import SimpleNamespace
    return SimpleNamespace(retrieval=_Retrieval(base_url, pack))


class TestCatalogPerOrg:
    @pytest.mark.asyncio
    async def test_each_org_has_its_own_catalog(self):
        adapter = ClaudeAdapter(agent_id="a", context_mode="manual")
        org_a, org_b = _conn("https://a.example", "PackA"), _conn("https://b.example", "PackB")
        await adapter._load_catalog(org_a, "s1")
        await adapter._load_catalog(org_b, "s2")

        assert adapter._catalog_for(org_a).pack_ids == {"PackA"}
        assert adapter._catalog_for(org_b).pack_ids == {"PackB"}
        # Same org, another user's connection: the same catalog.
        assert adapter._catalog_for(_conn("https://a.example", "x")) is adapter._catalog_for(org_a)

    def test_catalogs_are_bounded(self, monkeypatch):
        monkeypatch.setattr(ClaudeAdapter, "_MAX_CATALOGS", 2)
        adapter = ClaudeAdapter(agent_id="a")
        first = adapter._catalog_for(_conn("https://1", "p"))
        adapter._catalog_for(_conn("https://2", "p"))
        adapter._catalog_for(_conn("https://3", "p"))
        assert len(adapter._all_catalogs()) == 2
        assert adapter._catalog_for(_conn("https://1", "p")) is not first   # dropped, rebuilt

    @pytest.mark.asyncio
    async def test_end_session_and_close_forget_pins_in_every_org(self):
        adapter = ClaudeAdapter(agent_id="a")
        a = adapter._catalog_for(_conn("https://a.example", "p"))
        b = adapter._catalog_for(_conn("https://b.example", "p"))
        a.prompt._pin("conv-1", "A")
        b.prompt._pin("conv-1", "B")
        b.prompt._pin("conv-2", "B")
        await adapter.end_session("conv-1")
        assert not a.prompt._by_session and list(b.prompt._by_session) == ["conv-2"]
        await adapter.close()
        assert not b.prompt._by_session


class TestCatalogFromHistory:
    """A process new to a conversation counts the catalog as held only if it
    is the newest one the transcript attached."""

    @pytest.mark.asyncio
    async def test_catalog_replaced_since_is_reattached(self, clients, tmp_path):
        first = await _submit(_pod(clients, context_mode="manual"),
                              _write(tmp_path / "a.jsonl", [_prompt("u1")]))
        catalog_a = first[first.index("[Available context packs]"):]
        # A, then B replaced it; the server is back to A.
        path = _write(tmp_path / "t.jsonl", [
            _prompt("u1"), _hook_context(first), _reply("a1"),
            _prompt("u2"), _hook_context('[Available context packs]\n{"Other": {}}'), _reply("a2"),
            _prompt("u3"),
        ])
        text = await _submit(_pod(clients, context_mode="manual"), path)
        assert catalog_a in text
        assert "SERVER INSTR" not in text  # the instruction is still held

    @pytest.mark.asyncio
    async def test_instruction_quoting_the_marker_is_not_a_catalog(self, clients, tmp_path):
        first = await _submit(_pod(clients, context_mode="manual"),
                              _write(tmp_path / "a.jsonl", [_prompt("u1")]))
        # Newest attachment: an instruction that mentions the marker mid-line.
        path = _write(tmp_path / "t.jsonl", [
            _prompt("u1"), _hook_context(first), _reply("a1"),
            _prompt("u2"), _hook_context(CONTEXT_PACK_INSTRUCTION), _reply("a2"),
            _prompt("u3"),
        ])
        assert "PlanRules" not in await _submit(_pod(clients, context_mode="manual"), path)


class TestFilterErrorsRaiseFromCalls:
    """push() and ingest() are the app's own calls: a broken record_filter
    raises there. The Stop hook keeps logging and dropping."""

    @pytest.mark.asyncio
    @pytest.mark.parametrize("bad, error", [
        (lambda records: 1 / 0, ZeroDivisionError),
        (lambda records: None, TypeError),
        (lambda records: [{"content": "x"}], TypeError),
    ], ids=["raises", "returns-none", "returns-dicts"])
    async def test_push_raises(self, mock_async_clients, bad, error):
        adapter = ClaudeAdapter(agent_id="a", record_filter=bad)
        with pytest.raises(error):
            await adapter.push("conv-f", _stop_input(), auth=AUTH)
        mock_async_clients["ingestion"].add_entries.assert_not_called()

    @pytest.mark.asyncio
    async def test_ingest_raises(self, mock_async_clients):
        record = _rec("e1", "user_message")
        adapter = ClaudeAdapter(agent_id="a", record_filter=lambda records: 1 / 0)
        with pytest.raises(ZeroDivisionError):
            await adapter.ingest("conv-f", [record], auth=AUTH)
        mock_async_clients["ingestion"].add_entries.assert_not_called()

    @pytest.mark.asyncio
    async def test_push_after_a_filter_error_sends_the_turn(self, mock_async_clients):
        calls = {"n": 0}

        def flaky(records):
            calls["n"] += 1
            if calls["n"] == 1:
                raise RuntimeError("redaction service down")
            return records

        adapter = ClaudeAdapter(agent_id="a", record_filter=flaky)
        with pytest.raises(RuntimeError):
            await adapter.push("conv-f", _stop_input(), auth=AUTH)
        await adapter.push("conv-f", _stop_input(), auth=AUTH)
        await asyncio.sleep(0)
        assert any(e["type"] == "user_message" for e in _sent(mock_async_clients))


async def _hang(*a, **k):
    await asyncio.sleep(10)


class TestSlowFirstMemoryRead:
    @pytest.mark.asyncio
    async def test_timed_out_seed_is_retried_next_turn(self, mock_async_clients, monkeypatch):
        monkeypatch.setattr(ClaudeAdapter, "_HOOK_READ_BUDGET_S", 0.05)
        monkeypatch.setattr(ClaudeAdapter, "_HOOK_SEED_READ_BUDGET_S", 0.05)
        retrieval = mock_async_clients["retrieval"]
        fact = "User prefers dark mode"
        ctx = await retrieval.get_context()
        calls = {"n": 0}

        async def slow_once(*a, **k):
            calls["n"] += 1
            if calls["n"] == 1:
                await asyncio.sleep(10)
            return ctx

        retrieval.get_context = AsyncMock(side_effect=slow_once)
        adapter = ClaudeAdapter(agent_id="a", context_mode="auto")

        assert fact not in await _submit(adapter, "/nonexistent/t.jsonl")
        assert fact in await _submit(adapter, "/nonexistent/t.jsonl")
        assert fact not in await _submit(adapter, "/nonexistent/t.jsonl")  # seeded once
        assert retrieval.get_context.await_count == 2

    @pytest.mark.asyncio
    async def test_the_seed_turn_gets_the_longer_budget(self, mock_async_clients, monkeypatch):
        budgets = []
        real = ClaudeAdapter._read_budget

        def spy(self, seconds=None):
            budgets.append(seconds)
            return real(self, seconds)

        monkeypatch.setattr(ClaudeAdapter, "_read_budget", spy)
        adapter = ClaudeAdapter(agent_id="a", context_mode="auto")
        await _submit(adapter, "/nonexistent/t.jsonl")
        await _submit(adapter, "/nonexistent/t.jsonl")
        assert budgets == [ClaudeAdapter._HOOK_SEED_READ_BUDGET_S, None]
        assert ClaudeAdapter._HOOK_SEED_READ_BUDGET_S == 50.0
        assert ClaudeAdapter._HOOK_READ_BUDGET_S == 5.0
        assert ClaudeAdapter._HOOK_TIMEOUT_S > ClaudeAdapter._HOOK_SEED_READ_BUDGET_S

    @pytest.mark.asyncio
    async def test_seed_whose_every_attempt_timed_out_is_retried_next_turn(
        self, mock_async_clients,
    ):
        """The client gave up after its retries (an HTTP timeout, not the
        hook budget): still a timeout, so the next turn seeds."""
        retrieval = mock_async_clients["retrieval"]
        ctx = await retrieval.get_context()
        retrieval.get_context = AsyncMock(side_effect=[httpx.ReadTimeout("slow"), ctx])
        adapter = ClaudeAdapter(agent_id="a", context_mode="auto")

        fact = "User prefers dark mode"
        assert fact not in await _submit(adapter, "/nonexistent/t.jsonl")
        assert fact in await _submit(adapter, "/nonexistent/t.jsonl")
        assert retrieval.get_context.await_count == 2

    @pytest.mark.asyncio
    async def test_failed_seed_is_not_retried(self, mock_async_clients):
        retrieval = mock_async_clients["retrieval"]
        retrieval.get_context = AsyncMock(side_effect=RuntimeError("500"))
        adapter = ClaudeAdapter(agent_id="a", context_mode="auto")
        await _submit(adapter, "/nonexistent/t.jsonl")
        await _submit(adapter, "/nonexistent/t.jsonl")
        assert retrieval.get_context.await_count == 1


class TestSlowInstructionCooldown:
    @pytest.mark.asyncio
    async def test_no_new_wait_right_after_a_timeout(self, mock_async_clients, monkeypatch):
        monkeypatch.setattr(ClaudeAdapter, "_HOOK_READ_BUDGET_S", 0.05)
        monkeypatch.setattr(ClaudeAdapter, "_HOOK_SEED_READ_BUDGET_S", 0.05)
        retrieval = mock_async_clients["retrieval"]
        retrieval.get_context_pack_list = AsyncMock(return_value=_PACKS)
        retrieval.get_system_prompt = AsyncMock(side_effect=_hang)
        adapter = ClaudeAdapter(agent_id="a", context_mode="manual")

        await _submit(adapter, "/nonexistent/t.jsonl", session="conv-a", sdk_session="s-a")
        assert retrieval.get_system_prompt.await_count == 1
        started = time.monotonic()
        text = await _submit(adapter, "/nonexistent/t.jsonl", session="conv-b", sdk_session="s-b")
        assert time.monotonic() - started < 0.04
        assert retrieval.get_system_prompt.await_count == 1  # cooling down
        assert CONTEXT_PACK_INSTRUCTION in text  # the bundled text meanwhile

        adapter._catalog_for(None).instruction_timeout_at -= 60  # cooldown over
        await _submit(adapter, "/nonexistent/t.jsonl", session="conv-c", sdk_session="s-c")
        assert retrieval.get_system_prompt.await_count == 2
