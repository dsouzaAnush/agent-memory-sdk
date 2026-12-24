# Copyright (c) 2026, Salesforce, Inc.,
# All rights reserved.
# For full license text, see the LICENSE.txt file

"""Agent Memory → OpenTelemetry: GenAI memory spans for every Agent Memory call.

One span per call, in the OpenTelemetry GenAI memory and retrieval
conventions, so any OTLP backend (Datadog, Langfuse, Grafana, Honeycomb,
New Relic, Arize, LangSmith, ...) shows memory reads and writes inside the
agent's own traces::

    from agentic_context_otel import AgentMemoryInstrumentor

    AgentMemoryInstrumentor().instrument()  # global tracer provider, or tracer_provider=...

From then on every ``IngestionClient``, ``AsyncIngestionClient``,
``RetrievalClient`` and ``AsyncRetrievalClient`` (and so every adapter and
``SessionManager``) is covered. Spans are current while the call runs, so
HTTP spans from the requests / httpx instrumentations nest under them.

=====================  =========================  ========
Method                 ``gen_ai.operation.name``  Kind
=====================  =========================  ========
``get_context``        ``search_memory``          CLIENT
``list_memory``        ``search_memory``          CLIENT
``delete_memory``      ``delete_memory``          CLIENT
``add_entries``        ``upsert_memory``          CLIENT
``get_context_pack``   ``retrieval``              INTERNAL
=====================  =========================  ========

``add_entries`` is ``upsert_memory``: ingested turns are extracted into
memories server-side, which creates, updates or consolidates them without the
caller choosing. ``gen_ai.memory.store.id`` is the Data 360 dataspace and
``gen_ai.data_source.id`` the context pack. Spans cover retries.

Content (queries, memory text, ingested messages) is off by default, as the
conventions require: pass ``capture_content=True``, or set
``OTEL_INSTRUMENTATION_GENAI_CAPTURE_CONTENT`` to ``SPAN_ONLY`` or
``SPAN_AND_EVENT``. The end user's id (``user.id``) is recorded only with
``record_owner_id=True``. A failing tracer never fails the call.

Needs ``opentelemetry-api`` (``pip install opentelemetry-api``), imported
only when :meth:`AgentMemoryInstrumentor.instrument` runs. The TypeScript
counterpart is ``instrumentAgentMemory`` in ``@anushdsouza/agent-memory-sdk/otel``.
"""

from __future__ import annotations

from .instrumentor import (
    AGENT_MEMORY_PROVIDER,
    CAPTURE_CONTENT_ENV,
    AgentMemoryInstrumentor,
    capture_content_from_env,
)

__all__ = [
    "AGENT_MEMORY_PROVIDER",
    "CAPTURE_CONTENT_ENV",
    "AgentMemoryInstrumentor",
    "capture_content_from_env",
]
