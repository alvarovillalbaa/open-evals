# Python SDK tests

Last updated: 2026-12-02

Run from the open-evals repository root with Python 3.11+:

```sh
PYTHONDONTWRITEBYTECODE=1 PYTHONPATH=python/open_evals_sdk/src python3 -m unittest discover -s python/open_evals_sdk/tests -v
```

This checks source directly; it does not install a package. The equivalent test
command after independent installation is in [the package README](../README.md).

All tests use authored inputs. `test_sdk.py` and
`integration/test_transport_contract.py` mock the project-scoped HTTP
transport and cover method routes, headers, configuration, JSON preservation,
response cleanup, repeated identities and failure propagation.
`integration/test_evaluation_transport.py` uses an ephemeral loopback HTTP
server to exercise workspace submission, artifact bytes, redirects and HTTP
errors through the real socket transport.
`integration/test_workspace_request_contract.py` uses the real SDK's
request objects and authored opener responses. It checks graph routes,
original bytes, replay metadata, closing, and bounded response reads.
Run these checks in an environment that disallows socket binding.

```sh
PYTHONDONTWRITEBYTECODE=1 PYTHONPATH=python/open_evals_sdk/src \
  python3 -m unittest discover -s python/open_evals_sdk/tests/integration \
  -p test_workspace_request_contract.py -v
```

The project transport checks non-finite numeric values and non-string keys inside
nested containers. The key-collision fixture uses an integer and its string
form in the same object. A positive control compares the outgoing bytes for
valid Unicode, Boolean, null and shared values.

Select the new lane with unittest's `-s python/open_evals_sdk/tests/integration`.
No new runner dependency or CI change is required. Read
[delivery theory](../theory.md) for the meaning of each evidence boundary.

Endpoint authentication, TLS, persistence, deployed evaluation, and
independent installation require separate verification.
