# Delivery semantics and research evidence

Last updated: 2026-12-02

## A request is a transport operation

The Python client serializes a supplied payload with `json.dumps`, encodes the
result as UTF-8, and builds an explicit HTTP POST request. Non-ASCII text may
appear as JSON escape sequences while decoding to the same text. Python's
[JSON documentation](https://docs.python.org/3.11/library/json.html) describes
these encoding rules. The client does not validate an experiment protocol,
collect missing observations, or execute an evaluation.

Each call passes the request to `urllib.request.urlopen` with a 30-second timeout
for blocking operations. That argument is not a guaranteed total wall-clock
deadline. The HTTP response is used as a context manager and the client returns
its status; it does not decode the response body. In particular,
`resolve_prompt` returns a status, not resolved prompt content. See the standard
library's [transport contract](https://docs.python.org/3.11/library/urllib.request.html#urllib.request.urlopen).

## Each JSON object name must have one meaning

Python can distinguish an integer key from a string key. JSON object
names are strings. For example, `{7: "first", "7": "second"}` can produce
two fields named `"7"` if the serializer converts the integer key. A
receiver might keep only the second value, changing which observation the
evidence represents. The SDK requires string keys in every nested object,
including objects within lists and tuples. It also rejects NaN and both
infinities, which are outside JSON's number grammar.

These checks run before the client calls transport. A valid payload keeps
its original JSON encoding. Experiment identity and timestamp ordering are
the producer's responsibility. [Lab trace example](../../../lab/docs/references/open-evals-integration.md#bind-a-trace-to-one-record-and-interval)

## Serialization, delivery, evaluation

Serialization success means a request body was produced. A returned HTTP status
means the supplied transport returned a response. Server acceptance/persistence
and an evaluation outcome require their own evidence; the SDK does not turn
delivery into an evaluation result.

The client propagates serialization, HTTP, connection, and timeout exceptions.
It does not automatically retry or deduplicate calls. After a connection failure,
a caller may not know whether a server processed the request before the response
was lost. Do not interpret a failed client call as proof of no server-side effect.
Retain execution identities and the original evidence, and consult the server's
operation contract before deliberately replaying a write.

## Test the boundary without replacing the behavior

The tests use real SDK serialization and request construction, while replacing
`urlopen` with authored responses or exceptions. They assert request content,
failure propagation, and response cleanup without making a network call. This
keeps the transformation under test real. Python's
[mock guidance](https://docs.python.org/3.11/library/unittest.mock.html#where-to-patch)
explains why a replacement must target the name looked up by the code.

The small example below demonstrates the boundary using only authored data:

```python
from unittest.mock import MagicMock, patch
from open_evals_sdk import OpenEvalsPythonClient

response = MagicMock()
response.__enter__.return_value.status = 202
with patch("open_evals_sdk.urllib.request.urlopen", return_value=response) as send:
    status = OpenEvalsPythonClient("https://service.example.invalid").submit_trace(
        {"traceId": "authored-example", "output": "authored fixture"}
    )
assert status == 202
assert send.call_count == 1
```

## Read a workspace artifact without reserializing it

A graph start can return `202` with a running-state document. A later read
can return `200` with the saved artifact and a replay indicator. The SDK
exposes status, body bytes, and replay metadata as separate values. For
example, `b'{ "passed": false }\n'` and `b'{"passed":false}'` express the
same JSON value but have different byte digests. Returning the first form
as received lets a caller verify the digest published for those bytes.
A `200` response alone says nothing about the artifact's `passed` field.

Workspace methods check the operation's accepted status and JSON media
type before reading the body. `evaluate` reads up to 4 MiB plus one byte.
The extra byte distinguishes an exact 4 MiB artifact from a larger reply
with the same prefix. The response context closes on success and rejection.
The socket-free cases use real SDK methods and request objects with
authored responses at the opener boundary. The loopback cases exercise
actual local HTTP transport when the environment permits binding a socket.
[Workspace request checks](tests/integration/test_workspace_request_contract.py) · [Loopback checks](tests/integration/test_evaluation_transport.py)

## Evidence and privacy limits

The client sends the supplied values without client-side redaction. Minimize
evidence before transmission and follow the unchanged
[service/privacy contract](../../docs/trace-ingestion.md). A payload's IDs or
workspace fields are not access grants; service authorization owns that boundary.
An authored test fixture does not prove a real execution occurred.

These tests do not establish service authentication, actual network/TLS behavior,
server persistence/idempotency, evaluation quality, cross-version compatibility,
or installed-package contents. Those need separate checks in their owning
runtime and environment; this package does not create new product surfaces.
