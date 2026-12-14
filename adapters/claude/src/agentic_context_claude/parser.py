# Copyright (c) 2026, Salesforce, Inc.,
# All rights reserved.
# For full license text, see the LICENSE.txt file

"""Read Claude Agent SDK transcript JSONL files.

The turn boundary comes from the transcript's own content, not from a byte
offset kept between calls: the current turn is the last user prompt and
everything after it. Any process can read any conversation's turn, in any
order, with no shared state — so interleaved conversations, a fresh process
resuming a saved transcript, and concurrent Stop hooks all read exactly one
turn.

The file is read backwards in chunks and only as far as the turn's prompt, so
the cost tracks the turn's size, not the transcript's.
"""
from __future__ import annotations

import dataclasses
import json
import logging
import os
from typing import Iterator

logger = logging.getLogger(__name__)

_CHUNK = 64 * 1024


def read_all(path: str) -> list[dict]:
    """Read every entry in a transcript. Skips malformed lines."""
    entries: list[dict] = []
    with open(path, "r") as f:
        for line in f:
            entry = _parse(line)
            if entry is not None:
                entries.append(entry)
    return entries


def read_last_turn(path: str) -> list[dict]:
    """Return the transcript's last turn: its user prompt and every entry after.

    Several prompts in a row, with no model output between them (messages
    queued before the model replied, or a prompt whose turn never produced
    output), are one turn and all returned. Entries the CLI wrote itself
    (see :func:`is_cli_entry`) are not prompts and don't end the scan. A
    transcript with no prompt is returned whole.
    """
    return read_turn(path).entries


# How many entries before the last turn read_turn scans for ``after_uuid``
# when catching up, before giving up (a turn that far back isn't caught up).
_CATCH_UP_LIMIT = 2000


@dataclasses.dataclass(frozen=True)
class Turn:
    """What :func:`read_turn` returns.

    ``entries``: the entries to read, oldest first. ``emit_from``: the index
    of the first entry after ``after_uuid`` (0 when it wasn't found).
    ``after_found``: ``after_uuid`` was found. ``before_uuid``: the uuid of
    the nearest entry before ``entries[0]``, if any was read.
    """

    entries: list[dict]
    emit_from: int = 0
    after_found: bool = False
    before_uuid: str | None = None


def read_turn(
    path: str, *, after_uuid: str | None = None, catch_up: bool = False,
) -> Turn:
    """Read the last turn, with ``emit_from`` just after ``after_uuid``.

    ``after_uuid`` inside the last turn: the turn, ``emit_from`` just after
    it. Otherwise the last turn from 0 (as :func:`read_last_turn`) — unless
    ``catch_up``: then, when ``after_uuid`` lies within ``_CATCH_UP_LIMIT``
    entries before the last turn, every entry after it (the turns between
    are read too). ``catch_up`` without ``after_uuid`` catches up from the
    file's start, within the same limit.
    """
    rev: list[dict] = []
    found_prompt = False
    scan_len: int | None = None   # entries in the last turn, once its start is found
    after_at: int | None = None   # len(rev) when after_uuid was met
    stop: dict | None = None      # the entry the scan stopped at
    lines = _lines_reversed(path)
    for line in lines:
        entry = _parse(line)
        if entry is None:
            continue
        if scan_len is None:
            if is_prompt(entry):
                found_prompt = True
            elif found_prompt and _is_message(entry) and not is_cli_entry(entry):
                scan_len = len(rev)
        if after_uuid and after_at is None and entry.get("uuid") == after_uuid:
            after_at = len(rev)
        if scan_len is not None and (
            not catch_up or (after_uuid and after_at is not None)
            or len(rev) - scan_len >= _CATCH_UP_LIMIT
        ):
            stop = entry
            break
        if scan_len is None and found_prompt and not _is_message(entry):
            continue  # bookkeeping between a turn's prompts isn't read
        rev.append(entry)
    if catch_up and stop is None and not after_uuid:
        return Turn(rev[::-1], 0, True, None)  # from the file's start
    if scan_len is None:
        scan_len = len(rev)
    if after_at is not None and after_at >= scan_len and catch_up:
        unsent = rev[:after_at][::-1]
        sent = _earlier_tool_calls(unsent, stop, lines)
        if sent and sent[-1] is not stop:
            sent.append(stop)  # entries[emit_from - 1] stays the last sent
        return Turn(sent + unsent, len(sent), True, after_uuid)
    turn = _skip_leading_non_prompts(rev[:scan_len][::-1], found_prompt)
    before = next(
        (e["uuid"] for e in rev[len(turn):] + ([stop] if stop else []) if e.get("uuid")),
        None,
    )
    if after_at is None or after_at >= scan_len:
        return Turn(turn, 0, False, before)
    return Turn(turn, max(0, len(turn) - after_at), True, before)


def _tool_ids(entries: list[dict], block_type: str, key: str) -> set[str]:
    ids: set[str] = set()
    for entry in entries:
        content = (entry.get("message") or {}).get("content")
        if isinstance(content, list):
            ids.update(
                b[key] for b in content
                if isinstance(b, dict) and b.get("type") == block_type and b.get(key)
            )
    return ids


def _earlier_tool_calls(
    unsent: list[dict], stop: dict | None, lines: Iterator[str],
) -> list[dict]:
    """The already-sent entries that make the tool calls whose results are in
    ``unsent``, oldest first: read (not sent again) so each result keeps
    its tool's name. ``stop`` is the last sent entry; ``lines`` continue
    the backwards read before it, up to ``_CATCH_UP_LIMIT`` entries."""
    missing = _tool_ids(unsent, "tool_result", "tool_use_id") - _tool_ids(
        unsent, "tool_use", "id",
    )
    calls: list[dict] = []
    read = 0
    candidates = [stop] if stop else []
    while missing:
        if candidates:
            entry = candidates.pop()
        else:
            if read >= _CATCH_UP_LIMIT:
                break
            line = next(lines, None)
            if line is None:
                break
            read += 1
            entry = _parse(line)
            if entry is None:
                continue
        if entry.get("type") != "assistant":
            continue
        found = _tool_ids([entry], "tool_use", "id") & missing
        if found:
            calls.append(entry)
            missing -= found
    return calls[::-1]


def _skip_leading_non_prompts(turn: list[dict], found_prompt: bool) -> list[dict]:
    """Start the turn at its first prompt (drop non-message and CLI entries
    read past it while looking for the previous turn)."""
    if not found_prompt:
        return turn
    for i, entry in enumerate(turn):
        if is_prompt(entry):
            return turn[i:]
    return turn


@dataclasses.dataclass(frozen=True)
class History:
    """What a conversation already holds, read from its transcript.

    ``replied``: the model has answered in this conversation before (so this
    is not its first turn). ``attached``: the text of every hook
    ``additionalContext`` the model can still see — those since the last
    compaction — newest first.
    """

    replied: bool = False
    attached: tuple[str, ...] = ()


# Substrings that pick out the few lines read_history parses; every other
# line is skipped without being decoded as JSON.
_COMPACT_BOUNDARY = '"compact_boundary"'
_HOOK_CONTEXT = '"hook_additional_context"'
_ASSISTANT = '"assistant"'


def read_history(path: str) -> History:
    """Read what the conversation in ``path`` already holds (see :class:`History`).

    Reads backwards to the last compaction, or the whole file if there is
    none. A missing file is an empty conversation. Lets a process that has
    never seen this conversation (a resumed transcript, another pod) tell
    whether this is its first turn and what hook context it already carries.
    """
    attached: list[str] = []
    replied = False
    try:
        for line in _lines_reversed(path):
            if _COMPACT_BOUNDARY in line:
                entry = _parse(line)
                if entry and entry.get("type") == "system" \
                        and entry.get("subtype") == "compact_boundary":
                    # Earlier context was summarised away; earlier turns exist.
                    return History(replied=True, attached=tuple(attached))
            if _HOOK_CONTEXT in line:
                entry = _parse(line)
                attachment = entry.get("attachment") if entry else None
                if isinstance(attachment, dict) \
                        and attachment.get("type") == "hook_additional_context":
                    content = attachment.get("content")
                    if isinstance(content, str):
                        content = [content]
                    if isinstance(content, list):
                        attached.extend(c for c in content if isinstance(c, str))
            elif not replied and _ASSISTANT in line:
                entry = _parse(line)
                if entry and entry.get("type") == "assistant" and _is_message(entry):
                    replied = True
    except FileNotFoundError:
        return History()
    return History(replied=replied, attached=tuple(attached))


def is_prompt(entry: dict) -> bool:
    """A user prompt: a main-conversation user entry that isn't a tool result.

    Excludes entries the CLI wrote (:func:`is_cli_entry`), compaction
    summaries (``isCompactSummary``) and subagent conversations
    (``isSidechain``).
    """
    if entry.get("type") != "user" or not _is_message(entry):
        return False
    if entry.get("isCompactSummary") or is_cli_entry(entry):
        return False
    content = (entry.get("message") or {}).get("content")
    if isinstance(content, str):
        return True
    if isinstance(content, list):
        return not any(
            isinstance(b, dict) and b.get("type") == "tool_result" for b in content
        )
    return False


# Tags the CLI wraps slash commands and local command output in.
_CLI_TAG_NAMES = (
    "command-name", "command-message", "command-args",
    "local-command-stdout", "local-command-stderr",
)


def _only_cli_tags(text: str) -> bool:
    """``text`` is one or more CLI tags (whitespace around them aside).

    A scan, not a regex: a backtracking pattern takes exponential time on
    repeated tags followed by other text."""
    pos, end = 0, len(text)
    found = False
    while True:
        while pos < end and text[pos].isspace():
            pos += 1
        if pos == end:
            return found
        for name in _CLI_TAG_NAMES:
            opening = f"<{name}>"
            if text.startswith(opening, pos):
                close = text.find(f"</{name}>", pos + len(opening))
                if close < 0:
                    return False
                pos = close + len(name) + 3
                found = True
                break
        else:
            return False


_INTERRUPTED = "[Request interrupted by user"


def is_cli_text(text: str) -> bool:
    """Text the CLI wrote into a user entry, not something the user typed:
    an interruption notice or slash-command / local-command tags."""
    return text.lstrip().startswith(_INTERRUPTED) or _only_cli_tags(text)


def is_cli_entry(entry: dict) -> bool:
    """A user entry the CLI wrote: ``isMeta`` (skill text, reminders), an
    interruption notice, or only slash-command / local-command tags. Not a
    prompt and not a user message."""
    if entry.get("type") != "user":
        return False
    if entry.get("isMeta"):
        return True
    content = (entry.get("message") or {}).get("content")
    if isinstance(content, str):
        return is_cli_text(content)
    if isinstance(content, list) and content:
        return all(
            isinstance(b, dict) and b.get("type") == "text"
            and is_cli_text(b.get("text") or "")
            for b in content
        )
    return False


def _is_message(entry: dict) -> bool:
    """A main-conversation user or assistant entry (not CLI bookkeeping)."""
    return entry.get("type") in ("user", "assistant") and not entry.get("isSidechain")


def _parse(line: str) -> dict | None:
    line = line.strip()
    if not line:
        return None
    try:
        entry = json.loads(line)
    except json.JSONDecodeError:
        logger.warning("Skipping malformed line in transcript")
        return None
    return entry if isinstance(entry, dict) else None


def _lines_reversed(path: str) -> Iterator[str]:
    """Yield the file's lines last to first, reading backwards in chunks."""
    with open(path, "rb") as f:
        pos = f.seek(0, os.SEEK_END)
        tail = b""
        while pos > 0:
            size = min(_CHUNK, pos)
            pos -= size
            f.seek(pos)
            lines = (f.read(size) + tail).split(b"\n")
            # lines[0] may be cut mid-line; keep it for the next chunk.
            tail = lines[0]
            for raw in reversed(lines[1:]):
                yield raw.decode("utf-8", errors="replace")
        yield tail.decode("utf-8", errors="replace")
