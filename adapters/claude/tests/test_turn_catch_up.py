# Copyright (c) 2026, Salesforce, Inc.,
# All rights reserved.
# For full license text, see the LICENSE.txt file

"""What each Stop sends: CLI-written entries, failed sends caught up,
concurrent Stops, repeated replies."""
# ruff: noqa: F811 — pytest fixtures imported from test_adapter
from __future__ import annotations

import pytest

try:  # the real SDK, when installed, so test_adapter doesn't stand one in
    import claude_agent_sdk  # noqa: F401
except ImportError:
    pass

from .test_adapter import (  # noqa: F401 — fixtures
    AUTH, _append, _assistant, _user, _user_texts, mock_async_clients, mock_clients,
)

from agentic_context import IngestionError  # noqa: E402
from agentic_context_claude import ClaudeAdapter  # noqa: E402
from agentic_context_claude import adapter as adapter_module  # noqa: E402


def _interrupt(uuid: str) -> dict:
    # The shape Claude Code writes when the user interrupts a turn.
    return {"type": "user", "uuid": uuid, "timestamp": "2026-06-08T20:00:00Z",
            "message": {"role": "user", "content": [
                {"type": "text", "text": "[Request interrupted by user]"}]}}


def _tool_use(uuid: str, tool_id: str) -> dict:
    return {"type": "assistant", "uuid": uuid, "timestamp": "2026-06-08T20:00:02Z",
            "message": {"role": "assistant", "content": [
                {"type": "tool_use", "id": tool_id, "name": "lookup", "input": {}}]}}


def _tool_result(uuid: str, tool_id: str) -> dict:
    return {"type": "user", "uuid": uuid, "timestamp": "2026-06-08T20:00:03Z",
            "message": {"role": "user", "content": [
                {"type": "tool_result", "tool_use_id": tool_id, "content": "ok"}]}}


def _sent(ingestion) -> list[dict]:
    return [e for call in ingestion.add_entries.call_args_list for e in call.args[2]]


def _stop_input(path, reply: str) -> dict:
    return {"session_id": "sdk-1", "transcript_path": str(path), "last_assistant_message": reply}


class TestCliEntriesAreNotSent:
    def test_interrupt_is_not_a_user_message(self, mock_clients, tmp_path) -> None:
        adapter = ClaudeAdapter(agent_id="agent-support", use_async=False)
        path = tmp_path / "t.jsonl"
        _append(path, _user("u1", "long task"), _assistant("a1", "Working"),
                _interrupt("i1"), _user("u2", "do this instead"), _assistant("a2", "OK."))
        turn = adapter._extract_turn(str(path), "ses-1", "OK.")
        assert _user_texts(turn) == ["do this instead"]
        assert {r.interaction_id for r in turn} == {"turn-ses-1-u2"}

    def test_slash_command_is_not_a_user_message(self, mock_clients, tmp_path) -> None:
        adapter = ClaudeAdapter(agent_id="agent-support", use_async=False)
        path = tmp_path / "t.jsonl"
        _append(path, _user("u1", "hi"), _assistant("a1", "Hello."),
                _user("c1", "<command-name>/cost</command-name>\n"
                            "<command-message>cost</command-message>\n"
                            "<command-args></command-args>"),
                _user("o1", "<local-command-stdout>$0.01</local-command-stdout>"),
                _user("u2", "next"), _assistant("a2", "Sure."))
        assert _user_texts(adapter._extract_turn(str(path), "ses-1", "Sure.")) == ["next"]

    def test_blocked_stop_feedback_is_not_a_user_message(self, mock_clients, tmp_path) -> None:
        # A Stop hook that blocks once, as Claude Code records it.
        path = tmp_path / "t.jsonl"
        _append(path, _user("u1", "Reply with just the word hello."),
                _assistant("a1", "hello"),
                {"type": "attachment", "uuid": "h1",
                 "attachment": {"type": "hook_success", "hookEvent": "Stop"}})
        adapter = ClaudeAdapter(agent_id="agent-support", use_async=False)
        first = adapter._extract_turn(str(path), "ses-1", "hello")
        assert [(r.event_type, r.content) for r in first] == [
            ("user_message", "Reply with just the word hello."), ("agent_response", "hello"),
        ]
        _append(path,
                {"type": "user", "uuid": "m1", "isMeta": True, "timestamp": "2026-06-08T20:00:04Z",
                 "message": {"role": "user", "content":
                             "Stop hook feedback:\nPROBE_FEEDBACK: also say the word banana"}},
                {"type": "attachment", "uuid": "h2", "attachment": {"type": "hook_blocking_error"}},
                {"type": "system", "uuid": "s1", "subtype": "stop_hook_summary"},
                {"type": "assistant", "uuid": "a2", "timestamp": "2026-06-08T20:00:05Z",
                 "message": {"role": "assistant", "content": [
                     {"type": "thinking", "thinking": "add banana"}]}},
                _assistant("a3", "banana"),
                {"type": "attachment", "uuid": "h3",
                 "attachment": {"type": "hook_success", "hookEvent": "Stop"}},
                {"type": "system", "uuid": "s2", "subtype": "stop_hook_summary"})
        second = adapter._extract_turn(str(path), "ses-1", "banana")
        assert [(r.event_type, r.content) for r in second] == [
            ("agent_reasoning", None), ("agent_response", "banana"),
        ]
        assert {r.interaction_id for r in first + second} == {"turn-ses-1-u1"}

        # A process that never saw the turn scans back across the feedback
        # to the prompt.
        fresh = ClaudeAdapter(agent_id="agent-support", use_async=False)
        assert _user_texts(fresh._extract_turn(str(path), "ses-1", "banana")) == [
            "Reply with just the word hello.",
        ]


class TestFailedSendIsCaughtUp:
    def test_sync_stop_hook(self, mock_clients, tmp_path) -> None:
        ingestion = mock_clients["ingestion"]
        adapter = ClaudeAdapter(agent_id="agent-support", use_async=False)
        stop = adapter.hooks("conv-1", "u", auth=AUTH)["Stop"][0].hooks[0]
        path = tmp_path / "t.jsonl"
        _append(path, _user("u1", "one"), _assistant("a1", "r1"))
        ingestion.add_entries.side_effect = IngestionError(400, "bad")
        stop(_stop_input(path, "r1"), None, {})
        assert _sent(ingestion)  # the failed attempt
        ingestion.add_entries.reset_mock(side_effect=True)
        ingestion.add_entries.return_value = {}

        _append(path, _user("u2", "two"), _assistant("a2", "r2"))
        stop(_stop_input(path, "r2"), None, {})
        sent = _sent(ingestion)
        assert [e["content"] for e in sent if e["type"] == "user_message"] == ["one", "two"]
        assert [e["content"] for e in sent if e["type"] == "agent_response"] == ["r1", "r2"]

    @pytest.mark.asyncio
    async def test_push(self, mock_clients, tmp_path) -> None:
        ingestion = mock_clients["ingestion"]
        adapter = ClaudeAdapter(agent_id="agent-support", use_async=False)
        path = tmp_path / "t.jsonl"
        _append(path, _user("u1", "one"), _assistant("a1", "r1"))
        ingestion.add_entries.side_effect = IngestionError(400, "bad")
        with pytest.raises(IngestionError):
            await adapter.push("conv-1", _stop_input(path, "r1"), auth=AUTH)
        ingestion.add_entries.reset_mock(side_effect=True)
        ingestion.add_entries.return_value = {}

        _append(path, _user("u2", "two"), _assistant("a2", "r2"))
        await adapter.push("conv-1", _stop_input(path, "r2"), auth=AUTH)
        sent = _sent(ingestion)
        assert [e["content"] for e in sent if e["type"] == "user_message"] == ["one", "two"]
        # Each caught-up turn keeps its own interaction id.
        by_text = {e["content"]: e["interactionId"] for e in sent if e.get("content")}
        assert by_text["one"] != by_text["two"]

    def test_failed_continuation_is_resent_whole(self, mock_clients, tmp_path) -> None:
        # Stop fired again in the same turn and that send failed: the next
        # Stop sends what it missed, not only what came after it.
        ingestion = mock_clients["ingestion"]
        adapter = ClaudeAdapter(agent_id="agent-support", use_async=False)
        stop = adapter.hooks("conv-1", "u", auth=AUTH)["Stop"][0].hooks[0]
        path = tmp_path / "t.jsonl"
        _append(path, _user("u1", "one"), _tool_use("a1", "t1"))
        stop(_stop_input(path, "Checking."), None, {})
        _append(path, _tool_result("r1", "t1"), _assistant("a2", "Done."))
        ingestion.add_entries.side_effect = IngestionError(400, "bad")
        stop(_stop_input(path, "Done."), None, {})
        ingestion.add_entries.reset_mock(side_effect=True)
        ingestion.add_entries.return_value = {}

        _append(path, _user("u2", "two"), _assistant("a3", "Bye."))
        stop(_stop_input(path, "Bye."), None, {})
        sent = _sent(ingestion)
        assert [e["type"] for e in sent] == [
            "tool_result", "agent_response", "user_message", "agent_response",
        ]
        assert [e["content"] for e in sent if e["type"] == "agent_response"] == ["Done.", "Bye."]
        # The result keeps the name of its call, sent by the first Stop.
        assert sent[0]["variable"]["Name"] == "lookup"

    def test_caught_up_result_keeps_its_tool_name_for_the_filter(
        self, mock_clients, tmp_path,
    ) -> None:
        # A record_filter that keeps tool records by name still sees the
        # result's name when its call went out in an earlier send.
        ingestion = mock_clients["ingestion"]
        adapter = ClaudeAdapter(
            agent_id="agent-support", use_async=False,
            record_filter=lambda rs: [
                r for r in rs if r.event_type != "tool_result"
                or (r.variable or {}).get("Name") == "lookup"
            ],
        )
        stop = adapter.hooks("conv-1", "u", auth=AUTH)["Stop"][0].hooks[0]
        path = tmp_path / "t.jsonl"
        _append(path, _user("u1", "one"), _tool_use("a1", "t1"))
        stop(_stop_input(path, "Checking."), None, {})
        _append(path, _tool_result("r1", "t1"), _assistant("a2", "Done."))
        ingestion.add_entries.side_effect = IngestionError(400, "bad")
        stop(_stop_input(path, "Done."), None, {})
        ingestion.add_entries.reset_mock(side_effect=True)
        ingestion.add_entries.return_value = {}

        _append(path, _user("u2", "two"), _assistant("a3", "Bye."))
        stop(_stop_input(path, "Bye."), None, {})
        sent = _sent(ingestion)
        assert [e["type"] for e in sent][:1] == ["tool_result"]
        assert not [e for e in sent if e["type"] == "tool_call"]  # not sent again

    def test_part_of_a_split_batch_that_was_accepted_is_not_resent(
        self, mock_clients, tmp_path, monkeypatch,
    ) -> None:
        # A batch too large for one request goes in several; the first is
        # accepted, the second fails. The next Stop sends only the rest.
        from agentic_context import session as session_module

        monkeypatch.setattr(session_module, "_chunk_entries", lambda es: [[e] for e in es])
        ingestion = mock_clients["ingestion"]
        adapter = ClaudeAdapter(agent_id="agent-support", use_async=False)
        stop = adapter.hooks("conv-1", "u", auth=AUTH)["Stop"][0].hooks[0]
        path = tmp_path / "t.jsonl"
        _append(path, _user("u1", "one"), _assistant("a1", "r1"))
        ingestion.add_entries.side_effect = [{}, IngestionError(400, "bad")]
        stop(_stop_input(path, "r1"), None, {})
        ingestion.add_entries.reset_mock(side_effect=True)
        ingestion.add_entries.return_value = {}

        _append(path, _user("u2", "two"), _assistant("a2", "r2"))
        stop(_stop_input(path, "r2"), None, {})
        sent = _sent(ingestion)
        assert [e.get("content") for e in sent] == ["r1", "two", "r2"]

    def test_a_successful_send_does_not_catch_up(self, mock_clients, tmp_path) -> None:
        # Turn 2 was sent by another process: this one sends only turn 3.
        adapter = ClaudeAdapter(agent_id="agent-support", use_async=False)
        path = tmp_path / "t.jsonl"
        _append(path, _user("u1", "one"), _assistant("a1", "r1"))
        adapter._extract_turn(str(path), "ses-1", "r1")
        _append(path, _user("u2", "two"), _assistant("a2", "r2"),
                _user("u3", "three"), _assistant("a3", "r3"))
        assert _user_texts(adapter._extract_turn(str(path), "ses-1", "r3")) == ["three"]


class TestOverlappingStops:
    def _records(self, adapter, path, reply):
        return adapter._claim_turn(str(path), "ses-1", reply)

    def test_a_failed_send_overlapped_by_a_later_stop_is_caught_up(self, mock_clients, tmp_path) -> None:
        # Stop A is still sending when Stop B (nothing new) claims; A fails.
        adapter = ClaudeAdapter(agent_id="agent-support", use_async=False)
        path = tmp_path / "t.jsonl"
        _append(path, _user("u1", "one"), _assistant("a1", "r1"))
        a_records, a_failed = self._records(adapter, path, "r1")
        assert _user_texts(a_records) == ["one"]
        b_records, _ = self._records(adapter, path, "r1")
        assert b_records == []
        a_failed()

        _append(path, _user("u2", "two"), _assistant("a2", "r2"))
        records, _ = self._records(adapter, path, "r2")
        assert _user_texts(records) == ["one", "two"]

    def test_the_earliest_failed_send_wins(self, mock_clients, tmp_path) -> None:
        # A and B both fail, the later one first: the catch-up still starts
        # at A's records.
        adapter = ClaudeAdapter(agent_id="agent-support", use_async=False)
        path = tmp_path / "t.jsonl"
        _append(path, _user("u1", "one"), _assistant("a1", "r1"))
        _, a_failed = self._records(adapter, path, "r1")
        _append(path, _user("u2", "two"), _assistant("a2", "r2"))
        b_records, b_failed = self._records(adapter, path, "r2")
        assert _user_texts(b_records) == ["two"]
        b_failed()
        a_failed()

        _append(path, _user("u3", "three"), _assistant("a3", "r3"))
        records, _ = self._records(adapter, path, "r3")
        assert _user_texts(records) == ["one", "two", "three"]

    def test_a_later_failure_does_not_move_an_earlier_catch_up_forward(
        self, mock_clients, tmp_path,
    ) -> None:
        adapter = ClaudeAdapter(agent_id="agent-support", use_async=False)
        path = tmp_path / "t.jsonl"
        _append(path, _user("u1", "one"), _assistant("a1", "r1"))
        _, a_failed = self._records(adapter, path, "r1")
        _append(path, _user("u2", "two"), _assistant("a2", "r2"))
        _, b_failed = self._records(adapter, path, "r2")
        a_failed()
        b_failed()

        _append(path, _user("u3", "three"), _assistant("a3", "r3"))
        records, _ = self._records(adapter, path, "r3")
        assert _user_texts(records) == ["one", "two", "three"]


class TestConcurrentStops:
    def test_progress_never_moves_backwards(self, mock_clients, tmp_path, monkeypatch) -> None:
        # Stop A reads the turn; before it records what it sent, Stop B reads
        # a later copy and records further progress. A must not overwrite it.
        adapter = ClaudeAdapter(agent_id="agent-support", use_async=False)
        path = tmp_path / "t.jsonl"
        _append(path, _user("u1", "hi"), _tool_use("a1", "t1"))
        real_read = adapter_module.read_turn
        state = {"calls": 0, "inner": None}

        def read_turn(*args, **kwargs):
            turn = real_read(*args, **kwargs)
            state["calls"] += 1
            if state["calls"] == 1:
                _append(path, _tool_result("r1", "t1"), _assistant("a2", "Done."))
                state["inner"] = adapter._extract_turn(str(path), "ses-1", "Done.")
            return turn

        monkeypatch.setattr(adapter_module, "read_turn", read_turn)
        outer = adapter._extract_turn(str(path), "ses-1", "Done.")
        assert [r.event_type for r in state["inner"]] == [
            "user_message", "tool_call", "tool_result", "agent_response",
        ]
        assert outer == []  # re-read after B claimed: nothing new
        assert adapter._turn_progress[str(path)].last_uuid == "a2"

    def test_older_read_of_a_sent_turn_sends_nothing(self, mock_clients, tmp_path) -> None:
        adapter = ClaudeAdapter(agent_id="agent-support", use_async=False)
        path = tmp_path / "t.jsonl"
        _append(path, _user("u1", "hi"), _tool_use("a1", "t1"), _tool_result("r1", "t1"))
        assert adapter._extract_turn(str(path), "ses-1", "Done.")
        path.write_text("")
        _append(path, _user("u1", "hi"), _tool_use("a1", "t1"))  # an older copy
        assert adapter._extract_turn(str(path), "ses-1", "Done.") == []
        assert adapter._turn_progress[str(path)].last_uuid == "r1"


class TestRepeatedReply:
    def test_same_reply_after_new_model_output_is_sent(self, mock_clients, tmp_path) -> None:
        # Stop blocked; the model worked again and ended with the same words.
        adapter = ClaudeAdapter(agent_id="agent-support", use_async=False)
        path = tmp_path / "t.jsonl"
        _append(path, _user("u1", "hi"), _assistant("a1", "Done."))
        adapter._extract_turn(str(path), "ses-1", "Done.")
        _append(path, _tool_use("a2", "t1"), _tool_result("r1", "t1"), _assistant("a3", "Done."))
        second = adapter._extract_turn(str(path), "ses-1", "Done.")
        assert [r.event_type for r in second] == ["tool_call", "tool_result", "agent_response"]

    def test_same_reply_with_nothing_new_is_not_resent(self, mock_clients, tmp_path) -> None:
        adapter = ClaudeAdapter(agent_id="agent-support", use_async=False)
        path = tmp_path / "t.jsonl"
        _append(path, _user("u1", "hi"), _assistant("a1", "Done."))
        adapter._extract_turn(str(path), "ses-1", "Done.")
        _append(path, {"type": "system", "uuid": "s1", "subtype": "stop_hook_summary"})
        assert adapter._extract_turn(str(path), "ses-1", "Done.") == []



class TestCliEntryInsideTheTurn:
    def test_interrupt_between_queued_prompts_is_not_a_user_message(
        self, mock_clients, tmp_path,
    ) -> None:
        # Interrupted before any output, then a new prompt: one turn.
        adapter = ClaudeAdapter(agent_id="agent-support", use_async=False)
        path = tmp_path / "t.jsonl"
        _append(path, _user("u1", "hi"), _assistant("a1", "Hello."),
                _user("u2", "first"), _interrupt("i1"), _user("u3", "second"),
                _assistant("a3", "OK."))
        turn = adapter._extract_turn(str(path), "ses-1", "OK.")
        assert _user_texts(turn) == ["first", "second"]
        assert {r.interaction_id for r in turn} == {"turn-ses-1-u2"}
