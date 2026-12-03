"""Exercise historical scope, bound matrix execution and transport parity."""

from __future__ import annotations

import json
import os
import subprocess
import sys
import threading
import unittest
from copy import deepcopy
from pathlib import Path
from urllib.request import Request, urlopen
from wsgiref.simple_server import make_server

from open_evals_engine.artifacts import ArtifactError, encode_artifact, execute_plan
from open_evals_engine.context_artifact import (
    REQUEST_SCHEMA,
    bind_matrix_context,
    prepare_context_artifact,
    verify_context_artifact,
)
from open_evals_engine.worker_api import create_app

PACKAGE = Path(__file__).resolve().parents[1]
CLI = PACKAGE.parent.parent / "apps/cli/bin/open-evals.mjs"
TOKEN = "fixture-context-worker-token-only"


def fixture() -> dict:
    source = {
        "domain": "refunds",
        "ref": "private-ref",
        "sha256": "a" * 64,
        "company_id": "acme",
    }
    rule = {
        "statement": "Review refund approval.",
        "authority": "company_mandatory",
        "source": source,
    }
    return {
        "schema": REQUEST_SCHEMA,
        "config_id": "confirmation-quality",
        "target_slug": "support",
        "mode": "gate",
        "snapshot_at": "2024-05-01T16:00:00+02:00",
        "scope": {"kind": "current_company", "company_id": "acme"},
        "requested_domains": ["refunds", "billing"],
        "rules": [
            {
                **rule,
                "id": "active",
                "effective_from": "2024-05-01T14:00:00Z",
                "effective_until": "2024-06-01T00:00:00Z",
            },
            {**rule, "id": "expired", "effective_until": "2024-05-01T14:00:00Z"},
            {**rule, "id": "future", "effective_from": "2024-06-01T00:00:00Z"},
        ],
        "evidence": [
            {
                "id": "billing-note",
                "source": {**source, "domain": "billing"},
                "observed_at": "2024-05-01T13:00:00Z",
                "content": {"policy": "after review"},
            }
        ],
    }


def matrix(fingerprint: str) -> dict:
    base = json.loads((PACKAGE / "examples/deterministic-plan.json").read_bytes())
    base["evaluators"] = [
        {
            "name": "pinned-context",
            "metric_id": "rouge_l",
            "threshold": 100,
            "params": {"reference": "$context.context_pack.fingerprint"},
        }
    ]
    base["rows"] = [
        {
            "row_id": "one",
            "input": "fixture",
            "output": fingerprint,
            "context": {"existing": True},
            "metadata": {"company_id": "acme"},
        }
    ]
    return base


class ContextArtifactTests(unittest.TestCase):
    def test_as_of_rules_use_inclusive_start_and_exclusive_end(self):
        request = fixture()
        result = prepare_context_artifact(request)
        pack = result["preview"]["context_pack"]
        self.assertEqual(pack["snapshot_at"], "2024-05-01 14:00:00+00:00")
        self.assertEqual(
            [rule["rule_id"] for rule in pack["company_rules"]], ["active"]
        )
        self.assertEqual(pack["missing_requirements"], [])
        self.assertTrue(result["eligible_for_gate"])
        verification = {
            "request": request,
            "record": result,
            "expected_fingerprint": result["fingerprint"],
        }
        self.assertTrue(verify_context_artifact(verification)["verified"])
        bad = deepcopy(verification)
        bad["record"]["preview"]["context_pack"]["company_rules"][0]["statement"] = (
            "changed"
        )
        with self.assertRaisesRegex(ArtifactError, "context_record_replay_mismatch"):
            verify_context_artifact(bad)

    def test_foreign_scope_future_facts_and_incomplete_gates_cannot_be_used(self):
        request = fixture()
        changed = deepcopy(request)
        changed["rules"][1]["source"] = {
            **changed["rules"][1]["source"],
            "company_id": "other-company",
        }
        with self.assertRaisesRegex(ArtifactError, "context_source_scope_mismatch"):
            prepare_context_artifact(changed)
        future = deepcopy(request)
        future["evidence"][0]["observed_at"] = "2024-05-01T14:01:00Z"
        with self.assertRaisesRegex(
            ArtifactError, "context_evidence_postdates_snapshot"
        ):
            prepare_context_artifact(future)
        invalid_authority = deepcopy(request)
        invalid_authority["rules"][0]["authority"] = "user_preference"
        with self.assertRaisesRegex(
            ArtifactError, "context_rule_authority_scope_mismatch"
        ):
            prepare_context_artifact(invalid_authority)
        for mode, expected in (
            ("gate", "gate_context_requirements_missing"),
            ("diagnostic", "matrix_requires_gate_context"),
        ):
            incomplete = {**request, "mode": mode, "evidence": []}
            pin = prepare_context_artifact(incomplete)
            self.assertFalse(pin["eligible_for_gate"])
            self.assertEqual(
                pin["preview"]["context_pack"]["missing_requirements"], ["billing"]
            )
            with self.assertRaisesRegex(ArtifactError, expected):
                bind_matrix_context(
                    {
                        "request": incomplete,
                        "expected_fingerprint": pin["fingerprint"],
                        "matrix_plan": matrix(pin["fingerprint"]),
                    }
                )

    def test_bound_matrix_checks_scope_and_consumes_projected_context(self):
        request = fixture()
        fingerprint = prepare_context_artifact(request)["fingerprint"]
        apply = {
            "request": request,
            "expected_fingerprint": fingerprint,
            "matrix_plan": matrix(fingerprint),
        }
        bound = bind_matrix_context(apply)
        case = bound["plan"]["rows"][0]
        self.assertEqual(case["context"]["dataset_context"], {"existing": True})
        self.assertNotIn(b"private-ref", encode_artifact(case["context"]))
        self.assertEqual(
            case["context"]["context_pack"]["rules"][0]["rule_id"], "active"
        )
        self.assertEqual(execute_plan(bound["plan"])["decision"], "pass")
        self.assertNotEqual(execute_plan(apply["matrix_plan"])["decision"], "pass")
        foreign = deepcopy(apply)
        foreign["matrix_plan"]["rows"][0]["metadata"]["company_id"] = "other-company"
        with self.assertRaisesRegex(ArtifactError, "context_matrix_row_scope_mismatch"):
            bind_matrix_context(foreign)
        with self.assertRaisesRegex(ArtifactError, "matrix_already_has_context_pack"):
            bind_matrix_context({**apply, "matrix_plan": bound["plan"]})
        user_context = deepcopy(request)
        user_context["scope"] = {
            "kind": "current_user",
            "company_id": "acme",
            "user_id": "user-a",
        }
        user_context["rules"].append(
            {
                "id": "preference",
                "statement": "Use concise status messages.",
                "authority": "user_preference",
                "source": {**request["rules"][0]["source"], "user_id": "user-a"},
            }
        )
        user = prepare_context_artifact(user_context)
        user_matrix = matrix(user["fingerprint"])
        user_apply = {
            "request": user_context,
            "expected_fingerprint": user["fingerprint"],
            "matrix_plan": user_matrix,
        }
        user_matrix["rows"][0]["metadata"]["user_id"] = "user-b"
        with self.assertRaisesRegex(ArtifactError, "context_matrix_row_scope_mismatch"):
            bind_matrix_context(user_apply)
        user_matrix["rows"][0]["metadata"]["user_id"] = "user-a"
        self.assertEqual(
            execute_plan(bind_matrix_context(user_apply)["plan"])["decision"], "pass"
        )

    def test_node_cli_and_authenticated_api_reproduce_context_operations(self):
        source = fixture()
        record = prepare_context_artifact(source)
        verify = {
            "request": source,
            "record": record,
            "expected_fingerprint": record["fingerprint"],
        }
        bind = {
            "request": source,
            "matrix_plan": matrix(record["fingerprint"]),
            "expected_fingerprint": record["fingerprint"],
        }
        operations = [
            ("prepare", source, record),
            ("verify", verify, verify_context_artifact(verify)),
            ("bind-matrix", bind, bind_matrix_context(bind)),
        ]
        env = {
            **os.environ,
            "PYTHONPATH": str(PACKAGE / "src"),
            "OPEN_EVALS_PYTHON": sys.executable,
            "PYTHONDONTWRITEBYTECODE": "1",
        }
        with make_server("127.0.0.1", 0, create_app(TOKEN)) as server:
            thread = threading.Thread(target=server.serve_forever, daemon=True)
            thread.start()
            try:
                for operation, document, expected in operations:
                    encoded = encode_artifact(document)
                    cli = subprocess.run(
                        ["node", str(CLI), "engine", f"context-{operation}", "-"],
                        input=encoded,
                        capture_output=True,
                        env=env,
                        check=True,
                        timeout=10,
                    )
                    self.assertEqual(cli.stdout, encode_artifact(expected) + b"\n")
                    uri = (
                        f"http://127.0.0.1:{server.server_port}/v1/contexts/{operation}"
                    )
                    headers = {
                        "Authorization": f"Bearer {TOKEN}",
                        "Content-Type": "application/json",
                    }
                    with urlopen(
                        Request(uri, data=encoded, headers=headers), timeout=8
                    ) as reply:
                        self.assertEqual(
                            (reply.status, reply.read()), (200, cli.stdout)
                        )
            finally:
                server.shutdown()
                thread.join(timeout=5)
