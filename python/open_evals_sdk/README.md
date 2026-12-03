# Open Evals Python SDK

Last updated: 2026-11-16

Install the existing client independently of the optimizer runtime, web app, or
database. Python 3.11+; no runtime dependencies. From a repository checkout:

```sh
python3 -m pip install ./python/open_evals_sdk
```

Consumers can use a commit-pinned Git dependency with subdirectory
`python/open_evals_sdk`. No PyPI publication is claimed.

```python
import os
from open_evals_sdk import OpenEvalsPythonClient

client = OpenEvalsPythonClient(
    endpoint=os.environ["OPEN_EVALS_URL"],
    api_key=os.environ["OPEN_EVALS_API_KEY"],
)
# Supply actual execution evidence when explicitly calling submit_trace.
```

The `submit_trace`, `resolve_prompt`, `record_exposure`, and
`record_outcome` methods return HTTP status and propagate
HTTP/connection errors. Valid payloads retain their wire encoding. JSON
object keys must be strings and numeric values must be finite. Set an
explicit service root without a trailing slash and keep the project key
server-side. Delivery requires an authorized running service.

## Submit a workspace evaluation

```python
artifact = client.evaluate(draft, session_cookie=os.environ["OPEN_EVALS_SESSION_COOKIE"])
```

Build `draft` from a saved dataset version and the supplied outputs.
Pass the raw cookie header value for a workspace session with
`evals:write` on a server-side caller. Use HTTPS for remote services.
You can omit the cookie when using a local service configured for
unauthenticated loopback development. The method sends workspace credentials
only on the evaluation request.

The method returns the original JSON artifact bytes for HTTP 201 and replay
HTTP 200, through the 4 MiB limit for run records. HTTP errors, including
redirects, propagate to the caller. Save the returned bytes to verify the
artifact with `open-evals engine verify`.
[Workspace request and replay contract](../../docs/workspace-engine-runs.md#submit-from-the-typescript-or-python-sdk)

For registered LLM and agent graphs, use `start_system_run`,
`get_system_run`, and `compare_system_runs` with a workspace session.
These methods return the HTTP status and original bytes, including the
202 execution state when the run is still active.
[Graph SDK examples and response semantics](../../docs/workspace-system-runs.md#run-and-compare-from-the-sdks)

The single canonical module moved from
`python/open_evals_optimizers/src/open_evals_sdk.py`. Source-path consumers must
install this package or update their source path. Optimizers do not bundle a
second implementation.

After installation:

```sh
python3 -m unittest discover -s python/open_evals_sdk/tests -v
```

The SDK checks use mocked HTTP and an ephemeral loopback server.
[Trace service and privacy contract](../../docs/trace-ingestion.md)

For source checks without installation, run from the repository root:

```sh
PYTHONDONTWRITEBYTECODE=1 PYTHONPATH=python/open_evals_sdk/src python3 -m unittest discover -s python/open_evals_sdk/tests -v
```

Read [delivery semantics and evidence](theory.md) for serialization, failure
handling, and the difference between HTTP delivery and evaluation.
[The test guide](tests/README.md) records mocked boundaries and remaining proof.
