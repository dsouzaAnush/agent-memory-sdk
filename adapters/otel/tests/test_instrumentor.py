# Copyright (c) 2026, Salesforce, Inc.,
# All rights reserved.
# For full license text, see the LICENSE.txt file

"""Agent Memory calls → OpenTelemetry GenAI spans, on a real OTel SDK tracer provider.

Mirrors typescript/test/otel-instrumentation.test.ts.
"""
from __future__ import annotations

import json

import httpx
import pytest
import respx
import responses as responses_lib
from opentelemetry import trace
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import SimpleSpanProcessor
from opentelemetry.sdk.trace.export.in_memory_span_exporter import InMemorySpanExporter
from opentelemetry.trace import SpanKind, StatusCode

from agentic_context import AsyncIngestionClient, AsyncRetrievalClient, IngestionClient, IngestionError, RetrievalClient
from agentic_context_otel import AGENT_MEMORY_PROVIDER, AgentMemoryInstrumentor, capture_content_from_env

BASE = "https://beacon.example.com"
CONTEXT_URL = f"{BASE}/api/v1/agentic/context"
MEMORY_URL = f"{BASE}/api/v1/agentic/memory"


@pytest.fixture
def otel():
    exporter = InMemorySpanExporter()
    provider = TracerProvider()
    provider.add_span_processor(SimpleSpanProcessor(exporter))
    instrumentor = AgentMemoryInstrumentor()

    def instrument(**kwargs):
        instrumentor.instrument(tracer_provider=provider, **kwargs)
        return exporter

    yield instrument, provider
    instrumentor.uninstrument()


def only(exporter):
    spans = exporter.get_finished_spans()
    assert len(spans) == 1
    return spans[0]


@responses_lib.activate
def test_get_context_is_a_search_memory_client_span_without_content_by_default(otel):
    instrument, _ = otel
    exporter = instrument()
    responses_lib.post(CONTEXT_URL, json={"userContext": [{"entry": "likes tea", "sourceType": "Profile"}, {"entry": "in Paris"}]})
    with RetrievalClient(base_url=BASE, api_key="k", dataspace="ds1") as rc:
        rc.get_context("conv-1", "alice", "bot")

    span = only(exporter)
    assert span.name == "search_memory"
    assert span.kind is SpanKind.CLIENT
    assert dict(span.attributes) == {
        "gen_ai.operation.name": "search_memory",
        "gen_ai.provider.name": AGENT_MEMORY_PROVIDER,
        "gen_ai.memory.store.id": "ds1",
        "gen_ai.agent.id": "bot",
        "gen_ai.conversation.id": "conv-1",
        "gen_ai.memory.record.count": 2,
        "server.address": "beacon.example.com",
        "server.port": 443,
    }
    assert span.status.status_code is StatusCode.UNSET


@respx.mock
async def test_content_and_owner_only_when_asked(otel):
    instrument, _ = otel
    exporter = instrument(capture_content=True, record_owner_id=True)
    respx.post(CONTEXT_URL).mock(return_value=httpx.Response(200, json={"userContext": [{"entry": "likes tea", "sourceType": "Profile"}]}))
    async with AsyncRetrievalClient(base_url=BASE, api_key="k", dataspace="ds1") as rc:
        await rc.get_context("conv-1", "alice", "bot")

    span = only(exporter)
    assert json.loads(span.attributes["gen_ai.memory.records"]) == [{"content": "likes tea", "metadata": {"source_type": "Profile"}}]
    assert span.attributes["user.id"] == "alice"


@respx.mock
async def test_memory_listing_and_deletes(otel):
    instrument, _ = otel
    exporter = instrument(capture_content=True)
    respx.get(MEMORY_URL).mock(return_value=httpx.Response(200, json={"memories": [{"memoryId": "m1", "content": "a"}]}))
    respx.delete(MEMORY_URL).mock(return_value=httpx.Response(200, json={"statusCode": "deleted"}))
    async with AsyncRetrievalClient(base_url=BASE, api_key="k", dataspace="ds1") as rc:
        await rc.list_memory("alice", "bot")
        await rc.delete_memory(["m1"], "alice", "bot")

    listing, delete = exporter.get_finished_spans()
    assert listing.name == "search_memory"
    assert listing.attributes["gen_ai.memory.record.count"] == 1
    assert json.loads(listing.attributes["gen_ai.memory.records"]) == [{"id": "m1", "content": "a"}]
    assert delete.name == "delete_memory"
    assert delete.attributes["gen_ai.memory.record.id"] == "m1"
    assert delete.attributes["gen_ai.memory.record.count"] == 1


@responses_lib.activate
def test_sync_add_entries_is_upsert_memory(otel):
    instrument, _ = otel
    exporter = instrument(capture_content=True)
    responses_lib.post(f"{BASE}/api/v1/agentic/conversations/conv-1/entries", json={})
    client = IngestionClient(base_url=BASE, api_key="k", dataspace="ds1")
    entries = [
        {"participantId": "alice", "type": "user_message", "content": "hi"},
        {"participantId": "bot", "type": "agent_response", "content": "hello"},
    ]
    client.add_entries("conv-1", "s1", entries, "alice", "bot")

    span = only(exporter)
    assert span.name == "upsert_memory"
    assert span.attributes["gen_ai.conversation.id"] == "conv-1"
    assert span.attributes["gen_ai.memory.record.count"] == 2
    assert json.loads(span.attributes["gen_ai.memory.records"]) == [
        {"content": "hi", "metadata": {"type": "user_message"}},
        {"content": "hello", "metadata": {"type": "agent_response"}},
    ]


@respx.mock
async def test_async_add_entries_is_upsert_memory(otel):
    instrument, _ = otel
    exporter = instrument()
    respx.post(f"{BASE}/api/v1/agentic/conversations/conv-1/entries").mock(return_value=httpx.Response(200, json={}))
    async with AsyncIngestionClient(base_url=BASE, api_key="k", dataspace="ds1") as client:
        await client.add_entries("conv-1", "s1", [{"participantId": "alice", "content": "hi"}], "alice", "bot")

    span = only(exporter)
    assert span.name == "upsert_memory"
    assert "gen_ai.memory.records" not in span.attributes


@respx.mock
async def test_context_pack_is_an_internal_retrieval_span(otel):
    instrument, _ = otel
    exporter = instrument(capture_content=True)
    respx.post(CONTEXT_URL).mock(return_value=httpx.Response(200, json={"userContext": []}))
    async with AsyncRetrievalClient(base_url=BASE, api_key="k", dataspace="ds1") as rc:
        await rc.get_context_pack("conv-1", "alice", "bot", "OrderHistory", params={"query": "last order"})

    span = only(exporter)
    assert span.name == "retrieval"
    assert span.kind is SpanKind.INTERNAL
    assert span.attributes["gen_ai.data_source.id"] == "OrderHistory"
    assert span.attributes["gen_ai.retrieval.query.text"] == "last order"
    assert "server.address" not in span.attributes


@responses_lib.activate
def test_failure_is_an_error_span_with_the_status_and_reraises(otel):
    instrument, _ = otel
    exporter = instrument()
    responses_lib.post(CONTEXT_URL, status=404, json={"error": "nope"})
    with RetrievalClient(base_url=BASE, api_key="k", dataspace="ds1") as rc, pytest.raises(IngestionError):
        rc.get_context("conv-1", "alice", "bot")

    span = only(exporter)
    assert span.status.status_code is StatusCode.ERROR
    assert span.attributes["error.type"] == "404"
    assert [e.name for e in span.events] == ["exception"]


@responses_lib.activate
def test_nests_under_the_current_span(otel):
    instrument, provider = otel
    exporter = instrument()
    responses_lib.post(CONTEXT_URL, json={})
    with provider.get_tracer("app").start_as_current_span("invoke_agent bot"), RetrievalClient(base_url=BASE, api_key="k", dataspace="ds1") as rc:
        rc.get_context("conv-1", "alice", "bot")

    memory, parent = exporter.get_finished_spans()
    assert memory.parent is not None and memory.parent.span_id == parent.context.span_id


@responses_lib.activate
def test_uninstrument_restores_the_methods(otel):
    instrument, _ = otel
    original = RetrievalClient.get_context
    exporter = instrument()
    assert RetrievalClient.get_context is not original
    AgentMemoryInstrumentor().uninstrument()
    assert RetrievalClient.get_context is original
    responses_lib.post(CONTEXT_URL, json={})
    with RetrievalClient(base_url=BASE, api_key="k", dataspace="ds1") as rc:
        rc.get_context("conv-1", "alice", "bot")
    assert exporter.get_finished_spans() == ()


@responses_lib.activate
def test_a_broken_tracer_never_fails_the_call(otel, monkeypatch):
    instrument, _ = otel
    instrument()

    class Broken:
        def start_as_current_span(self, *_a, **_k):
            raise RuntimeError("tracer down")

    monkeypatch.setattr(trace, "get_tracer", lambda *_a, **_k: Broken())
    AgentMemoryInstrumentor().instrument()
    responses_lib.post(CONTEXT_URL, json={"userContext": [{"entry": "x"}]})
    with RetrievalClient(base_url=BASE, api_key="k", dataspace="ds1") as rc:
        assert rc.get_context("conv-1", "alice", "bot") == {"userContext": [{"entry": "x"}]}


def test_capture_content_env():
    env = "OTEL_INSTRUMENTATION_GENAI_CAPTURE_CONTENT"
    assert capture_content_from_env({}) is False
    assert capture_content_from_env({env: "span_only"}) is True
    assert capture_content_from_env({env: "SPAN_AND_EVENT"}) is True
    assert capture_content_from_env({env: "EVENT_ONLY"}) is False
    assert capture_content_from_env({env: "yes"}) is False
