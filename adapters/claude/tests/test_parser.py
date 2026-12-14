# Copyright (c) 2026, Salesforce, Inc.,
# All rights reserved.
# For full license text, see the LICENSE.txt file

"""Tests for the transcript reader."""
from __future__ import annotations

import json
from pathlib import Path

import pytest

from agentic_context_claude import parser
from agentic_context_claude.parser import History, is_prompt, read_all, read_history, read_last_turn

FIXTURES = Path(__file__).parent / "fixtures"


def _prompt(uuid: str, text: str = "hi", **flags) -> dict:
    return {"type": "user", "uuid": uuid, "message": {"role": "user", "content": text}, **flags}


def _reply(uuid: str, text: str = "hello", **flags) -> dict:
    return {"type": "assistant", "uuid": uuid,
            "message": {"role": "assistant", "content": [{"type": "text", "text": text}]},
            **flags}


def _tool_use(uuid: str, tool_id: str) -> dict:
    return {"type": "assistant", "uuid": uuid, "message": {"role": "assistant", "content": [
        {"type": "tool_use", "id": tool_id, "name": "lookup", "input": {}}]}}


def _tool_result(uuid: str, tool_id: str) -> dict:
    return {"type": "user", "uuid": uuid, "message": {"role": "user", "content": [
        {"type": "tool_result", "tool_use_id": tool_id, "content": "ok"}]}}


def _write(path: Path, entries: list) -> str:
    path.write_text("".join(
        (e if isinstance(e, str) else json.dumps(e)) + "\n" for e in entries
    ))
    return str(path)


def _uuids(entries: list[dict]) -> list:
    return [e.get("uuid") for e in entries]


class TestReadAll:
    def test_reads_all_entries(self) -> None:
        entries = read_all(str(FIXTURES / "sample_transcript.jsonl"))
        assert [e["type"] for e in entries] == ["user", "assistant", "user", "assistant"]

    def test_skips_malformed_lines(self, tmp_path: Path) -> None:
        path = _write(tmp_path / "t.jsonl", [_prompt("u1"), "this is not json", _reply("a1")])
        assert _uuids(read_all(path)) == ["u1", "a1"]

    def test_empty_file(self, tmp_path: Path) -> None:
        assert read_all(_write(tmp_path / "t.jsonl", [])) == []


class TestReadLastTurn:
    def test_single_turn_is_the_whole_file(self) -> None:
        entries = read_last_turn(str(FIXTURES / "sample_transcript.jsonl"))
        assert _uuids(entries) == ["usr-001", "ast-001", "usr-002", "ast-002"]

    def test_returns_only_the_last_turn(self, tmp_path: Path) -> None:
        path = _write(tmp_path / "t.jsonl", [
            _prompt("u1"), _reply("a1"), _prompt("u2"), _reply("a2"),
        ])
        assert _uuids(read_last_turn(path)) == ["u2", "a2"]

    def test_tool_results_are_not_turn_boundaries(self, tmp_path: Path) -> None:
        path = _write(tmp_path / "t.jsonl", [
            _prompt("u1"), _reply("a1"),
            _prompt("u2"), _tool_use("a2", "t1"), _tool_result("u3", "t1"),
            _tool_use("a3", "t2"), _tool_result("u4", "t2"), _reply("a4"),
        ])
        assert _uuids(read_last_turn(path)) == ["u2", "a2", "u3", "a3", "u4", "a4"]

    def test_stateless_across_files_and_calls(self, tmp_path: Path) -> None:
        # The A -> B -> A repro: nothing carries over between calls or files.
        a = tmp_path / "a.jsonl"
        b = tmp_path / "b.jsonl"
        _write(a, [_prompt("A1"), _reply("A1r")])
        _write(b, [_prompt("B1"), _reply("B1r")])
        assert _uuids(read_last_turn(str(a))) == ["A1", "A1r"]
        assert _uuids(read_last_turn(str(b))) == ["B1", "B1r"]
        with a.open("a") as f:
            f.write(json.dumps(_prompt("A2")) + "\n" + json.dumps(_reply("A2r")) + "\n")
        assert _uuids(read_last_turn(str(a))) == ["A2", "A2r"]

    def test_injected_text_and_compaction_summary_are_not_prompts(self, tmp_path: Path) -> None:
        path = _write(tmp_path / "t.jsonl", [
            _prompt("u1"), _reply("a1"),
            _prompt("u2"),
            _prompt("meta", "<injected>", isMeta=True),
            _prompt("sum", "summary of earlier turns", isCompactSummary=True),
            _reply("a2"),
        ])
        assert _uuids(read_last_turn(path)) == ["u2", "meta", "sum", "a2"]

    def test_subagent_prompts_are_not_boundaries(self, tmp_path: Path) -> None:
        path = _write(tmp_path / "t.jsonl", [
            _prompt("u1"), _reply("a1"),
            _prompt("u2"),
            _prompt("sub-p", "subagent task", isSidechain=True),
            _reply("sub-r", isSidechain=True),
            _reply("a2"),
        ])
        assert _uuids(read_last_turn(path)) == ["u2", "sub-p", "sub-r", "a2"]

    def test_consecutive_prompts_are_one_turn(self, tmp_path: Path) -> None:
        # Prompts with no model output between them (queued, or a turn that
        # never answered) belong to the turn that finally answers them.
        path = _write(tmp_path / "t.jsonl", [
            _prompt("u1"), _reply("a1"),
            _prompt("u2"), {"type": "system", "uuid": "s1"}, _prompt("u3"), _reply("a3"),
        ])
        assert _uuids(read_last_turn(path)) == ["u2", "u3", "a3"]

    def test_bookkeeping_entries_inside_the_turn_are_kept(self, tmp_path: Path) -> None:
        path = _write(tmp_path / "t.jsonl", [
            _prompt("u1"), _reply("a1"),
            {"type": "file-history-snapshot"},
            _prompt("u2"), {"type": "attachment", "uuid": "att"}, _reply("a2"),
        ])
        assert _uuids(read_last_turn(path)) == ["u2", "att", "a2"]

    def test_text_block_prompt(self, tmp_path: Path) -> None:
        block_prompt = {"type": "user", "uuid": "u2", "message": {
            "role": "user", "content": [{"type": "text", "text": "hi"}]}}
        path = _write(tmp_path / "t.jsonl", [_prompt("u1"), _reply("a1"), block_prompt, _reply("a2")])
        assert _uuids(read_last_turn(path)) == ["u2", "a2"]

    def test_no_prompt_returns_everything(self, tmp_path: Path) -> None:
        path = _write(tmp_path / "t.jsonl", [_reply("a1"), _reply("a2")])
        assert _uuids(read_last_turn(path)) == ["a1", "a2"]

    def test_empty_file(self, tmp_path: Path) -> None:
        assert read_last_turn(_write(tmp_path / "t.jsonl", [])) == []

    def test_skips_malformed_and_partial_lines(self, tmp_path: Path) -> None:
        path = tmp_path / "t.jsonl"
        _write(path, [_prompt("u1"), _reply("a1"), _prompt("u2"), "not json", _reply("a2")])
        with path.open("a") as f:
            f.write('{"type": "assistant", "uuid": "half-writ')  # writer mid-line
        assert _uuids(read_last_turn(str(path))) == ["u2", "a2"]

    def test_missing_file_raises(self, tmp_path: Path) -> None:
        with pytest.raises(FileNotFoundError):
            read_last_turn(str(tmp_path / "missing.jsonl"))

    @pytest.mark.parametrize("chunk", [1, 7, 64])
    def test_lines_spanning_chunks(self, tmp_path: Path, monkeypatch, chunk: int) -> None:
        # Long entries and multi-byte text split across backward-read chunks.
        monkeypatch.setattr(parser, "_CHUNK", chunk)
        path = _write(tmp_path / "t.jsonl", [
            _prompt("u1", "first " * 50), _reply("a1"),
            _prompt("u2", "héllo wörld ✓ " * 20), _reply("a2", "ünïcode ✓"),
        ])
        turn = read_last_turn(path)
        assert _uuids(turn) == ["u2", "a2"]
        assert turn[0]["message"]["content"] == "héllo wörld ✓ " * 20
        assert turn[1]["message"]["content"][0]["text"] == "ünïcode ✓"


def _hook_context(text: str) -> dict:
    return {"type": "attachment", "attachment": {
        "type": "hook_additional_context", "content": [text], "hookEvent": "UserPromptSubmit"}}


def _compact_boundary() -> dict:
    return {"type": "system", "subtype": "compact_boundary", "content": "Conversation compacted"}


class TestReadHistory:
    def test_missing_file_is_empty(self, tmp_path: Path) -> None:
        assert read_history(str(tmp_path / "missing.jsonl")) == History()

    def test_first_turn_has_no_reply(self, tmp_path: Path) -> None:
        path = _write(tmp_path / "t.jsonl", [_prompt("u1"), _hook_context("CATALOG")])
        assert read_history(path) == History(replied=False, attached=("CATALOG",))

    def test_reply_and_context_newest_first(self, tmp_path: Path) -> None:
        path = _write(tmp_path / "t.jsonl", [
            _prompt("u1"), _hook_context("first"), _reply("a1"),
            _prompt("u2"), _hook_context("second"), _reply("a2"),
        ])
        assert read_history(path) == History(replied=True, attached=("second", "first"))

    def test_subagent_reply_is_not_a_reply(self, tmp_path: Path) -> None:
        path = _write(tmp_path / "t.jsonl", [_prompt("u1"), _reply("s1", isSidechain=True)])
        assert read_history(path).replied is False

    def test_stops_at_the_last_compaction(self, tmp_path: Path) -> None:
        # Context attached before a compaction was summarised away.
        path = _write(tmp_path / "t.jsonl", [
            _prompt("u1"), _hook_context("old"), _reply("a1"),
            _compact_boundary(), _prompt("sum", "summary", isCompactSummary=True),
            _prompt("u2"), _hook_context("new"),
        ])
        assert read_history(path) == History(replied=True, attached=("new",))

    def test_other_attachments_and_malformed_lines_ignored(self, tmp_path: Path) -> None:
        path = _write(tmp_path / "t.jsonl", [
            {"type": "attachment", "attachment": {"type": "file", "content": "x"}},
            "not json mentioning \"assistant\"",
            _prompt("u1"),
        ])
        assert read_history(path) == History()


class TestIsPrompt:
    @pytest.mark.parametrize(
        ("entry", "expected"),
        [
            (_prompt("u"), True),
            (_tool_result("u", "t"), False),
            (_reply("a"), False),
            (_prompt("u", isMeta=True), False),
            (_prompt("u", isCompactSummary=True), False),
            (_prompt("u", isSidechain=True), False),
            ({"type": "system", "uuid": "s"}, False),
            ({"type": "user", "uuid": "u"}, False),
        ],
        ids=["prompt", "tool-result", "assistant", "meta", "compact-summary",
             "sidechain", "system", "no-message"],
    )
    def test_is_prompt(self, entry: dict, expected: bool) -> None:
        assert is_prompt(entry) is expected


# ─── Entries the CLI writes into the transcript ─────────────────────────────

def _interrupt(uuid: str) -> dict:
    # The shape Claude Code writes when the user interrupts a turn.
    return {"type": "user", "uuid": uuid, "message": {"role": "user", "content": [
        {"type": "text", "text": "[Request interrupted by user]"}]}}


def _slash_command(uuid: str) -> dict:
    return _prompt(uuid, "<command-name>/clear</command-name>\n"
                         "<command-message>clear</command-message>\n"
                         "<command-args></command-args>")


class TestCliEntries:
    def test_interrupt_is_not_a_prompt(self) -> None:
        assert not is_prompt(_interrupt("i1"))
        assert not is_prompt(_prompt("i2", "[Request interrupted by user for tool use]"))

    def test_slash_command_and_local_output_are_not_prompts(self) -> None:
        assert not is_prompt(_slash_command("c1"))
        assert not is_prompt(_prompt("c2", "<local-command-stdout>ok</local-command-stdout>"))
        assert not is_prompt(_prompt("c3", "<local-command-stderr>x</local-command-stderr>"))

    @pytest.mark.parametrize("text", [
        "<command-name>/x</command-name> and then what I typed",
        "please run <command-name>",
        "I was [Request interrupted by user] earlier",
    ])
    def test_typed_text_that_mentions_the_tags_is_a_prompt(self, text: str) -> None:
        assert is_prompt(_prompt("p", text))

    def test_turn_after_an_interrupt_starts_at_the_new_prompt(self, tmp_path: Path) -> None:
        path = _write(tmp_path / "t.jsonl", [
            _prompt("u1"), _reply("a1"), _interrupt("i1"), _prompt("u2"), _reply("a2"),
        ])
        assert _uuids(read_last_turn(path)) == ["u2", "a2"]

    def test_slash_command_entries_are_not_the_turn(self, tmp_path: Path) -> None:
        path = _write(tmp_path / "t.jsonl", [
            _prompt("u1"), _reply("a1"), _slash_command("c1"),
            _prompt("o1", "<local-command-stdout></local-command-stdout>"),
            _prompt("u2"), _reply("a2"),
        ])
        assert _uuids(read_last_turn(path)) == ["u2", "a2"]

    def test_cli_entry_between_queued_prompts_does_not_end_the_scan(self, tmp_path: Path) -> None:
        path = _write(tmp_path / "t.jsonl", [
            _prompt("u1"), _reply("a1"),
            _prompt("u2"), _prompt("m1", "<system-reminder>", isMeta=True),
            _interrupt("i1"), _prompt("u3"), _reply("a3"),
        ])
        assert _uuids(read_last_turn(path)) == ["u2", "m1", "i1", "u3", "a3"]


class TestReadTurn:
    def test_after_uuid_inside_the_turn_sets_emit_from(self, tmp_path: Path) -> None:
        path = _write(tmp_path / "t.jsonl", [
            _prompt("u1"), _reply("a1"), _prompt("u2"), _tool_use("a2", "t1"),
            _tool_result("r2", "t1"), _reply("a3"),
        ])
        turn = parser.read_turn(path, after_uuid="a2")
        assert _uuids(turn.entries) == ["u2", "a2", "r2", "a3"]
        assert turn.emit_from == 2 and turn.after_found
        assert turn.before_uuid == "a1"

    def test_after_uuid_before_the_turn_is_ignored_without_catch_up(self, tmp_path: Path) -> None:
        path = _write(tmp_path / "t.jsonl", [
            _prompt("u1"), _reply("a1"), _prompt("u2"), _reply("a2"),
        ])
        turn = parser.read_turn(path, after_uuid="u1")
        assert _uuids(turn.entries) == ["u2", "a2"]
        assert turn.emit_from == 0 and not turn.after_found

    def test_catch_up_reads_every_entry_after_uuid(self, tmp_path: Path) -> None:
        path = _write(tmp_path / "t.jsonl", [
            _prompt("u1"), _reply("a1"), _prompt("u2"), _reply("a2"), _prompt("u3"), _reply("a3"),
        ])
        turn = parser.read_turn(path, after_uuid="a1", catch_up=True)
        assert _uuids(turn.entries) == ["u2", "a2", "u3", "a3"]
        assert turn.emit_from == 0 and turn.after_found

    def test_catch_up_gives_up_past_the_limit(self, tmp_path: Path, monkeypatch) -> None:
        monkeypatch.setattr(parser, "_CATCH_UP_LIMIT", 2)
        path = _write(tmp_path / "t.jsonl", [
            _prompt("u1"), _reply("a1"), _prompt("u2"), _reply("a2"), _prompt("u3"), _reply("a3"),
        ])
        turn = parser.read_turn(path, after_uuid="u1", catch_up=True)
        assert _uuids(turn.entries) == ["u3", "a3"] and not turn.after_found


class TestCliText:
    @pytest.mark.parametrize(("text", "expected"), [
        ("<command-name>/cost</command-name>\n<command-args></command-args>", True),
        ("  <local-command-stdout>a\nb</local-command-stdout>\n", True),
        ("[Request interrupted by user]", True),
        ("<command-name>/x</command-name> and some words", False),
        ("<command-name>/x", False),
        ("<other>x</other>", False),
        ("", False),
        ("hello", False),
    ])
    def test_cli_text(self, text: str, expected: bool) -> None:
        assert parser.is_cli_text(text) is expected

    def test_many_tags_then_text_is_fast(self) -> None:
        # A backtracking pattern took seconds on ~24 repeated tags.
        import time

        text = "<command-name>x</command-name>" * 5000 + "!"
        start = time.perf_counter()
        assert not parser.is_cli_text(text)
        assert time.perf_counter() - start < 0.5
