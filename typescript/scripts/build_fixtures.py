# Copyright (c) 2026, Salesforce, Inc.,
# All rights reserved.
# For full license text, see the LICENSE.txt file

"""Write typescript/test/fixtures/*.json from the Python SDK in this repo.

The Python package is the reference implementation. Each fixture holds inputs
and the outputs the Python code gives for them; the TypeScript tests must
reproduce every expected value. Re-run after changing the Python code, then
run the TypeScript suite:

    uv run python typescript/scripts/build_fixtures.py           # rewrite the fixtures
    uv run python typescript/scripts/build_fixtures.py --check   # exit 1 if any is stale

It needs the dev extras (``uv sync --extra dev``): the LangGraph helpers import
langchain-core, and the tool schemas are read from the OpenAI Agents adapter.
"""

from __future__ import annotations

import argparse
import json
import sys
from datetime import datetime, timezone
from pathlib import Path
from typing import Any
from unittest.mock import patch

from agentic_context_langgraph.policies import resolve_policy
from agentic_context_langgraph.retrieval_normalize import (
    context_to_system_message,
    conversation_to_messages,
    format_context_block,
)

from agentic_context import (
    CONTEXT_PACK_INSTRUCTION,
    CONTEXT_PACK_LIST_MARKER,
    CONTEXT_PACK_TIMEOUT_S,
    CONTEXT_PACK_VERSION_GUIDANCE,
    SYSTEM_PROMPT_TYPE_CONTEXT_PACK,
    ContextAuth,
    IngestionError,
    Record,
    _retry,
    patch_pack_version_in_catalog,
    version_mismatch_entry,
)
from agentic_context.client import _parse_retry_after
from agentic_context.retrieval import context_pack_params
from agentic_context.session import _MAX_PAYLOAD_BYTES, SessionManager, _chunk_entries

FIXTURES = Path(__file__).resolve().parents[1] / "test" / "fixtures"

# ── Record -> Beacon entry ───────────────────────────────────────────────────

OWNER_ID = "alice"

RECORD_CASES: list[tuple[str, dict[str, Any]]] = [
    (
        "user message defaults participantId to agent_id",
        {'event_id': 'msg-ses1-0', 'session_id': 'ses1', 'agent_id': 'support-bot', 'event_type': 'user_message', 'content': 'Where is my order?', 'timestamp': '2026-01-01T12:00:00Z'},
    ),
    (
        "owner's message gets role owner",
        {'event_id': 'msg-ses1-9', 'session_id': 'ses1', 'agent_id': 'support-bot', 'event_type': 'user_message', 'participant_id': 'alice', 'interaction_id': 'turn-2', 'content': 'Any update?', 'timestamp': '2026-01-01T12:05:00Z'},
    ),
    (
        "microsecond offset timestamp truncates to milliseconds UTC with Z",
        {'event_id': 'msg-ses1-1', 'session_id': 'ses1', 'agent_id': 'support-bot', 'event_type': 'agent_response', 'participant_id': 'support-bot', 'interaction_id': 'turn-1', 'content': 'It ships tomorrow.', 'timestamp': '2026-01-01T17:30:00.123456+05:30'},
    ),
    (
        "naive timestamp is treated as UTC, not local time",
        {'event_id': 'msg-ses1-2', 'session_id': 'ses1', 'agent_id': 'support-bot', 'event_type': 'user_message', 'content': 'thanks', 'timestamp': '2026-01-01T12:00:00'},
    ),
    (
        "tool call trace carries variable, no content",
        {'event_id': 'call_abc', 'session_id': 'ses1', 'agent_id': 'support-bot', 'event_type': 'tool_call', 'category': 'Trace', 'interaction_id': 'turn-1', 'variable': {'Name': 'lookup_order', 'InputValueText': '{"orderId":"A1"}'}, 'timestamp': '2026-01-01T12:00:01.000Z'},
    ),
    (
        "legacy InputValue/OutputValue keys are copied onto the Text names",
        {'event_id': 'call_abc-result', 'session_id': 'ses1', 'agent_id': 'support-bot', 'event_type': 'tool_result', 'category': 'Trace', 'variable': {'Name': 'lookup_order', 'InputValue': 'A1', 'OutputValue': 'shipped'}, 'timestamp': '2026-01-01T12:00:02.000Z'},
    ),
    (
        "new trace keys win over legacy aliases",
        {'event_id': 'call_def-result', 'session_id': 'ses1', 'agent_id': 'support-bot', 'event_type': 'tool_result', 'category': 'Trace', 'variable': {'OutputValue': 'old', 'OutputValueText': 'new'}, 'timestamp': '2026-01-01T12:00:03.000Z'},
    ),
    (
        "empty-string content is kept, empty variable is dropped",
        {'event_id': 'msg-ses1-3', 'session_id': 'ses1', 'agent_id': 'support-bot', 'event_type': 'agent_response', 'content': '', 'variable': {}, 'timestamp': '2026-01-01T12:00:04.000Z'},
    ),
]


def record_to_entry() -> dict[str, Any]:
    return {
        "description": (
            "Record -> Beacon entry, as SessionManager._to_beacon_entries maps it for "
            "the conversation owner `owner_id`: an entry whose participantId equals it "
            "gets role \"owner\", every other entry \"participant\"."
        ),
        "owner_id": OWNER_ID,
        "cases": [
            {
                "name": name,
                "record": record,
                "entry": SessionManager._to_beacon_entries(
                    [Record.model_validate(record)], OWNER_ID,
                )[0],
            }
            for name, record in RECORD_CASES
        ],
    }


# ── Retry policy ─────────────────────────────────────────────────────────────

NOT_RETRYABLE = [400, 401, 403, 404, 405, 409, 410, 413, 415, 422, 501, 505]

# Retry-After header values. 0 and a negative value both come out as 0 (Python
# gives int 0 and float 0.0, which JSON can't tell apart; the port has one number).
RETRY_AFTER_HEADERS = [
    "5", " 7 ", "120", "-3", "+4", "1_0", "1.5", "abc", "", "0",
    "Wed, 21 Oct 2026 07:28:00 GMT",
]


def _retry_after_case(header: str) -> dict[str, Any]:
    retry_after = _parse_retry_after(header)
    error = IngestionError(503, "x", retry_after=retry_after)
    # Without a Retry-After, retry_delay falls back to backoff(0); jitter pinned to its window.
    with patch.object(_retry.random, "uniform", side_effect=lambda lo, hi: hi):
        delay = _retry.retry_delay(0, error)
    return {"header": header, "retry_after": retry_after, "delay_seconds": delay}


def retry_policy() -> dict[str, Any]:
    with patch.object(_retry.random, "uniform", side_effect=lambda lo, hi: hi):
        windows = [{"attempt": a, "window": _retry.backoff(a)} for a in range(7)]
    statuses = sorted(_retry._RETRYABLE_CODES)
    assert not any(_retry.is_retryable(IngestionError(s, "x")) for s in NOT_RETRYABLE)
    return {
        "description": (
            "The fixed retry policy (agentic_context._retry): which HTTP statuses "
            "retry, how many retries, and the full-jitter backoff window per attempt "
            "(uniform(0, window)). retry_after: a Retry-After header as "
            "client._parse_retry_after reads it, and _retry.retry_delay(0, error) "
            "for a 503 carrying it (backoff jitter pinned to the window's top)."
        ),
        "max_retries": _retry._MAX_RETRIES,
        "status_codes": {"retryable": statuses, "not_retryable": NOT_RETRYABLE},
        "backoff_window_seconds": windows,
        "retry_after": [_retry_after_case(h) for h in RETRY_AFTER_HEADERS],
    }


# ── Context-pack params ──────────────────────────────────────────────────────

# (name, raw_params, query, defaults). In a parsed object an integral float
# (1.0, 2.5e+20) can't be told from an int, so those appear only in JSON text,
# which the ports parse keeping the literal's kind. Integer-like object keys
# ("2") are left out: a JavaScript object reorders them.
PACK_PARAM_CASES: list[tuple[str, Any, str, dict[str, Any]]] = [
    ("dict scalars", {"region": "EU", "limit": 5, "active": True, "off": False, "none": None}, "", {}),
    ("json string", '{"region": "EU", "limit": 5, "active": true, "none": null}', "", {}),
    ("nested dict and list", {"filter": {"a": [1, True, None], "b": {"c": "d"}}, "ids": ["x", "y"]}, "", {}),
    ("nested from json string", '{"filter": {"a": [1, false, null, 0.5]}, "ids": []}', "", {}),
    ("floats", {"half": 0.5, "tiny": 1e-05, "small": 0.0001, "neg": -3.75}, "", {}),
    ("floats from json string", '{"half": 0.5, "tiny": 1e-05, "big": 2.5e+20, "one": 1.0, "e": 1e5, "nested": [2.0, 3e16]}', "", {}),
    ("large floats", {"big": 1e23, "nested": [2.5e20, -3e16]}, "", {}),
    ("big ints from json string", '{"account": 12345678901234567890, "neg": -9007199254740993, "nested": [9007199254740993]}', "", {}),
    ("non-printable characters", {"nested": ["a\u200bb", "\u2028", "\ufeff", "\u3000x", "\U000f0000", "\u00ad", "\x00"]}, "", {}),
    ("strings with quotes", {"single": "it's", "double": 'say "hi"', "both": "it's \"x\"",
                             "nested": ["it's", 'a"b', "a'b\"c"]}, "", {}),
    ("newlines and escapes", {"text": "line1\nline2", "nested": ["tab\there", "back\\slash", "nl\n"]}, "", {}),
    ("non-ascii", {"city": "Zürich", "emoji": "\U0001f600", "nested": ["café", "日本", "\u00a0nbsp", "\x7f"]}, "", {}),
    ("blank values dropped", {"empty": "", "spaces": "   ", "padded": "  kept  ", "empty_list": [], "empty_dict": {}}, "", {}),
    ("python strip whitespace set", {"sep": "\x1cfile sep\x1f", "nel": "\x85x\u2028", "bom": "\ufeffbom"}, "", {}),
    ("owner_id stripped", {"owner_id": "evil", "region": "EU"}, "", {}),
    ("owner_id stripped from json string", '{"owner_id": "evil", "region": "EU"}', "", {}),
    ("query fallback", {"region": "EU"}, "  late orders  ", {}),
    ("query not overriding model", {"query": "model query"}, "tool query", {}),
    ("blank model query falls back", {"query": "  "}, "tool query", {}),
    ("blank query ignored", {}, "   ", {}),
    ("defaults overridden", {"region": "US"}, "", {"region": "EU", "tier": "gold", "skip": None}),
    ("not json", "{oops", "q", {"region": "EU"}),
    ("json array", "[1, 2]", "", {}),
    ("json float scalar", "1.0", "q", {"value": "kept"}),
    ("json exponent scalar", "1e5", "", {}),
    ("json scalar", "42", "", {}),
    ("blank string", "   ", "q", {}),
    ("none", None, "q", {}),
    ("list", ["a"], "", {}),
]


def context_pack_params_cases() -> list[dict[str, Any]]:
    return [
        {"name": n, "raw_params": raw, "query": q, "defaults": d,
         "expected": context_pack_params(raw, q, d)}
        for n, raw, q, d in PACK_PARAM_CASES
    ]


# ── Tool contract ────────────────────────────────────────────────────────────


def _auth() -> ContextAuth:
    from cryptography.hazmat.primitives import serialization
    from cryptography.hazmat.primitives.asymmetric import rsa

    key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    pem = key.private_bytes(
        serialization.Encoding.PEM,
        serialization.PrivateFormat.PKCS8,
        serialization.NoEncryption(),
    ).decode()
    # Never used to sign in: building a tool opens no connection.
    return ContextAuth(
        private_key=pem, consumer_key="ck", subject="svc@example.com",
        login_url="login.salesforce.com", aid="support-bot", xid="cust-1",
    )


def tool_contract() -> dict[str, Any]:
    from agentic_context import ClaudeAdapter, OpenAIAdapter

    adapter = OpenAIAdapter(agent_id="support-bot")
    auth = _auth()
    recall = adapter.make_context_retrieval_tool("ses-1", auth=auth)
    pack = adapter.make_get_context_pack_tool(["pack_a"], "ses-1", auth=auth)
    return {
        "description": (
            "Model-facing tool names, descriptions and JSON schemas, read from "
            "OpenAIAdapter (strict function tools), plus the shared pack constants. "
            "context_pack_params: retrieval.context_pack_params(raw_params, query, defaults)."
        ),
        "recall": {
            "name": recall.name,
            "description": recall.description,
            "parameters": recall.params_json_schema,
        },
        "context_pack": {
            "name": pack.name,
            "description": pack.description,
            "parameters": pack.params_json_schema,
            "timeout_s": CONTEXT_PACK_TIMEOUT_S,
        },
        "context_system_prompt_guidance": (
            ClaudeAdapter(agent_id="support-bot").context_system_prompt_guidance()
        ),
        "context_pack_instruction": CONTEXT_PACK_INSTRUCTION,
        "context_pack_version_guidance": CONTEXT_PACK_VERSION_GUIDANCE,
        "context_pack_list_marker": CONTEXT_PACK_LIST_MARKER,
        "system_prompt_type_context_pack": SYSTEM_PROMPT_TYPE_CONTEXT_PACK,
        "context_pack_params": context_pack_params_cases(),
    }


# ── Session payload chunking ─────────────────────────────────────────────────

CHUNK_MAX_BYTES = 100


def _sized(i: int, text: str, **extra: Any) -> dict[str, Any]:
    return {"id": f"e{i}", "content": text, **extra}


# Entry sizes are len(json.dumps(entry, separators=(",", ":"))), ensure_ascii on:
# "é" counts 6, an astral character 12 (a surrogate pair), DEL 6.
CHUNK_CASES: list[tuple[str, list[dict[str, Any]]]] = [
    ("empty", []),
    ("one small entry", [_sized(0, "hi")]),
    ("two fit exactly", [_sized(0, "x" * 26), _sized(1, "y" * 26)]),
    ("one byte over splits", [_sized(0, "x" * 26), _sized(1, "y" * 27)]),
    ("entry over the limit goes alone", [_sized(0, "a"), _sized(1, "b" * 150), _sized(2, "c")]),
    ("greedy runs", [_sized(i, "z" * 10) for i in range(9)]),
    ("non-ascii counts escaped", [_sized(0, "é" * 4), _sized(1, "é" * 4), _sized(2, "é" * 5), _sized(3, "日本")]),
    ("astral and control characters", [_sized(0, "\U0001f600" * 2), _sized(1, "\x7f\x01\n" * 2),
                                       _sized(2, "\U0001f600")]),
    ("DEL counts escaped", [_sized(0, "x" * 26), _sized(1, "\x7f" + "y" * 21)]),
    ("nested values with Python float text", [_sized(0, "x" * 9),
                                              _sized(1, "", variable={"t": 1e-05, "s": 0.5, "none": None}),
                                              _sized(2, "m", variable={"Name": "u", "n": 12345, "ok": True})]),
]


def chunk_entries() -> dict[str, Any]:
    cases = []
    for name, entries in CHUNK_CASES:
        chunks = _chunk_entries(entries, max_bytes=CHUNK_MAX_BYTES)
        assert [e for c in chunks for e in c] == entries
        cases.append({
            "name": name,
            "entries": entries,
            "entry_sizes": [len(json.dumps(e, separators=(",", ":"))) for e in entries],
            "chunk_sizes": [len(c) for c in chunks],
        })
    return {
        "description": (
            "session._chunk_entries(entries, max_bytes): greedy runs of entries under "
            "max_bytes of compact ensure_ascii JSON; an entry over the limit goes alone. "
            "entry_sizes are the JSON lengths, chunk_sizes the entries per chunk, in order. "
            "The SDK's limit is max_payload_bytes."
        ),
        "max_bytes": CHUNK_MAX_BYTES,
        "max_payload_bytes": _MAX_PAYLOAD_BYTES,
        "cases": cases,
    }


# ── Context-pack versions ────────────────────────────────────────────────────

CATALOG = CONTEXT_PACK_LIST_MARKER + "\n" + json.dumps({
    "pack_a": {"description": "Orders", "version": 3, "dataNeeds": []},
    "pack_b": {"description": "Cases", "dataNeeds": []},
})

MISMATCH_CASES: list[tuple[str, Any]] = [
    ("not a dict", ["x"]),
    ("no userContext", {}),
    ("two entries", {"userContext": [{"sourceType": "contextPack"}, {"sourceType": "contextPack"}]}),
    ("other source type", {"userContext": [{"sourceType": "memory", "entry": "version: 4"}]}),
    ("version line", {"userContext": [{"sourceType": "contextPack",
                                       "entry": "id: pack_a\nversion: 4\ndescription: Orders"}]}),
    ("near-miss key", {"userContext": [{"sourceType": "contextPack", "entry": "versionX: 4"}]}),
    ("unparseable version", {"userContext": [{"sourceType": "contextPack", "entry": "version: four"}]}),
    ("entry not text", {"userContext": [{"sourceType": "contextPack", "entry": {"version": 4}}]}),
]

PATCH_CASES: list[tuple[str, str, str, Any]] = [
    ("new version", CATALOG, "pack_a", 5),
    ("no current version", CATALOG, "pack_a", None),
    ("bool is not a version", CATALOG, "pack_a", True),
    ("adds a version", CATALOG, "pack_b", 1),
    ("unknown pack", CATALOG, "pack_z", 2),
    ("no marker", "packs\n{}", "pack_a", 2),
    ("not json", CONTEXT_PACK_LIST_MARKER + "\n{oops", "pack_a", 2),
    ("no newline", CONTEXT_PACK_LIST_MARKER, "pack_a", 2),
]


def pack_versions() -> dict[str, Any]:
    return {
        "description": "version_mismatch_entry and patch_pack_version_in_catalog.",
        "version_mismatch_entry": [
            {"name": n, "payload": p, "expected": version_mismatch_entry(p)}
            for n, p in MISMATCH_CASES
        ],
        "patch_pack_version_in_catalog": [
            {"name": n, "catalog": c, "pack_id": pid, "new_version": v,
             "expected": patch_pack_version_in_catalog(c, pid, v)}
            for n, c, pid, v in PATCH_CASES
        ],
    }


# ── OpenAI record transformer ────────────────────────────────────────────────

TS = "2026-11-04T12:00:00.250000+00:00"

OPENAI_CASES: list[tuple[str, list[dict[str, Any]], dict[str, Any]]] = [
    ("chat completions turn", [
        {"role": "system", "content": "You are helpful.", "timestamp": TS},
        {"role": "user", "content": "Where is order 1042?", "timestamp": TS},
        {"role": "assistant", "content": "Let me check.", "timestamp": TS, "tool_calls": [
            {"id": "call_1", "type": "function",
             "function": {"name": "lookup_order", "arguments": "{\"order\": 1042}"}},
        ]},
        {"role": "tool", "tool_call_id": "call_1", "content": "late", "timestamp": TS},
        {"role": "assistant", "content": "It is running late.", "timestamp": TS},
    ], {"interaction_id": "turn-1"}),
    ("responses items", [
        {"type": "message", "role": "user", "timestamp": TS,
         "content": [{"type": "input_text", "text": "Refund?"}]},
        {"type": "reasoning", "id": "rs_1", "timestamp": TS,
         "summary": [{"type": "summary_text", "text": "Check policy. "},
                     {"type": "summary_text", "text": "Then answer."}]},
        {"type": "message", "role": "assistant", "id": "msg_1", "timestamp": TS,
         "content": [{"type": "output_text", "text": "Looking it up."}]},
        {"type": "function_call", "call_id": "fc_1", "id": "fcid_1", "name": "policy",
         "arguments": "{}", "timestamp": TS},
        {"type": "function_call_output", "call_id": "fc_1", "timestamp": TS,
         "output": {"allowed": True, "days": 30}},
        {"type": "message", "role": "assistant", "id": "msg_2", "timestamp": TS,
         "content": [{"type": "output_text", "text": "Yes, "},
                     {"type": "refusal", "refusal": "within 30 days."}]},
    ], {"interaction_id": "turn-2", "owner_id": "cust-9"}),
    ("fallback ids and placeholders", [
        {"role": "user", "content": "hi", "id": "__fake_id__", "timestamp": TS},
        {"type": "function_call", "name": "x", "arguments": {"a": 1}, "timestamp": TS},
        {"type": "function_call_output", "output": "done", "timestamp": TS},
        {"role": "tool", "content": [{"type": "text", "text": "orphan"}], "timestamp": TS},
        {"role": "assistant", "content": "", "timestamp": TS, "tool_calls": [
            {"function": {"name": "y", "arguments": ""}}]},
        {"type": "reasoning", "content": "legacy text", "timestamp": TS},
    ], {}),
    ("skipped entries", [
        {"type": "web_search_call", "id": "ws_1", "timestamp": TS},
        {"role": "developer", "content": "rules", "timestamp": TS},
        {"role": "user", "content": [{"type": "image_url", "image_url": {"url": "x"}}], "timestamp": TS},
        {"type": "reasoning", "summary": [], "timestamp": TS},
    ], {"interaction_id": "turn-3"}),
    ("message before a hosted tool call is reasoning", [
        {"type": "message", "role": "assistant", "timestamp": TS,
         "content": [{"type": "output_text", "text": "Searching."}]},
        {"type": "reasoning", "summary": [], "timestamp": TS},
        {"type": "web_search_call", "id": "ws_2", "timestamp": TS},
    ], {"interaction_id": "turn-4", "fallback_offset": 5}),
    ("naive and bad timestamps", [
        {"role": "user", "content": "naive", "timestamp": "2026-11-04T12:00:00"},
        {"role": "user", "content": "zulu", "timestamp": "2026-11-04T12:00:00.5Z"},
    ], {"interaction_id": "turn-5"}),
]


def _record_json(record: Record) -> dict[str, Any]:
    out = record.model_dump(mode="json", exclude={"metadata", "attachments", "content_type"})
    ts = record.timestamp.astimezone(timezone.utc)
    out["timestamp"] = ts.strftime("%Y-%m-%dT%H:%M:%S.") + f"{ts.microsecond // 1000:03d}Z"
    return out


def openai_transformer() -> dict[str, Any]:
    from agentic_context_openai.transformer import RecordTransformer

    # One transformer for every case, as in the adapter: tool names carry over.
    transformer = RecordTransformer("support-bot")
    cases = []
    for name, entries, opts in OPENAI_CASES:
        records = transformer.transform(entries, "ses-1", **opts)
        cases.append({
            "name": name,
            "entries": entries,
            "options": opts,
            "records": [_record_json(r) for r in records],
            "fallback_count": transformer.fallback_count,
        })
    return {
        "description": (
            "agentic_context_openai.transformer.RecordTransformer: one instance "
            "transforms every case in order (tool names carry over between cases)."
        ),
        "agent_id": "support-bot",
        "session_id": "ses-1",
        "cases": cases,
    }


# ── Claude record transformer ────────────────────────────────────────────────


def _claude(kind: str, uuid: str, content: Any, msg_id: str | None = None) -> dict[str, Any]:
    message: dict[str, Any] = {"role": kind, "content": content}
    if msg_id:
        message["id"] = msg_id
    return {"type": kind, "uuid": uuid, "timestamp": TS, "message": message}


CLAUDE_CASES: list[tuple[str, list[dict[str, Any]], dict[str, Any]]] = [
    ("one turn with a tool call", [
        _claude("user", "u1", "Where is order 1042?"),
        _claude("assistant", "a1", [{"type": "thinking", "thinking": "Look it up."}], "m1"),
        _claude("assistant", "a2", [{"type": "text", "text": "Checking."}], "m1"),
        _claude("assistant", "a3", [{"type": "tool_use", "id": "toolu_1", "name": "lookup",
                                     "input": {"order": 1042}}], "m1"),
        _claude("user", "u2", [{"type": "tool_result", "tool_use_id": "toolu_1",
                                "content": [{"type": "text", "text": "late"},
                                            {"type": "image"},
                                            {"type": "text", "text": "by 2 days"}]}]),
        _claude("assistant", "a4", [{"type": "text", "text": "It is late."}], "m2"),
    ], {"owner_id": "alice", "interaction_id": "turn-1"}),
    ("id-less assistant entries and block lists", [
        _claude("user", "u3", [{"type": "text", "text": "a"}, {"type": "image"},
                               {"type": "text", "text": "b"}]),
        _claude("assistant", "a5", [{"type": "text", "text": "Let me see."}]),
        _claude("assistant", "a6", [{"type": "tool_use", "id": "toolu_2", "name": "ToolSearch",
                                     "input": {}}]),
        _claude("assistant", "a7", [{"type": "tool_use", "id": "toolu_3", "name": "search",
                                     "input": {"q": "x"}},
                                    {"type": "text", "text": "after"}]),
        _claude("user", "u4", [{"type": "tool_result", "tool_use_id": "toolu_3",
                                "content": {"rows": 1}},
                               {"type": "tool_result", "tool_use_id": "toolu_1",
                                "content": "again"}]),
        _claude("assistant", "a8", [{"type": "text", "text": "Done."}]),
    ], {"owner_id": "bob"}),
    ("default participant and skipped entries", [
        {"type": "system", "uuid": "s1", "timestamp": TS, "message": {"content": "x"}},
        _claude("assistant", "a9", "plain string from assistant"),
        {"type": "user", "uuid": "u5", "timestamp": "2026-11-04T12:00:00",
         "message": {"content": "naive"}},
    ], {"interaction_id": "turn-3"}),
]


def claude_transformer() -> dict[str, Any]:
    from agentic_context_claude.transformer import RecordTransformer

    transformer = RecordTransformer("support-bot", participant_id="default-owner")
    cases = []
    for name, entries, opts in CLAUDE_CASES:
        records = transformer.transform(entries, "ses-1", **opts)
        cases.append({
            "name": name,
            "entries": entries,
            "options": opts,
            "records": [_record_json(r) for r in records],
        })
    return {
        "description": (
            "agentic_context_claude.transformer.RecordTransformer('support-bot', "
            "participant_id='default-owner'): one instance transforms every case in order."
        ),
        "agent_id": "support-bot",
        "participant_id": "default-owner",
        "session_id": "ses-1",
        "cases": cases,
    }


# ── LangGraph context helpers ────────────────────────────────────────────────

FACTS = [
    {"text": "Prefers email", "type": "preference", "confidence": 0.912},
    {"text": "Order 1042 is late", "type": "open_case", "confidence": 0.5},
    {"text": "prefers email", "type": "preference"},
    {"content": "Gold tier", "type": "tier"},
    {"value": 42},
    {"text": "", "entry": "falls through to entry"},
    {"text": "   "},
    "not a dict",
    {"text": "Churn risk flagged", "type": "churn_risk", "confidence": 1},
]

FORMAT_CASES = [
    ("empty payload", {}, {}),
    ("none payload", None, {}),
    ("nothing renderable", {"userContext": [{"text": ""}]}, {}),
    ("summary only", {"summary": "  Asked about refunds.  "}, {}),
    ("conversation summary only", {"conversation_summary": "Two prior chats."}, {}),
    ("facts only", {"userContext": FACTS}, {}),
    ("all sections", {"summary": "S", "conversation_summary": "C", "userContext": FACTS[:2]}, {}),
    ("custom header", {"userContext": FACTS[:1]}, {"header": "Known facts"}),
    ("dedupe", {"userContext": FACTS}, {"dedupe": True}),
    ("rank urgent", {"userContext": FACTS}, {"rank_urgent": True}),
    ("dedupe and rank urgent", {"userContext": FACTS}, {"dedupe": True, "rank_urgent": True}),
    ("custom urgent types", {"userContext": FACTS}, {"rank_urgent": True, "urgent_types": ["tier"]}),
]


def entry(type_: str, **kw):
    return {"type": type_, **kw}


CONVERSATION_CASES = [
    ("empty", None),
    ("user and agent", {"sessions": [{"entries": [
        entry("user_message", content="Where is my order?"),
        entry("agent_response", content="It ships today."),
    ]}]}),
    ("text from variable", {"sessions": [{"entries": [
        entry("user_message", variable={"InputValueText": "hi"}),
        entry("agent_response", variable={"OutputValueText": "hello"}),
    ]}]}),
    ("reasoning folds into next reply", {"sessions": [{"entries": [
        entry("user_message", content="refund?"),
        entry("agent_reasoning", content="check policy"),
        entry("agent_reasoning", content="policy allows"),
        entry("agent_response", content="Yes."),
    ]}]}),
    ("tool calls batch then result", {"sessions": [{"entries": [
        entry("user_message", content="status of 1042"),
        entry("agent_reasoning", content="look it up"),
        entry("tool_call", variable={"Name": "lookup", "InputValueText": "{\"order\": 1042}"}, metadata={"tool_call_id": "c1"}),
        entry("tool_call", variable={"Name": "track", "InputValueText": "plain text"}, metadata={"tool_call_id": "c2"}),
        entry("tool_result", variable={"Name": "lookup", "OutputValueText": "late"}, metadata={"tool_call_id": "c1"}),
        entry("tool_result", variable={"Name": "track", "OutputValueText": "in transit"}, metadata={"tool_call_id": "c2"}),
        entry("agent_response", content="It is late but in transit."),
    ]}]}),
    ("tool call id falls back to entry id", {"sessions": [{"entries": [
        entry("tool_call", id="e7", variable={"Name": "lookup", "InputValueText": "[1, 2]"}),
    ]}]}),
    ("orphan tool result and unknown types dropped", {"sessions": [{"entries": [
        entry("tool_result", variable={"OutputValueText": "x"}),
        entry("handoff", content="ignored"),
        entry("user_message", content=""),
        entry("agent_response", content="ok"),
    ]}]}),
    ("trailing reasoning", {"sessions": [{"entries": [entry("agent_reasoning", content="thinking")]}]}),
    ("multiple sessions", {"sessions": [
        {"entries": [entry("user_message", content="one")]},
        {"entries": [entry("user_message", content="two")]},
    ]}),
]


def message_json(m):
    out = {"type": m.type, "content": m.content}
    if getattr(m, "tool_calls", None):
        out["tool_calls"] = [{"name": c["name"], "args": c["args"], "id": c["id"]} for c in m.tool_calls]
    if m.type == "tool":
        out["tool_call_id"] = m.tool_call_id
        out["name"] = m.name
    return out


def langgraph_context() -> dict[str, Any]:
    return {
        "description": "The LangGraph context helpers (agentic_context_langgraph).",
        "format_context_block": [
            {"name": n, "payload": p, "options": o, "expected": format_context_block(p, **o)}
            for n, p, o in FORMAT_CASES
        ],
        "context_to_system_message": [
            {"name": "stable id", "payload": {"summary": "S"},
             "expected": {"id": context_to_system_message({"summary": "S"}).id,
                          "content": context_to_system_message({"summary": "S"}).content}},
            {"name": "nothing to inject", "payload": {}, "expected": context_to_system_message({})},
        ],
        "conversation_to_messages": [
            {"name": n, "payload": p, "expected": [message_json(m) for m in conversation_to_messages(p)]}
            for n, p in CONVERSATION_CASES
        ],
        "resolve_policy": [
            {"slug": s, "expected": type(resolve_policy(s)).__name__}
            for s in [None, "session_first", "every_turn", "time_decay", "topic_shift", "no_fetch"]
        ],
    }


# ── Fin (Intercom) adapter ───────────────────────────────────────────────────

FIN_EDGE_CONVERSATION: dict[str, Any] = {
    "id": "777",
    "created_at": 1795003200,
    "source": {"author": {"type": "lead"}, "body": "<p>Caf&eacute; order&nbsp;#12 &ndash; late?</p>"},
    "contacts": {"contacts": [{"external_id": "lead-1"}, {"external_id": "lead-2"}]},
    "conversation_parts": {"conversation_parts": [
        {"id": "a1", "part_type": "open", "author": {"type": "bot"}, "body": "Looking into it.", "created_at": 1795003200},
        {"id": "a2", "part_type": "comment", "author": {"type": "user"}, "body": "<p>Thanks</p>"},
        {"id": "a3", "part_type": "note", "author": {"type": "admin"}, "body": "internal", "created_at": 1795003260},
        {"id": "a4", "part_type": "comment", "author": {"type": "admin"}, "body": "Jordan here<br/>Refunded.", "created_at": 1795003260},
        {"id": "a5", "part_type": "comment", "author": {"type": "contact"}, "body": "<p> </p>", "created_at": 1795003270},
        {"id": "a6", "part_type": "assignment", "author": {"type": "bot"}, "body": "Assigned", "created_at": 1795003280},
        {"id": "a7", "part_type": "comment", "author": {"type": "team"}, "body": "team", "created_at": 1795003290},
        {"id": "a8", "part_type": "comment", "author": {"type": "bot"}, "body": "Anything else?", "created_at": 1795003250},
    ]},
}

FIN_BODIES = [
    "<p>a</p><p>b</p>",
    "line<br>break<br/>again< br />x",
    "<ul><li>one</li><li>two</li></ul>",
    "caf&eacute; &#233; &#xe9; &amp;lt; &copy; &frac12;",
    "<b>bold</b> &mdash; &hellip; &lsquo;q&rsquo; &ldquo;q&rdquo; &bull; &euro; &trade;",
    "  <div>padded</div>  ",
    "unknown &zzz; stays",
    "",
    # Found by test/differential.test.ts: html.unescape's legacy and invalid-reference rules,
    # and str.strip()'s whitespace set.
    "&ampF &AMP; &COPY &nbspx &aposx &#233 &#0; &#13; &#128; &#x9f; &#xD800; &#1; &#xFFFE; &#99999999;",
    "\x1c\x85edge\ufeff",
]


def fin_adapter() -> dict[str, Any]:
    from agentic_context_fin import FinAdapter, items_from_conversation, plain_text

    agent_id, owner_id = "Pronto_Support_Fin", "0PKao000000ExampleSam"
    framework = json.loads((FIXTURES / "frameworks" / "fin_conversation.json").read_text())
    conversation = framework["payload"]["data"]["item"]
    cases = []
    for name, conv, teammates in [
        ("fixture conversation", conversation, True),
        ("fixture conversation without teammates", conversation, False),
        ("edge cases", FIN_EDGE_CONVERSATION, True),
    ]:
        adapter = FinAdapter(agent_id, include_teammates=teammates)
        cases.append({
            "name": name,
            "conversation": None if conv is conversation else conv,
            "include_teammates": teammates,
            "items": items_from_conversation(conv, include_teammates=teammates),
            "records": [_record_json(r) for r in adapter.snapshot(conv, owner_id=owner_id)],
        })
    lookups = [
        ({}, {"status": "no_context"}),
        ({"context_pack": "orders", "params": {"region": "EU"}},
         {"status": "ok", "context": {"orders": [{"id": 12, "note": "Café, ½ price"}]}}),
    ]
    return {
        "description": (
            "agentic_context_fin: FinAdapter.snapshot and items_from_conversation for the "
            "conversation in frameworks/fin_conversation.json (conversation: null) and an edge case; "
            "plain_text, customer_id, and the lookup tool call's argument and output text."
        ),
        "agent_id": agent_id,
        "owner_id": owner_id,
        "cases": cases,
        "plain_text": [{"body": b, "text": plain_text(b)} for b in FIN_BODIES],
        "customer_id": [
            {"conversation": c, "customer_id": FinAdapter.customer_id(c)}
            for c in [conversation, FIN_EDGE_CONVERSATION, {"contacts": {"contacts": [{"id": "x"}]}}, {}]
        ],
        "lookups": [
            {"lookup": lk, "answer": ans, "arguments": json.dumps(lk), "output": json.dumps(ans, default=str)}
            for lk, ans in lookups
        ],
    }


BEDROCK_INVOCATIONS = FIXTURES / "frameworks" / "bedrock_agents_invocations.json"


def _bedrock_decode(value: Any) -> Any:
    """``{"$bytes": text}`` -> UTF-8 bytes, ``{"$datetime": iso}`` -> an aware datetime."""
    if isinstance(value, dict):
        if set(value) == {"$bytes"}:
            return value["$bytes"].encode()
        if set(value) == {"$datetime"}:
            return datetime.fromisoformat(value["$datetime"].replace("Z", "+00:00"))
        return {k: _bedrock_decode(v) for k, v in value.items()}
    if isinstance(value, list):
        return [_bedrock_decode(v) for v in value]
    return value


def bedrock_agents_turns() -> dict[str, Any]:
    """Expected records for the InvokeAgent calls in frameworks/bedrock_agents_invocations.json."""
    from agentic_context_bedrock_agents import BedrockAgentsAdapter, turn_key

    current = json.loads(BEDROCK_INVOCATIONS.read_text())
    cases = []
    for case in current["cases"]:
        invocations = _bedrock_decode(case["invocations"])
        adapter = BedrockAgentsAdapter("support-bot", include_collaborator_traces=case["include_collaborator_traces"])
        records = adapter.snapshot(case["session_id"], invocations, owner_id="alice")
        cases.append({
            "name": case["name"],
            "session_id": case["session_id"],
            "include_collaborator_traces": case["include_collaborator_traces"],
            "invocations": case["invocations"],
            "turn_key": turn_key(case["session_id"], invocations),
            "records": [
                r.model_dump(mode="json", exclude={"metadata", "attachments", "content_type", "timestamp"},
                             exclude_none=True)
                for r in records
            ],
        })
    return {
        "description": (
            "Golden Bedrock Agents InvokeAgent calls -> records, from agentic_context_bedrock_agents "
            "(agent support-bot, owner alice) by typescript/scripts/build_fixtures.py, for the cases "
            "in frameworks/bedrock_agents_invocations.json (invocations copied here). "
            "{\"$bytes\"} is UTF-8 bytes, {\"$datetime\"} a UTC datetime. Timestamps are left out: "
            "records without an eventTime are stamped now."
        ),
        "cases": cases,
    }


BUILDERS = {
    "record_to_entry.json": record_to_entry,
    "retry_policy.json": retry_policy,
    "tool_contract.json": tool_contract,
    "pack_versions.json": pack_versions,
    "langgraph_context.json": langgraph_context,
    "openai_transformer.json": openai_transformer,
    "claude_transformer.json": claude_transformer,
    "fin_adapter.json": fin_adapter,
    "chunk_entries.json": chunk_entries,
    "frameworks/bedrock_agents_turns.json": bedrock_agents_turns,
}


def render(fixture: dict[str, Any]) -> str:
    return json.dumps(fixture, indent=2, ensure_ascii=False) + "\n"


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--check", action="store_true", help="exit 1 if any fixture is stale")
    args = parser.parse_args()
    stale = []
    for name, build in BUILDERS.items():
        path = FIXTURES / name
        text = render(build())
        if args.check:
            if not path.exists() or path.read_text() != text:
                stale.append(name)
            continue
        path.write_text(text)
        print(f"wrote typescript/test/fixtures/{name}")
    if stale:
        print(f"stale: {', '.join(stale)}. Run: uv run python typescript/scripts/build_fixtures.py")
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
