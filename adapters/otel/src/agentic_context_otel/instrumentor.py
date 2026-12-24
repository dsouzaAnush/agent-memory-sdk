# Copyright (c) 2026, Salesforce, Inc.,
# All rights reserved.
# For full license text, see the LICENSE.txt file

"""Wraps the Agent Memory clients' methods in OpenTelemetry GenAI spans."""

from __future__ import annotations

import functools
import inspect
import json
import os
from collections.abc import Callable, Mapping
from dataclasses import dataclass, field
from typing import Any
from urllib.parse import urlsplit

from agentic_context.client import IngestionClient, IngestionError
from agentic_context.client_async import AsyncIngestionClient
from agentic_context.retrieval import AsyncRetrievalClient, RetrievalClient

#: ``gen_ai.provider.name`` on every span.
AGENT_MEMORY_PROVIDER = "salesforce.agent_memory"

#: The env var the OpenTelemetry GenAI conventions name for content capture.
CAPTURE_CONTENT_ENV = "OTEL_INSTRUMENTATION_GENAI_CAPTURE_CONTENT"

_INSTRUMENTATION_NAME = "agentic_context_otel"
_CLIENT = "client"
_INTERNAL = "internal"


def capture_content_from_env(env: Mapping[str, str] | None = None) -> bool:
    """Whether ``OTEL_INSTRUMENTATION_GENAI_CAPTURE_CONTENT`` puts content on spans."""
    value = (os.environ if env is None else env).get(CAPTURE_CONTENT_ENV, "").strip().upper()
    return value in ("SPAN_ONLY", "SPAN_AND_EVENT")


@dataclass
class _Plan:
    """What one call records before it runs, and how its result is read."""

    operation: str
    kind: str
    attributes: dict[str, Any]
    owner_id: str | None = None
    query: str | None = None
    query_key: str | None = None
    records: list[dict[str, Any]] = field(default_factory=list)
    result: Callable[[Any], tuple[int | None, list[dict[str, Any]]]] | None = None


def _ids(agent_id: Any = None, conversation_id: Any = None) -> dict[str, Any]:
    out: dict[str, Any] = {}
    if isinstance(agent_id, str) and agent_id:
        out["gen_ai.agent.id"] = agent_id
    if isinstance(conversation_id, str) and conversation_id:
        out["gen_ai.conversation.id"] = conversation_id
    return out


def _memory(operation: str, client: Any, **attributes: Any) -> _Plan:
    store = getattr(client, "dataspace", None)
    attrs = {"gen_ai.memory.store.id": store} if isinstance(store, str) else {}
    return _Plan(operation, _CLIENT, {**attrs, **attributes})


def _list(value: Any) -> list[Any]:
    return list(value) if isinstance(value, (list, tuple)) else []


def _context_result(value: Any) -> tuple[int | None, list[dict[str, Any]]]:
    entries = _list(value.get("userContext")) if isinstance(value, dict) else []
    records = [
        {"content": e.get("entry"), "metadata": {"source_type": e.get("sourceType")}}
        for e in entries
        if isinstance(e, dict)
    ]
    return len(entries), records


def _memory_result(value: Any) -> tuple[int | None, list[dict[str, Any]]]:
    entries = [m for m in _list(value) if isinstance(m, dict)]
    records = [
        {"id": m.get("memoryId"), "content": m.get("content"), **({"metadata": m["metadata"]} if m.get("metadata") else {})}
        for m in entries
    ]
    return len(entries), records


def _plan_get_context(client: Any, a: Mapping[str, Any]) -> _Plan:
    plan = _memory("search_memory", client, **_ids(a.get("agent_id"), a.get("conversation_id")))
    plan.owner_id = a.get("owner_id")
    plan.result = _context_result
    return plan


def _plan_list_memory(client: Any, a: Mapping[str, Any]) -> _Plan:
    plan = _memory("search_memory", client, **_ids(a.get("agent_id")))
    plan.owner_id = a.get("owner_id")
    plan.result = _memory_result
    return plan


def _plan_delete_memory(client: Any, a: Mapping[str, Any]) -> _Plan:
    ids = _list(a.get("memory_ids"))
    attrs: dict[str, Any] = {**_ids(a.get("agent_id")), "gen_ai.memory.record.count": len(ids)}
    if len(ids) == 1 and isinstance(ids[0], str):
        attrs["gen_ai.memory.record.id"] = ids[0]
    plan = _memory("delete_memory", client, **attrs)
    plan.owner_id = a.get("owner_id")
    return plan


def _plan_add_entries(client: Any, a: Mapping[str, Any]) -> _Plan:
    entries = [e for e in _list(a.get("entries")) if isinstance(e, dict)]
    plan = _memory(
        "upsert_memory",
        client,
        **_ids(a.get("agent_id"), a.get("conversation_id")),
        **{"gen_ai.memory.record.count": len(_list(a.get("entries")))},
    )
    plan.owner_id = a.get("owner_id")
    plan.records = [
        {
            **({"id": e["id"]} if e.get("id") else {}),
            "content": e.get("content"),
            "metadata": {k: e[k] for k in ("type", "role", "category") if e.get(k) is not None},
        }
        for e in entries
    ]
    return plan


def _plan_get_context_pack(_client: Any, a: Mapping[str, Any]) -> _Plan:
    attrs = _ids(a.get("agent_id"), a.get("conversation_id"))
    if isinstance(a.get("context_pack"), str):
        attrs["gen_ai.data_source.id"] = a["context_pack"]
    params = a.get("params")
    query = params.get("query") if isinstance(params, dict) else None
    return _Plan(
        "retrieval",
        _INTERNAL,
        attrs,
        owner_id=a.get("owner_id"),
        query=query if isinstance(query, str) else None,
        query_key="gen_ai.retrieval.query.text",
    )


_Planner = Callable[[Any, Mapping[str, Any]], _Plan]

#: (class, method) -> planner.
_TARGETS: list[tuple[type, str, _Planner]] = [
    (RetrievalClient, "get_context", _plan_get_context),
    (RetrievalClient, "get_context_pack", _plan_get_context_pack),
    (AsyncRetrievalClient, "get_context", _plan_get_context),
    (AsyncRetrievalClient, "get_context_pack", _plan_get_context_pack),
    (AsyncRetrievalClient, "list_memory", _plan_list_memory),
    (AsyncRetrievalClient, "delete_memory", _plan_delete_memory),
    (IngestionClient, "add_entries", _plan_add_entries),
    (AsyncIngestionClient, "add_entries", _plan_add_entries),
]


def _error_type(error: BaseException) -> str:
    if isinstance(error, IngestionError):
        return str(error.status_code)
    return type(error).__qualname__ or "_OTHER"


def _server(client: Any) -> dict[str, Any]:
    try:
        url = urlsplit(str(getattr(client, "base_url", "")))
        if not url.hostname:
            return {}
        port = url.port or (80 if url.scheme == "http" else 443)
        return {"server.address": url.hostname, "server.port": port}
    except ValueError:
        return {}


def _safely(fn: Callable[..., Any], *args: Any) -> None:
    try:
        fn(*args)
    except Exception:  # noqa: BLE001 - telemetry is best-effort
        pass


class AgentMemoryInstrumentor:
    """Wraps every Agent Memory client call in a GenAI span.

    Mirrors OpenTelemetry's ``BaseInstrumentor`` lifecycle (``instrument`` /
    ``uninstrument``), without depending on ``opentelemetry-instrumentation``.
    Instrumenting again replaces the previous instrumentation.
    """

    _originals: dict[tuple[type, str], Callable[..., Any]] = {}

    @property
    def is_instrumented(self) -> bool:
        return bool(AgentMemoryInstrumentor._originals)

    def instrument(
        self,
        *,
        tracer_provider: Any = None,
        capture_content: bool | None = None,
        record_owner_id: bool = False,
    ) -> None:
        """Start tracing. ``tracer_provider`` defaults to the global one."""
        from opentelemetry import trace

        self.uninstrument()
        tracer = trace.get_tracer(_INSTRUMENTATION_NAME, tracer_provider=tracer_provider)
        capture = capture_content_from_env() if capture_content is None else capture_content
        for cls, name, planner in _TARGETS:
            original = cls.__dict__[name]
            AgentMemoryInstrumentor._originals[(cls, name)] = original
            setattr(cls, name, _wrap(original, planner, tracer, trace, capture, record_owner_id))

    def uninstrument(self) -> None:
        """Restore the original methods."""
        for (cls, name), original in AgentMemoryInstrumentor._originals.items():
            setattr(cls, name, original)
        AgentMemoryInstrumentor._originals.clear()


def _wrap(
    original: Callable[..., Any],
    planner: _Planner,
    tracer: Any,
    trace: Any,
    capture: bool,
    record_owner_id: bool,
) -> Callable[..., Any]:
    signature = inspect.signature(original)

    def start(self: Any, args: tuple[Any, ...], kwargs: dict[str, Any]) -> tuple[_Plan, dict[str, Any]] | None:
        try:
            bound = signature.bind(self, *args, **kwargs)
            plan = planner(self, bound.arguments)
        except Exception:  # noqa: BLE001 - an unreadable call runs untraced
            return None
        attrs: dict[str, Any] = {
            "gen_ai.operation.name": plan.operation,
            "gen_ai.provider.name": AGENT_MEMORY_PROVIDER,
            **plan.attributes,
        }
        if plan.kind == _CLIENT:
            attrs.update(_server(self))
        if record_owner_id and isinstance(plan.owner_id, str) and plan.owner_id:
            attrs["user.id"] = plan.owner_id
        if capture and plan.query_key and plan.query:
            attrs[plan.query_key] = plan.query
        if capture and plan.records:
            attrs["gen_ai.memory.records"] = json.dumps(plan.records, ensure_ascii=False, default=str)
        return plan, attrs

    def kind(plan: _Plan) -> Any:
        return trace.SpanKind.CLIENT if plan.kind == _CLIENT else trace.SpanKind.INTERNAL

    def finish(span: Any, plan: _Plan, value: Any) -> None:
        if plan.result is None:
            return
        count, records = plan.result(value)
        if count is not None:
            span.set_attribute("gen_ai.memory.record.count", count)
        if capture and records:
            span.set_attribute("gen_ai.memory.records", json.dumps(records, ensure_ascii=False, default=str))

    def fail(span: Any, error: BaseException) -> None:
        span.set_attribute("error.type", _error_type(error))
        span.record_exception(error)
        span.set_status(trace.Status(trace.StatusCode.ERROR, str(error)))

    def open_span(plan: _Plan, attrs: dict[str, Any]) -> Any:
        try:
            return tracer.start_as_current_span(
                plan.operation,
                kind=kind(plan),
                attributes=attrs,
                record_exception=False,
                set_status_on_exception=False,
            )
        except Exception:  # noqa: BLE001 - a broken tracer runs the call untraced
            return None

    if inspect.iscoroutinefunction(original):

        @functools.wraps(original)
        async def async_wrapper(self: Any, *args: Any, **kwargs: Any) -> Any:
            started = start(self, args, kwargs)
            cm = open_span(*started) if started else None
            if cm is None:
                return await original(self, *args, **kwargs)
            plan = started[0]  # type: ignore[index]
            with _Guard(cm) as span:
                try:
                    value = await original(self, *args, **kwargs)
                except BaseException as error:
                    _safely(fail, span, error)
                    raise
                _safely(finish, span, plan, value)
                return value

        return async_wrapper

    @functools.wraps(original)
    def wrapper(self: Any, *args: Any, **kwargs: Any) -> Any:
        started = start(self, args, kwargs)
        cm = open_span(*started) if started else None
        if cm is None:
            return original(self, *args, **kwargs)
        plan = started[0]  # type: ignore[index]
        with _Guard(cm) as span:
            try:
                value = original(self, *args, **kwargs)
            except BaseException as error:
                _safely(fail, span, error)
                raise
            _safely(finish, span, plan, value)
            return value

    return wrapper


class _NoSpan:
    def set_attribute(self, *_: Any) -> None: ...
    def record_exception(self, *_: Any) -> None: ...
    def set_status(self, *_: Any) -> None: ...


class _Guard:
    """Enter/exit a span context manager without letting the tracer fail the call."""

    def __init__(self, cm: Any) -> None:
        self._cm = cm
        self._entered = False

    def __enter__(self) -> Any:
        try:
            span = self._cm.__enter__()
            self._entered = True
            return span
        except Exception:  # noqa: BLE001
            return _NoSpan()

    def __exit__(self, *exc: Any) -> None:
        if self._entered:
            _safely(self._cm.__exit__, *exc)
