# OpenTelemetry

The SDK works with OpenTelemetry in both directions:

| Direction | What it does | Python | TypeScript |
|---|---|---|---|
| **Agent Memory → your observability backend** | One span per Agent Memory call (context reads, memory reads and writes, ingestion, context packs), in the OpenTelemetry GenAI memory conventions | `agentic_context_otel.AgentMemoryInstrumentor` | `AgentMemoryInstrumentor` / `instrumentAgentMemory` in `@anushdsouza/agent-memory-sdk/otel` |
| **Your agent's GenAI spans → Agent Memory** | Reads the GenAI spans a framework already emits and stores the conversation in Agent Memory | not ported | `OtelAdapter.spanProcessor()` in `@anushdsouza/agent-memory-sdk/otel` |

This page covers the first. The SDK sends nothing itself: it creates spans on
your tracer, and your OpenTelemetry exporter sends them over OTLP. Any backend
that accepts OTLP works, with no code that belongs to one vendor.

## Set up

Python (`pip install opentelemetry-sdk opentelemetry-exporter-otlp-proto-http`):

```python
from opentelemetry import trace
from opentelemetry.exporter.otlp.proto.http.trace_exporter import OTLPSpanExporter
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import BatchSpanProcessor
from agentic_context_otel import AgentMemoryInstrumentor

provider = TracerProvider()
provider.add_span_processor(BatchSpanProcessor(OTLPSpanExporter()))  # reads OTEL_EXPORTER_OTLP_*
trace.set_tracer_provider(provider)

AgentMemoryInstrumentor().instrument()  # or instrument(tracer_provider=provider)
```

TypeScript (`npm i @opentelemetry/api @opentelemetry/sdk-trace-node @opentelemetry/exporter-trace-otlp-proto`):

```ts
import { trace } from '@opentelemetry/api';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-proto';
import { BatchSpanProcessor, NodeTracerProvider } from '@opentelemetry/sdk-trace-node';
import { AgentMemoryInstrumentor } from '@anushdsouza/agent-memory-sdk/otel';

const provider = new NodeTracerProvider({ spanProcessors: [new BatchSpanProcessor(new OTLPTraceExporter())] });
provider.register();

new AgentMemoryInstrumentor().instrument({ tracerProvider: trace.getTracerProvider() });
```

Use the protobuf exporter (`exporter-trace-otlp-proto`) in JavaScript.
`exporter-trace-otlp-http` sends OTLP/JSON, which some backends refuse:
Arize Phoenix answers `415 Unsupported content type: application/json`.

Every client is covered from then on, including the ones the framework
adapters and `SessionManager` create. The spans are current while the call
runs, so they nest under your agent's spans, and HTTP spans from the
requests, httpx or undici instrumentations nest under them.

## What is recorded

| Call | `gen_ai.operation.name` | Span kind |
|---|---|---|
| `get_context` / `getContext` | `search_memory` | CLIENT |
| `list_memory` / `listMemory` | `search_memory` | CLIENT |
| `createMemories` (TypeScript only) | `create_memory` | CLIENT |
| `updateMemories` (TypeScript only) | `update_memory` | CLIENT |
| `delete_memory` / `deleteMemory` | `delete_memory` | CLIENT |
| `add_entries` / `addEntries` | `upsert_memory` | CLIENT |
| `get_context_pack` / `getContextPack` | `retrieval` | INTERNAL |

Ingestion is `upsert_memory` because the service extracts memories from the
turns you send and creates, updates or merges them itself. Session and
conversation open and close, the pack catalog and the system prompt are not
traced.

Attributes on every span: `gen_ai.operation.name`, `gen_ai.provider.name`
(`salesforce.agent_memory`), `gen_ai.agent.id`, and where they apply
`gen_ai.conversation.id`, `gen_ai.memory.store.id` (the Data 360
dataspace), `gen_ai.data_source.id` (the context pack),
`gen_ai.memory.record.count`, `gen_ai.memory.record.id` (one record),
`server.address` and `server.port`. A failed call sets the span status to
ERROR, records the exception, and sets `error.type` to the HTTP status
(`"404"`) or the exception class. Spans cover the SDK's retries.

Content is **off by default**, as the conventions require. Turn it on with
`capture_content=True` / `captureContent: true`, or set
`OTEL_INSTRUMENTATION_GENAI_CAPTURE_CONTENT=SPAN_ONLY` (or `SPAN_AND_EVENT`).
It adds `gen_ai.retrieval.query.text` (the context pack's `params.query`) and
`gen_ai.memory.records` (a JSON array of `{id, content, metadata}`: the memory
text returned or written, and the messages ingested). These can hold
personal data. The end user's id goes on `user.id` only with
`record_owner_id=True` / `recordOwnerId: true`.

The GenAI memory conventions are at Development status in
[semantic-conventions-genai](https://github.com/open-telemetry/semantic-conventions-genai/blob/main/docs/gen-ai/client-memory.md)
(checked 2026-12-24) and may still change.

## Backends

Every backend below takes standard OTLP, so only the exporter's endpoint and
headers change. The values are from each vendor's docs on 2026-12-24; check
the linked page for your region before you rely on them.

```bash
export OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf
export OTEL_EXPORTER_OTLP_ENDPOINT=<endpoint>   # the SDK appends /v1/traces
export OTEL_EXPORTER_OTLP_HEADERS=<headers>
export OTEL_SERVICE_NAME=my-agent
```

| Backend | `OTEL_EXPORTER_OTLP_ENDPOINT` | `OTEL_EXPORTER_OTLP_HEADERS` | How memory spans show |
|---|---|---|---|
| [Datadog LLM Observability](https://docs.datadoghq.com/llm_observability/instrumentation/otel_instrumentation/) | `https://otlp.<your Datadog site>` | `dd-api-key=<key>,dd-otlp-source=llmobs,DD-LLMObs-Enabled=true` | Each trace needs one span with `gen_ai.operation.name`, so memory spans alone qualify. Operation names Datadog doesn't map show as `workflow` spans. HTTP only, no gRPC. |
| [Langfuse](https://langfuse.com/integrations/native/opentelemetry) | `https://cloud.langfuse.com/api/public/otel` (EU), `https://us.cloud.langfuse.com/api/public/otel` (US) | `Authorization=Bearer <sk-lf-...>,langfuse-project-id=<project id>,x-langfuse-ingestion-version=4` | Groups by `gen_ai.conversation.id` as the session. `user.id` (with `recordOwnerId`) becomes the user. HTTP only. |
| [LangSmith](https://docs.langchain.com/langsmith/trace-with-opentelemetry) | `https://api.smith.langchain.com/otel` (US), `https://eu.api.smith.langchain.com/otel` (EU) | `x-api-key=<key>` (plus `Langsmith-Agent-Id` and `Langsmith-Agent-Environment` together, if used) | Maps `gen_ai.*` attributes. |
| [Arize AX](https://arize.com/docs/ax/concepts/otel-openinference/exporter) | `https://otlp.arize.com` | `arize-space-id=<space id>,authorization=<api key>` | Arize reads OpenInference first. GenAI spans arrive as generic spans. |
| [Honeycomb](https://docs.honeycomb.io/send-data/opentelemetry/) | `https://api.honeycomb.io` (US), `https://api.eu1.honeycomb.io` (EU) | `x-honeycomb-team=<api key>` | Every attribute can be queried. Group by `gen_ai.operation.name`. |
| [Grafana Cloud](https://grafana.com/docs/grafana-cloud/send-data/otlp/send-data-otlp/) | `https://otlp-gateway-<region>.grafana.net/otlp` (copy it from your stack's OpenTelemetry tile) | `Authorization=Basic <base64 of instanceId:token>`. Strip the trailing newline from `base64`. | Tempo traces. Search by span attribute. |
| [New Relic](https://docs.newrelic.com/docs/opentelemetry/best-practices/opentelemetry-otlp/) | `https://otlp.nr-data.net` (US), `https://otlp.eu01.nr-data.net` (EU) | `api-key=<license key>` | Attribute values over 4095 characters are cut, which matters for `gen_ai.memory.records`. Set `OTEL_ATTRIBUTE_VALUE_LENGTH_LIMIT=4095`. |
| [Google Cloud Trace](https://docs.cloud.google.com/trace/docs/migrate-to-otlp-endpoints) | `https://telemetry.googleapis.com` | None. Auth is Application Default Credentials through `google-auth` / `google-auth-library`. Set `gcp.project_id` in `OTEL_RESOURCE_ATTRIBUTES`. | Spans with attributes. |
| [AWS CloudWatch / X-Ray](https://docs.aws.amazon.com/AmazonCloudWatch/latest/monitoring/CloudWatch-OTLPEndpoint.html) | `https://xray.<region>.amazonaws.com/v1/traces` | SigV4. AWS documents sending through an OpenTelemetry Collector with `sigv4authextension`, not straight from the SDK. | Transaction Search. |
| [Arize Phoenix](https://arize.com/docs/phoenix) (self-hosted) | `http://localhost:6006` | None by default | Spans and attributes show. The span kind is `UNKNOWN`, because Phoenix sets kinds from OpenInference. Refuses OTLP/JSON. |
| Self-hosted Jaeger, Grafana Tempo or an OpenTelemetry Collector | `http://localhost:4318`, or wherever the receiver listens | None by default | Spans with every attribute. |

### What has been verified

Tested on 2026-12-24, with the real SDK clients against a local stand-in
for the Agent Memory service. Each run made a parent span and every
instrumented call, including one that failed with a 404. The check then read
the traces back from each backend's query API. It confirmed the span names,
`gen_ai.operation.name`, provider, agent id, nesting under the parent, the
404 as an error with `error.type`, the ingestion record count, the captured
content, and the context pack id and query.

| Backend | Python, direct | TypeScript, direct | Through the Collector (Python HTTP and gRPC, TypeScript JSON and protobuf) |
|---|---|---|---|
| OpenTelemetry Collector contrib 0.167.0 | yes | yes | n/a |
| Jaeger 2.23.0 (all-in-one) | yes | yes | yes |
| Grafana Tempo 3.0.0 | yes | yes | yes |
| Arize Phoenix 23.3.0 | yes | protobuf only | yes |

The hosted backends in the table above are **not verified**: their settings
come from vendor docs, and testing them needs accounts.

To send to more than one backend, add one span processor per exporter, or run
an OpenTelemetry Collector and fan out there.

## Both directions at once (TypeScript)

`OtelAdapter.spanProcessor()` ingests GenAI spans into Agent Memory. The
memory spans this instrumentation makes, including the one for the adapter's
own ingestion, hold no messages, so they write nothing back and the two can
share a tracer provider without a loop (`test/otel-instrumentation.test.ts`
checks this).
