# Copyright (c) 2026, Salesforce, Inc.,
# All rights reserved.
# For full license text, see the LICENSE.txt file

"""Internal retry policy — not exported, not configurable by customers.

Fixed defaults that work for production Beacon ingestion.
"""
from __future__ import annotations

import random

import httpx
import requests
import urllib3

from .client import IngestionError, _parse_retry_after

# Fixed retry configuration
_MAX_RETRIES = 3
_BACKOFF_BASE = 1.0  # seconds
_BACKOFF_MAX = 30.0  # cap
_RETRYABLE_CODES = frozenset({408, 429, 500, 502, 503, 504})


# Transport errors that a retry can't fix: a URL with an unsupported scheme,
# or a request httpx refused to send.
_PERMANENT_TRANSPORT_ERRORS = (httpx.UnsupportedProtocol, httpx.LocalProtocolError)


def is_retryable(error: Exception) -> bool:
    """Determine if an error is transient and worth retrying.

    Transient: a 408/429/5xx response, and any failure to get a response —
    a connect or read timeout, a refused connection, or a connection the
    server dropped (a stale kept-alive connection).
    """
    if isinstance(error, (ConnectionError, TimeoutError, OSError)):
        # Also every requests exception (RequestException is an OSError).
        return True
    if isinstance(error, IngestionError):
        return error.status_code in _RETRYABLE_CODES
    if isinstance(error, httpx.HTTPStatusError):
        return error.response.status_code in _RETRYABLE_CODES
    if isinstance(error, httpx.TransportError):
        return not isinstance(error, _PERMANENT_TRANSPORT_ERRORS)
    return False


def is_read_timeout(error: Exception) -> bool:
    """The request was sent but no answer came within the timeout.

    Includes a timeout while reading the response body, which requests
    raises as a ``ConnectionError`` wrapping urllib3's ``ReadTimeoutError``.
    """
    if isinstance(error, (httpx.ReadTimeout, requests.exceptions.ReadTimeout)):
        return True
    return isinstance(error, requests.exceptions.ConnectionError) and any(
        isinstance(arg, urllib3.exceptions.ReadTimeoutError) for arg in error.args
    )


def retry_delay(attempt: int, error: Exception | None = None) -> float:
    """How long to wait before retrying after ``error``.

    The server's ``Retry-After`` when it sent one (clamped to the 30 s
    ceiling, so a mis-set value can't stall a short-lived process), else
    :func:`backoff`.
    """
    retry_after = getattr(error, "retry_after", None)
    if retry_after is None and isinstance(error, httpx.HTTPStatusError):
        retry_after = _parse_retry_after(error.response.headers.get("Retry-After"))
    if retry_after is not None:
        return min(retry_after, _BACKOFF_MAX)
    return backoff(attempt)


def backoff(attempt: int) -> float:
    """Exponential backoff with full jitter.

    Full jitter (AWS "Exponential Backoff and Jitter"): sample uniformly in
    ``[0, cap]`` where ``cap = min(base * 2**attempt, _BACKOFF_MAX)``. This
    spreads retries across the whole window to avoid thundering-herd
    synchronization, and the result never exceeds the 30s cap.

    attempt=0 → uniform(0, 1.0s)
    attempt=1 → uniform(0, 2.0s)
    attempt=2 → uniform(0, 4.0s)
    (each window capped at 30s)
    """
    cap = min(_BACKOFF_BASE * (2 ** attempt), _BACKOFF_MAX)
    return random.uniform(0, cap)
