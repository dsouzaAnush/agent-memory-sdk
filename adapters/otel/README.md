# agentic_context_otel

OpenTelemetry spans for every Agent Memory call, in the OpenTelemetry GenAI
memory conventions. Your OTLP exporter sends them to Datadog, Langfuse,
LangSmith, Arize, Honeycomb, Grafana Cloud, New Relic or any other OTLP backend.

```python
from agentic_context_otel import AgentMemoryInstrumentor

AgentMemoryInstrumentor().instrument()  # global tracer provider, or tracer_provider=...
```

Needs `opentelemetry-api` (plus an SDK and exporter, for example
`opentelemetry-sdk opentelemetry-exporter-otlp-proto-http`). What is recorded,
the content opt-in and per-backend settings are in
[docs/adapters/opentelemetry.md](../../docs/adapters/opentelemetry.md).
