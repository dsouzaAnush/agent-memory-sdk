# Copyright (c) 2026, Salesforce, Inc.,
# All rights reserved.
# For full license text, see the LICENSE.txt file

"""Every SDK request retries the same transient failures.

Pins: Beacon reads retry timeouts and refused/dropped connections (not just
5xx); a context-pack read doesn't retry a read timeout; the sync manager
retries session setup; ingestion and auth honour ``Retry-After``.
"""
from __future__ import annotations

from datetime import datetime, timezone
from unittest.mock import MagicMock

import httpx
import pytest
import responses as responses_lib
import respx
from requests import exceptions as requests_exceptions

from agentic_context import (
    AsyncIngestionClient,
    AsyncRetrievalClient,
    IngestionClient,
    IngestionError,
    Record,
    RetrievalClient,
    SessionManager,
    _retry,
)

BASE_URL = "https://beacon.example.com"
CONTEXT_URL = f"{BASE_URL}/api/v1/agentic/context"
CONVERSATIONS_URL = f"{BASE_URL}/api/v1/agentic/conversations"


@pytest.fixture
def slept(monkeypatch) -> list[float]:
    """Record backoff sleeps instead of sleeping."""
    delays: list[float] = []
    monkeypatch.setattr(_retry, "backoff", lambda attempt: 0.0)

    async def fake_async_sleep(delay):
        delays.append(delay)

    import asyncio
    import time

    monkeypatch.setattr(time, "sleep", lambda d: delays.append(d))
    monkeypatch.setattr(asyncio, "sleep", fake_async_sleep)
    return delays


# ── Classification ────────────────────────────────────────────────────────────


@pytest.mark.parametrize("error", [
    httpx.ReadError("reset"),
    httpx.RemoteProtocolError("server disconnected"),
    httpx.WriteError("broken pipe"),
    httpx.ReadTimeout("slow"),
    httpx.ConnectError("refused"),
    requests_exceptions.ReadTimeout("slow"),
    requests_exceptions.ConnectionError("refused"),
])
def test_dropped_and_timed_out_requests_are_retryable(error) -> None:
    assert _retry.is_retryable(error)


@pytest.mark.parametrize("error", [
    httpx.UnsupportedProtocol("ftp://"),
    httpx.LocalProtocolError("bad header"),
])
def test_requests_that_cannot_be_sent_are_not_retried(error) -> None:
    assert not _retry.is_retryable(error)


def test_retry_delay_honours_retry_after() -> None:
    assert _retry.retry_delay(0, IngestionError(429, "", retry_after=3)) == 3
    assert _retry.retry_delay(0, IngestionError(429, "", retry_after=3600)) == _retry._BACKOFF_MAX
    req = httpx.Request("POST", BASE_URL)
    resp = httpx.Response(429, headers={"Retry-After": "2"}, request=req)
    assert _retry.retry_delay(0, httpx.HTTPStatusError("429", request=req, response=resp)) == 2


def test_retry_delay_backs_off_without_retry_after(monkeypatch) -> None:
    monkeypatch.setattr(_retry, "backoff", lambda attempt: 0.25 * (attempt + 1))
    assert _retry.retry_delay(1, IngestionError(503, "")) == 0.5
    assert _retry.retry_delay(1) == 0.5


# ── Beacon reads ──────────────────────────────────────────────────────────────


@pytest.mark.asyncio
@respx.mock
async def test_async_get_context_retries_timeouts_then_succeeds(slept) -> None:
    route = respx.post(CONTEXT_URL).mock(side_effect=[
        httpx.ReadTimeout("slow"),
        httpx.ReadError("reset"),
        httpx.Response(200, json={"summary": "ok"}),
    ])
    async with AsyncRetrievalClient(base_url=BASE_URL, api_key="k") as rc:
        assert await rc.get_context("c", "o", "a") == {"summary": "ok"}
    assert route.call_count == 3


@pytest.mark.asyncio
@respx.mock
async def test_async_get_context_raises_after_four_timeouts(slept) -> None:
    route = respx.post(CONTEXT_URL).mock(side_effect=httpx.ReadTimeout("slow"))
    async with AsyncRetrievalClient(base_url=BASE_URL, api_key="k") as rc:
        with pytest.raises(httpx.ReadTimeout):
            await rc.get_context("c", "o", "a")
    assert route.call_count == _retry._MAX_RETRIES + 1
    assert len(slept) == _retry._MAX_RETRIES


@responses_lib.activate
def test_sync_get_context_retries_timeouts_then_succeeds(slept) -> None:
    responses_lib.add(responses_lib.POST, CONTEXT_URL,
                      body=requests_exceptions.ReadTimeout("slow"))
    responses_lib.add(responses_lib.POST, CONTEXT_URL, json={"summary": "ok"})
    with RetrievalClient(base_url=BASE_URL, api_key="k") as rc:
        assert rc.get_context("c", "o", "a") == {"summary": "ok"}
    assert len(responses_lib.calls) == 2


@responses_lib.activate
def test_sync_get_conversation_retries_a_refused_connection(slept) -> None:
    url = f"{CONVERSATIONS_URL}/c"
    responses_lib.add(responses_lib.GET, url,
                      body=requests_exceptions.ConnectionError("refused"))
    responses_lib.add(responses_lib.GET, url, json={"id": "c"})
    with RetrievalClient(base_url=BASE_URL, api_key="k") as rc:
        assert rc.get_conversation("c", "o", "a")["id"] == "c"
    assert len(responses_lib.calls) == 2


@pytest.mark.asyncio
@respx.mock
async def test_async_context_pack_does_not_retry_a_read_timeout(slept) -> None:
    route = respx.post(CONTEXT_URL).mock(side_effect=httpx.ReadTimeout("slow"))
    async with AsyncRetrievalClient(base_url=BASE_URL, api_key="k") as rc:
        with pytest.raises(httpx.ReadTimeout):
            await rc.get_context_pack("c", "o", "a", "Pack")
    assert route.call_count == 1


@pytest.mark.asyncio
@respx.mock
async def test_async_context_pack_retries_a_refused_connection(slept) -> None:
    route = respx.post(CONTEXT_URL).mock(side_effect=[
        httpx.ConnectError("refused"),
        httpx.Response(200, json={"userContext": []}),
    ])
    async with AsyncRetrievalClient(base_url=BASE_URL, api_key="k") as rc:
        assert await rc.get_context_pack("c", "o", "a", "Pack") == {"userContext": []}
    assert route.call_count == 2


@responses_lib.activate
def test_sync_context_pack_does_not_retry_a_read_timeout(slept) -> None:
    responses_lib.add(responses_lib.POST, CONTEXT_URL,
                      body=requests_exceptions.ReadTimeout("slow"))
    with RetrievalClient(base_url=BASE_URL, api_key="k") as rc:
        with pytest.raises(requests_exceptions.ReadTimeout):
            rc.get_context_pack("c", "o", "a", "Pack")
    assert len(responses_lib.calls) == 1


@responses_lib.activate
def test_sync_context_pack_does_not_retry_a_body_read_timeout(slept) -> None:
    # requests raises a timeout while reading the body as ConnectionError.
    import urllib3

    responses_lib.add(responses_lib.POST, CONTEXT_URL, body=requests_exceptions.ConnectionError(
        urllib3.exceptions.ReadTimeoutError(None, CONTEXT_URL, "Read timed out."),
    ))
    with RetrievalClient(base_url=BASE_URL, api_key="k") as rc:
        with pytest.raises(requests_exceptions.ConnectionError):
            rc.get_context_pack("c", "o", "a", "Pack")
    assert len(responses_lib.calls) == 1


# ── Ingestion ─────────────────────────────────────────────────────────────────


@responses_lib.activate
def test_sync_ingestion_error_carries_retry_after() -> None:
    responses_lib.add(responses_lib.POST, CONVERSATIONS_URL, status=429,
                      headers={"Retry-After": "7"}, json={})
    with IngestionClient(base_url=BASE_URL, api_key="k") as client:
        with pytest.raises(IngestionError) as exc_info:
            client.create_conversation("c", "o", "a")
    assert exc_info.value.retry_after == 7


@pytest.mark.asyncio
@respx.mock
async def test_async_ingestion_error_carries_retry_after() -> None:
    respx.post(CONVERSATIONS_URL).mock(
        return_value=httpx.Response(429, headers={"Retry-After": "7"}, json={})
    )
    async with AsyncIngestionClient(base_url=BASE_URL, api_key="k") as client:
        with pytest.raises(IngestionError) as exc_info:
            await client.create_conversation("c", "o", "a")
    assert exc_info.value.retry_after == 7


def _record() -> Record:
    return Record(
        event_id="e1", session_id="s1", agent_id="a", event_type="user_message",
        participant_id="o", content="hi",
        timestamp=datetime(2026, 1, 1, tzinfo=timezone.utc),
    )


def _client() -> MagicMock:
    client = MagicMock()
    for name in ("create_conversation", "create_session", "add_participants", "add_entries"):
        getattr(client, name).return_value = {}
    return client


def test_sync_manager_retries_session_setup(slept) -> None:
    client = _client()
    client.create_conversation.side_effect = [IngestionError(503, "down"), {}]
    SessionManager(client, agent_id="a", owner_id="o").ingest([_record()])
    assert client.create_conversation.call_count == 2
    client.add_entries.assert_called_once()


def test_sync_manager_waits_retry_after(slept) -> None:
    client = _client()
    client.add_entries.side_effect = [IngestionError(429, "slow down", retry_after=4), {}]
    SessionManager(client, agent_id="a", owner_id="o").ingest([_record()])
    assert slept == [4]
    assert client.add_entries.call_count == 2


def test_sync_manager_reports_records_sent_before_a_chunk_failed(monkeypatch, slept) -> None:
    from agentic_context import session as session_module

    monkeypatch.setattr(session_module, "_chunk_entries", lambda es: [[e] for e in es])
    client = _client()
    client.add_entries.side_effect = [{}, IngestionError(400, "bad")]
    records = [_record(), _record().model_copy(update={"event_id": "e2"})]
    with pytest.raises(IngestionError) as exc_info:
        SessionManager(client, agent_id="a", owner_id="o").ingest(records)
    assert exc_info.value.records_sent == 1
