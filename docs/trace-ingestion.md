# SDK trace evidence

Last updated 2026-12-02

Connect application instrumentation through the TypeScript or Python SDK.
Trace and span records supply evidence for evaluations and prompt improvement.
The product has no manual trace-upload form, CLI trace-file command or MCP
trace-ingestion tool. Existing `/runs/import` links redirect to `/evals/sdk`,
which explains the supported SDK workflow without sending data itself.

## Connect an actual application

The TypeScript source is [packages/sdk/src/index.ts](../packages/sdk/src/index.ts).
The Python source is
[open_evals_sdk.py](../python/open_evals_sdk/src/open_evals_sdk.py).
The Python client is an independent source package. From a repository checkout,
run `python3 -m pip install ./python/open_evals_sdk`. See the
[package guide](../python/open_evals_sdk/README.md) for compatibility.
Consuming projects should pin the Git commit and VCS subdirectory.
No public npm/PyPI release is established by this guide.

Configure the actual service URL and a server-held project API key explicitly.
TypeScript accepts `{ endpoint, apiKey }`; Python accepts `endpoint` and
`api_key`. Both attach the supplied key as `Authorization: Bearer ...`.
Neither trace client automatically reads `OPEN_EVALS_API_KEY`; the connection
examples at `/evals/sdk` read configuration and pass it to the client.
Set the endpoint rather than relying on defaults: the TypeScript development
default is `http://127.0.0.1:3216`, while the Python default is port 3000.
Use a service root without a trailing slash; Python concatenates it with the route.
Do not put a project key in browser code or a public export.

Call TypeScript `submitTrace(payload)` or Python `submit_trace(payload)` with
evidence from the real execution. This is explicit delivery, not an automatic
collector or a fabricated sample run. The trace normalizer recognizes:

- `traceId` or `id` as the external execution identity;
- `startedAt` (or `startTime`), optional `endedAt`, and `status`;
- `input`, `output`, `metadata`, `tags`, `environment` and `scopeKeys`;
- target/prompt identity fields, including `targetId`, `targetVersion`,
  `targetFingerprint`, `promptDefinitionId`, `promptVersionId`, `promptHash`
  and `sessionId`;
- `spans`, with captured IDs/parents, names, timing, input/output, messages and
  supported attributes such as `gen_ai.request.model` and `tool.name`.

Supply observed identities and timestamps. Missing fields may be defaulted by
the existing normalizer; that is not proof that an execution occurred. Payload
workspace/project fields are not access grants. The server resolves scope from
authentication, requires editor access and `traces:write` (or `admin` scope),
then passes its workspace/project context to ingestion. Local/demo and hosted
configuration remain distinct; this guide does not enable or weaken either.

Send observed trace and span times as ISO 8601 timestamps with `Z` or an
explicit numeric offset, such as `2026-11-20T04:26:04.123456-05:00`.
The SDK serializes the supplied text. The receiver preserves valid timestamps
in the trace and span timing fields during redaction. PostgreSQL stores the
corresponding instant at microsecond resolution. Text in inputs, outputs, and
other content fields still goes through normal redaction.
[PostgreSQL timestamp types](https://www.postgresql.org/docs/17/datatype-datetime.html)

## Delivery and buffering

| SDK operation | Existing wire endpoint | Result |
| --- | --- | --- |
| TypeScript `submitTrace` | `POST /api/v1/traces` | `Response`; check `ok` and handle failures |
| TypeScript `submitTraces` | `POST /api/v1/traces/batch` | `Response`; explicit array or JSONL string |
| TypeScript `flush` | `POST /api/v1/traces/batch` | Buffered count after an OK response; throws on non-OK |
| Python `submit_trace` | `POST /api/v1/traces` | HTTP status; HTTP/connection exceptions propagate |

TypeScript `startTrace` buffers a normalized trace. Use the trace returned by
`startSpan(trace, span)` for the next call on the same client. The buffer
then contains the updated span tree. An optional positive `flushIntervalMs`
starts a timer. Await `flush()` before closing the client. `close()` stops
the timer, and `flush()` removes entries as it prepares the request.
An unsuccessful HTTP response causes `flush()` to throw. Retain source
evidence until delivery is confirmed.

### Caller identity and content identity

If the caller supplies `traceId: "run-1"`, local normalization gives the
trace an internal `id` and records `run-1` as its `externalTraceId`.
When flushing, the SDK projects the external identity back into `traceId`
and does the same for each `spanId`. A child span whose `parentSpanId` is
`"step-1"` still refers to the caller's `step-1` after ingestion.
The wire representation carries the observed timestamps and omits the SDK's
local ingestion time. Two deliveries with the same observed fields therefore
produce the same receiver content hash even if the local normalization
occurred at different times. The receiver stores one trace per workspace,
source, external ID and content hash. Changed evidence receives a new
stored trace ID. Separate workspaces can use the same external ID.
Ingestion receipts report the stored trace and span IDs, including
legacy IDs when the submitted content matches an earlier record.

The SDK unit suite checks the buffered request directly with
`pnpm --filter @open-evals/sdk test`. To also exercise
the trace and batch handlers locally, run this from a full source checkout
with Node 24. The test substitutes the HTTP transport, authentication and
persistence at the boundaries.

```sh
node --experimental-vm-modules --test packages/sdk/tests/trace-wire.node.mjs
```

[Source verification receipt](results/2026/11-20/buffered-trace-wire-acceptance-v1.json)

## Data policy and transport retirement

Both SDKs send the supplied payload without client-side redaction. Minimize and
review it before transmission; omit credentials and hidden model chain-of-thought.
The trace routes request server-side redaction. The current redactor recognizes
specific sensitive key names and email/phone/secret patterns; it is not a complete
sensitive-data detector or protection before data reaches the service. Historical
evaluation remains fail-closed until its data-policy fingerprint is resolved.

The generic adapter applies `redactValue` to each record before normalization.
The existing normalizer still emits `redactionState: "raw"`; this change does
not repair that marker or treat it as a new redaction attestation.

Single and batch endpoints remain because the SDK uses them.
`POST /api/v1/otlp/v1/traces` is retired: after its unchanged editor/`traces:write`
authentication check, an authorized request receives HTTP 410 with
`trace_import_retired` and guidance to `/evals/sdk`. The handler does not read
the request body or persist evidence. Authentication errors retain their existing
handling. Neither inspected SDK calls the retired route.

Existing server-side source labels such as `manual_json` and `manual_file` remain
legacy internal provenance labels. Stored traces, raw artifacts and the
export-normalization adapter library are preserved. The retained adapter source
does not provide an alternative product upload workflow. No SDK request shape,
single/batch transport or access policy is changed by the OTLP retirement.

SDK-only describes the supported user workflow, not technical client exclusivity:
an authenticated HTTP client can still use the retained routes under their
existing rules. No user-agent string is treated as proof of SDK identity.
