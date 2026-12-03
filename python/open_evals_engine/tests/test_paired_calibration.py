import json
import os
import subprocess
import sys
import unittest
from copy import deepcopy
from hashlib import sha256
from http.client import HTTPConnection
from pathlib import Path
from threading import Thread
from unittest.mock import patch
from wsgiref.simple_server import WSGIRequestHandler, make_server

from open_evals_engine.artifacts import ArtifactError, encode_artifact, execute_plan
from open_evals_engine.calibration.local_preview import (
    configure_local_preview,
    project_local_render,
    project_preview_receipts,
)
from open_evals_engine.calibration.matrix_source import (
    execute_matrix_calibration,
    prepare_matrix_calibration,
)
from open_evals_engine.calibration.paired import (
    EXACT_PROTOCOL_SCHEMA,
    PROTOCOL_SCHEMA,
    SUITE_PLAN_SCHEMA,
    check_pair_suite,
    execute_pair_protocol,
    prepare_pair_protocol,
    prepare_pair_protocol_from_previews,
    prepare_pair_suite,
    verify_pair_record,
)
from open_evals_engine.calibration.promptfoo_source import (
    preview_promptfoo_calibration,
    project_promptfoo_calibration,
)
from open_evals_engine.calibration.receipt_source import prepare_receipt_pair_input
from open_evals_engine.promptfoo import PLAN_SCHEMA as PROMPTFOO_IMPORT_SCHEMA
from open_evals_engine.promptfoo import import_promptfoo
from open_evals_engine.worker_api import create_app

TOKEN = "paired-calibration-local-fixture-no-credentials"
ENGINE_SOURCE = Path(__file__).resolve().parents[1] / "src"
ENGINE_IMPORT_PATH = os.environ.get("OPEN_EVALS_TEST_ENGINE_PATH", str(ENGINE_SOURCE))


class QuietHandler(WSGIRequestHandler):
    def log_message(self, *args):
        pass


def render_fixture():
    return {
        "id": "reserve-baseline",
        "dataset_sha256": "d" * 64,
        "expected_rows": ["case-a", "case-b"],
        "captures": [
            {
                "row_id": alias,
                "sha256": digest * 64,
                "instrument_sha256": "1" * 64,
                "view_fingerprint": "2" * 16,
            }
            for alias, digest in (("case-a", "a"), ("case-b", "b"))
        ],
    }


class LocalCalibrationPreviewTests(unittest.TestCase):
    def test_projection_checks_full_cohort_with_one_instrument_and_view(self):
        request = render_fixture()
        preview = project_preview_receipts(request)
        self.assertEqual(preview["rows"], {"case-a": "a" * 64, "case-b": "b" * 64})
        self.assertEqual(
            set(preview), {"id", "dataset_sha256", "instrument_sha256", "rows"}
        )
        for key, replacement in {
            "row_id": "case-a",
            "sha256": "wrong",
            "instrument_sha256": "0" * 64,
            "view_fingerprint": "0" * 16,
            "raw_prompt": "private",
        }.items():
            with self.subTest(key=key), self.assertRaises(ArtifactError):
                changed = deepcopy(request)
                changed["captures"][1][key] = replacement
                project_preview_receipts(changed)
        with self.assertRaises(ArtifactError):
            project_preview_receipts({**request, "captures": request["captures"][:1]})

    def test_normalized_render_requires_rubric_metadata_and_drops_private_content(self):
        request = render_fixture()
        aliases = {"private-a": "case-a", "private-b": "case-b"}
        output = []
        for row, capture in zip(aliases, request["captures"], strict=True):
            metadata = {
                "calibration_preview": {
                    k: v for k, v in capture.items() if k != "row_id"
                },
                "renderedGradingPrompt": "private prompt",
            }
            assertion = {"type": "llm-rubric"}
            output.append(
                {
                    "row_id": row,
                    "results": [
                        {
                            "name": "quality",
                            "properties": {
                                "properties": {
                                    "assertion": assertion,
                                    "metadata": metadata,
                                }
                            },
                        }
                    ],
                }
            )
        response = {"status": "completed", "output_items": output}
        options = {
            "aliases": aliases,
            "slot": request["id"],
            "dataset_sha256": request["dataset_sha256"],
            "evaluator": "quality",
        }
        self.assertEqual(
            project_local_render(response, **options), project_preview_receipts(request)
        )
        metadata["cachedResponse"] = True
        with self.assertRaisesRegex(ArtifactError, "fresh local render"):
            project_local_render(response, **options)
        del metadata["cachedResponse"]
        assertion["type"] = "contains"
        with self.assertRaisesRegex(ArtifactError, "fresh local render"):
            project_local_render(response, **options)

    def test_config_accepts_literal_cases_only(self):
        provider_id = "file://trusted-preview-provider.py"
        config = {
            "tests": [
                {
                    "vars": {"output": "literal output"},
                    "assert": [
                        {
                            "type": "llm-rubric",
                            "provider": {
                                "id": "original",
                                "label": "quality",
                                "config": {"judge_capture": {"fixture": True}},
                            },
                        }
                    ],
                }
            ]
        }
        rewritten = configure_local_preview(config, provider_id=provider_id)
        self.assertEqual(
            rewritten["providers"], [{"id": provider_id, "config": {"role": "target"}}]
        )
        self.assertEqual(
            rewritten["tests"][0]["assert"][0]["provider"]["id"], provider_id
        )
        self.assertEqual(config["tests"][0]["assert"][0]["provider"]["id"], "original")
        for replacement in ("{{other}}", " file://local.txt", {"$ref": "inner.json"}):
            config["tests"][0]["vars"]["output"] = [replacement]
            with (
                self.subTest(replacement=replacement),
                self.assertRaisesRegex(ArtifactError, "literal case values"),
            ):
                configure_local_preview(config, provider_id=provider_id)


def fixture(check, threshold, rounds, *, schema=PROTOCOL_SCHEMA, rows=None):
    instruments = {
        "baseline": "a" * 64,
        "candidate": "a" * 64 if check == "golden" else "b" * 64,
    }
    rows = rows or {"r1": "1" * 64, "r2": "2" * 64}
    protocol = {
        "schema": schema,
        "check": check,
        "threshold": threshold,
        "dataset_sha256": "f" * 64,
        "rows": rows,
        "instruments": instruments,
        "runs": [
            {side: f"{side}-{index}" for side in instruments}
            for index in range(len(rounds))
        ],
    }
    pairs = []
    for identifiers, values in zip(protocol["runs"], rounds, strict=True):
        pair = {}
        for (side, id_), measurements in zip(identifiers.items(), values, strict=True):
            pair[side] = {
                "id": id_,
                "source_sha256": sha256(id_.encode()).hexdigest(),
                "instrument_sha256": instruments[side],
                "rows": {
                    row_id: {"evidence_sha256": evidence, "value": measurement}
                    for (row_id, evidence), measurement in zip(
                        rows.items(), measurements, strict=True
                    )
                },
            }
        pairs.append(pair)
    return {
        "protocol": protocol,
        "protocol_fingerprint": prepare_pair_protocol(protocol)["fingerprint"],
        "pairs": pairs,
    }


def matrix_fixture(check="golden"):
    def plan(id_):
        value = {
            "schema": "open-evals-engine-plan-v1",
            "dataset": "bounded-values",
            "dataset_kind": "calibration",
            "eval_set": id_,
            "threshold": 50,
            "rows": [
                {
                    "row_id": "opaque-row",
                    "input": "unshared-data-fixture",
                    "output": '{"value":75}',
                }
            ],
            "evaluators": [
                {
                    "name": "bounds",
                    "metric_id": "numeric_within",
                    "threshold": 100,
                    "params": {
                        "path": "value",
                        "minimum": "$expected" if check == "golden" else 50,
                    },
                },
            ],
        }
        return value

    baseline, candidate = plan("before"), plan("after")
    if check == "golden":
        candidate["rows"][0]["expected"] = 90
    else:
        candidate["evaluators"][0]["params"]["minimum"] = 90
    return {
        "check": check,
        "threshold": 95 if check == "labels" else 0,
        "evaluator": "bounds",
        "pairs": [{"baseline": baseline, "candidate": candidate}],
    }


def matrix_run_input(request, sealed):
    pairs = []
    for pair in request["pairs"]:
        sources = {}
        for side, plan in pair.items():
            record = execute_plan(plan)
            sources[side] = {"record": record, "fingerprint": record["fingerprint"]}
        pairs.append(sources)
    return {
        "protocol": sealed["protocol"],
        "protocol_fingerprint": sealed["fingerprint"],
        "evaluator": request["evaluator"],
        "pairs": pairs,
    }


def receipt_archive(run):
    sealed = prepare_pair_protocol(run["protocol"])
    runs = []
    for pair in run["pairs"]:
        for arm in pair.values():
            rows = {}
            for alias, observation in arm["rows"].items():
                value = observation["value"]
                rows[alias] = {
                    "passed": value == "pass"
                    if isinstance(value, str)
                    else value >= 90,
                    "score": None if isinstance(value, str) else value,
                    "cached": False,
                    "response_id": f"private-{arm['id']}-{alias}",
                    "rubric_sha256": "c" * 64,
                    "evidence_sha256": observation["evidence_sha256"],
                    "instrument_sha256": arm["instrument_sha256"],
                }
            runs.append(
                {"id": arm["id"], "source_sha256": arm["source_sha256"], "rows": rows}
            )
    return {
        "sealed_protocol": sealed,
        "expected_protocol_fingerprint": sealed["fingerprint"],
        "runs": list(reversed(runs)),
    }


class PairedCalibrationTests(unittest.TestCase):
    def test_archived_receipts_project_to_exact_pairs_without_private_identifiers(self):
        for source in (
            fixture("stability", 2, [((90, 80), (95, 90))]),
            fixture("labels", 95, [(("pass", "pass"), ("pass", "fail"))]),
        ):
            with self.subTest(check=source["protocol"]["check"]):
                archived = receipt_archive(source)
                projected = prepare_receipt_pair_input(archived)
                self.assertEqual(encode_artifact(projected), encode_artifact(source))
                self.assertNotIn(b"private-", encode_artifact(projected))
                self.assertEqual(execute_pair_protocol(projected)["decision"], "fail")
        for field, invalid, error in (
            ("cached", True, "measurement_mismatch"),
            ("instrument_sha256", "0" * 64, "measurement_mismatch"),
            ("evidence_sha256", "0" * 64, "measurement_mismatch"),
            (
                "response_id",
                archived["runs"][1]["rows"]["r1"]["response_id"],
                "response_reused",
            ),
        ):
            with self.subTest(field=field):
                changed = deepcopy(archived)
                changed["runs"][0]["rows"]["r1"][field] = invalid
                with self.assertRaisesRegex(ArtifactError, error):
                    prepare_receipt_pair_input(changed)
        changed = deepcopy(archived)
        changed["runs"][0]["source_sha256"] = changed["runs"][1]["source_sha256"]
        with self.assertRaisesRegex(ArtifactError, "source_reused"):
            prepare_receipt_pair_input(changed)
        with self.assertRaisesRegex(ArtifactError, "protocol_pin_mismatch"):
            prepare_receipt_pair_input(
                {**archived, "expected_protocol_fingerprint": "0" * 64}
            )

    def test_promptfoo_golden_replays_original_receipts_and_rejects_view_changes(self):
        archive = (
            ENGINE_SOURCE.parents[2]
            / "docs/results/2026/11-21/promptfoo-golden-calibration"
        )

        def load(name):
            return json.loads((archive / name).read_bytes())

        def digest(value):
            return sha256(encode_artifact(value)).hexdigest()

        def project(slot, preview, *, export=None):
            if export is None:
                export = load(f"{slot}/promptfoo-export.json")
            plan = load(f"{slot}/import-report.json")["plan"]
            plan["source_sha256"] = digest(export)
            return project_promptfoo_calibration(
                {
                    "id": slot,
                    "check": "golden",
                    "golden": preview["golden"],
                    "evaluator": preview["instrument"]["evaluator"],
                    "artifacts_sha256": preview["instrument"]["artifacts_sha256"],
                    "source": {
                        "report": import_promptfoo({"plan": plan, "export": export}),
                        "export": export,
                        "expected_plan_fingerprint": digest(plan),
                    },
                }
            )

        previews, results = [], []
        for iteration in (1, 2):
            fragments, runs = {}, {}
            for side in ("baseline", "candidate"):
                slot = f"{side}-{iteration}"
                preview = load(f"{slot}/preview-input.json")
                fragments[side] = preview_promptfoo_calibration(preview)
                runs[side] = project(slot, preview)
            previews.append(fragments)
            results.append(runs)
        planning = {"check": "golden", "threshold": 5, "pairs": previews}
        sealed = prepare_pair_protocol_from_previews(planning)
        self.assertEqual(sealed, load("golden-protocol.json"))
        collection = {
            "protocol": sealed["protocol"],
            "protocol_fingerprint": sealed["fingerprint"],
            "pairs": results,
        }
        report = execute_pair_protocol(collection)
        self.assertEqual(report, load("golden-report.json"))
        self.assertNotIn(b"Hello Grace", encode_artifact(report))
        baseline = load("baseline-1/preview-input.json")
        candidate = load("candidate-1/preview-input.json")

        leaked = deepcopy(baseline)
        leaked["rows"]["r1"]["vars"]["expected"] = leaked["golden"]["references"]["r1"]
        with self.assertRaisesRegex(
            ArtifactError, "promptfoo_golden_reference_in_baseline"
        ):
            preview_promptfoo_calibration(leaked)
        leaked = deepcopy(baseline)
        leaked["rows"]["r1"]["judge_prompt"] = candidate["rows"]["r1"]["judge_prompt"]
        with self.assertRaisesRegex(
            ArtifactError, "promptfoo_golden_reference_in_baseline"
        ):
            preview_promptfoo_calibration(leaked)

        changed = deepcopy(candidate)
        changed["rows"]["r1"]["judge_prompt"] = (
            "Changed instructions.\n" + changed["rows"]["r1"]["judge_prompt"]
        )
        changed_pair = {
            **previews[0],
            "candidate": preview_promptfoo_calibration(changed),
        }
        with self.assertRaisesRegex(ArtifactError, "golden_calibration_judge_changed"):
            prepare_pair_protocol_from_previews({**planning, "pairs": [changed_pair]})

        export = load("candidate-1/promptfoo-export.json")
        row = export["results"]["results"][0]
        receipt = row["gradingResult"]["componentResults"][0]["metadata"]
        receipt["renderedGradingPrompt"] = baseline["rows"][row["vars"]["row_id"]][
            "judge_prompt"
        ]
        with self.assertRaisesRegex(
            ArtifactError, "promptfoo_golden_reference_missing_or_changed"
        ):
            project("candidate-1", candidate, export=export)

        export = load("baseline-1/promptfoo-export.json")
        export["config"]["metadata"]["open_evals_calibration_run"] = "candidate-1"
        wrong_view = project("candidate-1", baseline, export=export)
        results[0]["candidate"] = wrong_view
        with self.assertRaisesRegex(
            ArtifactError, "paired_calibration_golden_view_changed"
        ):
            execute_pair_protocol(collection)

    def test_promptfoo_projection_matches_the_frozen_judge_and_case(self):
        def digest(value):
            return sha256(encode_artifact(value)).hexdigest()

        evaluator = "rubric"
        variables = {"row_id": "r1", "input": "fixed case"}
        assertion = {
            "type": "llm-rubric",
            "metric": evaluator,
            "provider": "local:fixture",
        }

        def arm(side, rendered, score):
            return {
                "preview": {
                    "id": side,
                    "dataset": {"name": "cohort", "kind": "calibration"},
                    "instrument": {
                        "artifacts_sha256": digest(side),
                        "promptfoo_version": "0.121.17",
                        "prompt_id": "echo-prompt",
                        "provider_id": "echo",
                        "evaluator": evaluator,
                    },
                    "rows": {
                        "r1": {
                            "vars": variables,
                            "output": "fixed output",
                            "assertion": assertion,
                            "judge_prompt_sha256": sha256(
                                rendered.encode()
                            ).hexdigest(),
                        }
                    },
                },
                "export": {
                    "results": {
                        "version": 3,
                        "results": [
                            {
                                "vars": variables,
                                "testCase": {"vars": variables},
                                "response": {"output": "fixed output"},
                                "promptId": "echo-prompt",
                                "provider": {"id": "echo"},
                                "gradingResult": {
                                    "componentResults": [
                                        {
                                            "score": score,
                                            "pass": score >= 0.8,
                                            "assertion": assertion,
                                            "metadata": {
                                                "renderedGradingPrompt": rendered
                                            },
                                        }
                                    ]
                                },
                            }
                        ],
                    },
                    "config": {"metadata": {"open_evals_calibration_run": side}},
                    "metadata": {"promptfooVersion": "0.121.17"},
                    "runtimeOptions": {"cache": False},
                },
            }

        def project(value, check, *, name="cohort", slot=None):
            export, preview = value["export"], value["preview"]
            plan = {
                "schema": PROMPTFOO_IMPORT_SCHEMA,
                "source_sha256": digest(export),
                "prompt_id": "echo-prompt",
                "provider_id": "echo",
                "dataset": name,
                "dataset_kind": "calibration",
                "eval_set": "paired",
                "threshold": 80,
                "evaluators": [
                    {"name": evaluator, "metric_id": "llm_rubric", "threshold": 80}
                ],
                "rows": [{"row_id": "r1", "evaluators": [evaluator]}],
            }
            return project_promptfoo_calibration(
                {
                    "id": slot or preview["id"],
                    "check": check,
                    "evaluator": evaluator,
                    "artifacts_sha256": preview["instrument"]["artifacts_sha256"],
                    "source": {
                        "export": export,
                        "expected_plan_fingerprint": digest(plan),
                        "report": import_promptfoo({"plan": plan, "export": export}),
                    },
                }
            )

        variants = {
            "baseline": arm("baseline", "original private rubric", 0.8),
            "candidate": arm("candidate", "candidate private rubric", 0.7),
        }
        for check, threshold in (("stability", 5), ("labels", 95)):
            with self.subTest(check=check):
                sealed = prepare_pair_protocol_from_previews(
                    {
                        "check": check,
                        "threshold": threshold,
                        "pairs": [
                            {
                                side: preview_promptfoo_calibration(value["preview"])
                                for side, value in variants.items()
                            }
                        ],
                    }
                )
                records = {
                    side: project(value, check) for side, value in variants.items()
                }
                collection = {
                    "protocol": sealed["protocol"],
                    "protocol_fingerprint": sealed["fingerprint"],
                    "pairs": [records],
                }
                result = execute_pair_protocol(collection)
                self.assertEqual(result["decision"], "fail")
                self.assertNotIn(b"private rubric", encode_artifact(result))
                self.assertNotIn(b"fixed output", encode_artifact(result))
                self.assertTrue(
                    verify_pair_record(
                        {"record": result, "fingerprint": result["fingerprint"]}
                    )["verified"]
                )

        candidate = variants["candidate"]
        with self.assertRaisesRegex(
            ArtifactError, "promptfoo_calibration_run_not_reserved"
        ):
            project(candidate, "labels", slot="baseline")
        tampered = deepcopy(candidate)
        row = tampered["export"]["results"]["results"][0]
        component = row["gradingResult"]["componentResults"][0]
        component["metadata"]["cachedResponse"] = True
        with self.assertRaisesRegex(
            ArtifactError, "promptfoo_calibration_judge_receipt_missing"
        ):
            project(tampered, "labels")
        component["metadata"] = {"renderedGradingPrompt": "changed prompt"}
        for value, name, error in (
            (tampered, "cohort", "paired_calibration_instrument_changed"),
            (candidate, "changed-cohort", "paired_calibration_evidence_changed"),
        ):
            changed = project(value, "labels", name=name)
            with self.assertRaisesRegex(ArtifactError, error):
                execute_pair_protocol(
                    {**collection, "pairs": [{**records, "candidate": changed}]}
                )
        row["response"]["output"] = "changed output"
        component["metadata"] = {"renderedGradingPrompt": "candidate private rubric"}
        replacement = project(tampered, "labels")
        with self.assertRaisesRegex(
            ArtifactError, "paired_calibration_evidence_changed"
        ):
            execute_pair_protocol(
                {**collection, "pairs": [{**records, "candidate": replacement}]}
            )

    def test_source_previews_seal_reserved_runs_without_measurements(self):
        initial = fixture("stability", 5, [((80, 80), (81, 81)), ((81, 81), (82, 82))])
        protocol = initial["protocol"]
        previews = {
            "check": protocol["check"],
            "threshold": protocol["threshold"],
            "pairs": [
                {
                    side: {
                        "id": run[side],
                        "dataset_sha256": protocol["dataset_sha256"],
                        "rows": dict(protocol["rows"]),
                        "instrument_sha256": protocol["instruments"][side],
                    }
                    for side in ("baseline", "candidate")
                }
                for run in protocol["runs"]
            ],
        }
        sealed = prepare_pair_protocol_from_previews(previews)
        self.assertEqual(sealed["fingerprint"], initial["protocol_fingerprint"])
        self.assertEqual(execute_pair_protocol(initial)["decision"], "pass")
        exact = prepare_pair_protocol_from_previews(
            {**previews, "protocol_schema": EXACT_PROTOCOL_SCHEMA}
        )
        self.assertEqual(
            exact["protocol"], {**sealed["protocol"], "schema": EXACT_PROTOCOL_SCHEMA}
        )
        self.assertNotEqual(sealed["fingerprint"], exact["fingerprint"])
        for invalid in (None, "unsupported"):
            with self.assertRaisesRegex(
                ArtifactError, "unsupported_paired_calibration_protocol"
            ):
                prepare_pair_protocol_from_previews(
                    {**previews, "protocol_schema": invalid}
                )
        altered = deepcopy(previews)
        altered["pairs"][0]["candidate"]["rows"]["r1"] = "0" * 64
        with self.assertRaisesRegex(ArtifactError, "preview_cohort_changed"):
            prepare_pair_protocol_from_previews(altered)
        altered = deepcopy(previews)
        altered["pairs"][1]["baseline"]["instrument_sha256"] = "0" * 64
        with self.assertRaisesRegex(ArtifactError, "preview_repetition_changed"):
            prepare_pair_protocol_from_previews(altered)
        altered = deepcopy(previews)
        altered["pairs"][0]["candidate"]["scores"] = {"r1": 85}
        with self.assertRaises(ArtifactError):
            prepare_pair_protocol_from_previews(altered)

    def test_native_matrices_seal_before_scoring_then_project_only_pinned_observations(
        self,
    ):
        for check, decision in [
            ("golden", "pass"),
            ("stability", "fail"),
            ("labels", "fail"),
        ]:
            with self.subTest(check=check):
                draft = matrix_fixture(check)
                with patch(
                    "open_evals_engine.artifacts.evaluate_core_metrics",
                    side_effect=AssertionError,
                ):
                    sealed = prepare_matrix_calibration(draft)
                artifact = execute_matrix_calibration(matrix_run_input(draft, sealed))
                self.assertEqual(artifact["decision"], decision)
                pair = artifact["input"]["pairs"][0]
                values = tuple(
                    pair[side]["rows"]["opaque-row"]["value"]
                    for side in ("baseline", "candidate")
                )
                self.assertEqual(
                    values, ("pass", "fail") if check == "labels" else (100, 0)
                )
                self.assertNotIn(b"unshared-data-fixture", encode_artifact(artifact))
                self.assertTrue(
                    verify_pair_record(
                        {"record": artifact, "fingerprint": artifact["fingerprint"]}
                    )["verified"]
                )

    def test_native_projection_rejects_changed_cohorts_and_substituted_artifacts(self):
        draft = matrix_fixture()
        sealed = prepare_matrix_calibration(draft)
        modified = deepcopy(draft)
        modified["pairs"][0]["baseline"]["rows"][0]["expected"] = 90
        with self.assertRaisesRegex(ArtifactError, "golden_view_invalid"):
            prepare_matrix_calibration(modified)
        modified = deepcopy(draft)
        modified["pairs"][0]["candidate"]["rows"][0]["output"] = 125
        with self.assertRaisesRegex(ArtifactError, "cohort_changed"):
            prepare_matrix_calibration(modified)
        modified = deepcopy(draft)
        modified["pairs"][0]["candidate"]["rows"][0]["expected"] = 80
        with self.assertRaisesRegex(ArtifactError, "protocol_changed"):
            execute_matrix_calibration(matrix_run_input(modified, sealed))
        modified = deepcopy(draft)
        modified["pairs"][0]["baseline"]["evaluators"][0]["applies_when"] = ["expected"]
        with self.assertRaisesRegex(ArtifactError, "evaluator_does_not_cover_cohort"):
            prepare_matrix_calibration(modified)
        collection = matrix_run_input(draft, sealed)
        collection["pairs"][0]["baseline"]["fingerprint"] = "0" * 64
        with self.assertRaisesRegex(ArtifactError, "source_pin_mismatch"):
            execute_matrix_calibration(collection)
        collection = matrix_run_input(draft, sealed)
        collection["pairs"][0]["baseline"]["record"]["results"][0]["value"] = 95
        with self.assertRaisesRegex(ArtifactError, "record_replay_mismatch"):
            execute_matrix_calibration(collection)

    def test_calibration_rejects_stopped_matrices_and_changed_batch_policy(self):
        draft = matrix_fixture("stability")
        candidate = draft["pairs"][0]["candidate"]
        candidate.update(
            schema="open-evals-engine-batched-plan-v1", stop_policy={"batch_size": 1}
        )
        sealed = prepare_matrix_calibration(draft)
        completed = execute_matrix_calibration(matrix_run_input(draft, sealed))
        self.assertTrue(completed["reports"])

        candidate["stop_policy"]["batch_size"] = 2
        with self.assertRaisesRegex(ArtifactError, "protocol_changed"):
            execute_matrix_calibration(matrix_run_input(draft, sealed))

        candidate["stop_policy"]["max_tokens"] = 0
        sealed = prepare_matrix_calibration(draft)
        with self.assertRaisesRegex(
            ArtifactError, "calibration_matrix_stopped_by_policy"
        ):
            execute_matrix_calibration(matrix_run_input(draft, sealed))

    def test_one_unstable_repetition_cannot_be_averaged_away(self):
        request = fixture("stability", 5, [((80, 80), (86, 74)), ((80, 80), (95, 95))])
        artifact = execute_pair_protocol(request)
        first, second = artifact["reports"]
        self.assertEqual(first["final_decision"], "pass")
        self.assertEqual(first["outlier_rows"], ["r1", "r2"])
        self.assertEqual(second["aggregate_variance_pct"], 18.75)
        self.assertEqual(artifact["decision"], "fail")
        pin = artifact["fingerprint"]
        self.assertEqual(
            verify_pair_record({"record": artifact, "fingerprint": pin}),
            {"verified": True, "fingerprint": pin, "decision": "fail"},
        )
        artifact["reports"][0]["baseline_mean"] = 0
        with self.assertRaisesRegex(ArtifactError, "replay_mismatch"):
            verify_pair_record({"record": artifact, "fingerprint": pin})
        with self.assertRaisesRegex(ArtifactError, "pin_mismatch"):
            verify_pair_record({"record": artifact, "fingerprint": "0" * 64})

    def test_golden_and_label_checks_retain_their_own_decision_semantics(self):
        for outputs, decision in [
            (((70, 80), (90, 78)), "fail"),
            (((90, 88), (70, 60)), "pass"),
            (((70, 80), (70, 80)), "inconclusive"),
        ]:
            with self.subTest(outputs=outputs):
                result = execute_pair_protocol(fixture("golden", 0, [outputs]))
                self.assertEqual(result["decision"], decision)
        result = execute_pair_protocol(
            fixture("labels", 95, [(("pass", "fail"), ("pass", "pass"))])
        )
        self.assertEqual(result["decision"], "fail")
        self.assertEqual(result["reports"][0]["agreement_pct"], 50)
        self.assertEqual(result["reports"][0]["disagreement_rows"], ["r2"])

    def test_exact_threshold_protocol_blocks_rounding_false_passes_and_replays_legacy(
        self,
    ):
        cases = (
            ("stability", 0, ((50, 50), (50, 50.0001)), None, "aggregate_variance_pct"),
            (
                "labels",
                66.667,
                (("pass", "pass", "pass"), ("pass", "pass", "fail")),
                {"r1": "1" * 64, "r2": "2" * 64, "r3": "3" * 64},
                "agreement_pct",
            ),
        )
        for check, threshold, values, rows, measure in cases:
            with self.subTest(check=check):
                legacy = execute_pair_protocol(
                    fixture(check, threshold, [values], rows=rows)
                )
                exact = execute_pair_protocol(
                    fixture(
                        check,
                        threshold,
                        [values],
                        schema=EXACT_PROTOCOL_SCHEMA,
                        rows=rows,
                    )
                )
                self.assertEqual(legacy["reports"][0][measure], threshold)
                self.assertNotEqual(exact["reports"][0][measure], threshold)
                self.assertEqual(legacy["decision"], "pass")
                self.assertEqual(exact["decision"], "fail")
                for record in (legacy, exact):
                    verified = verify_pair_record(
                        {"record": record, "fingerprint": record["fingerprint"]}
                    )
                    self.assertEqual(verified["decision"], record["decision"])

    def test_exact_stability_handles_decimal_equality_and_unrepresentable_variance(
        self,
    ):
        equal = fixture(
            "stability", 10, [((1.2, 1.2), (1.32, 1.32))], schema=EXACT_PROTOCOL_SCHEMA
        )
        result = execute_pair_protocol(equal)
        self.assertEqual(result["decision"], "pass")
        self.assertEqual(result["reports"][0]["aggregate_variance_pct"], 10.0)
        extreme = fixture(
            "stability",
            100,
            [((5e-324, 5e-324), (100, 100))],
            schema=EXACT_PROTOCOL_SCHEMA,
        )
        result = execute_pair_protocol(extreme)
        self.assertEqual(result["decision"], "fail")
        self.assertIsNone(result["reports"][0]["aggregate_variance_pct"])

    def test_plan_binds_every_run_slot_instrument_and_evidence_row(self):
        request = fixture("stability", 5, [((80, 80), (81, 81)), ((80, 80), (81, 81))])
        for location, field, change, error in [
            ("protocol", "threshold", 100, "protocol_changed"),
            ("baseline", "instrument_sha256", "b" * 64, "instrument_changed"),
            ("baseline", "id", "substituted-passing-run", "run_not_reserved"),
            (
                "candidate",
                "source_sha256",
                request["pairs"][0]["baseline"]["source_sha256"],
                "reused",
            ),
            (
                "candidate",
                "rows",
                {"r1": {"evidence_sha256": "1" * 64, "value": 81}},
                "fields",
            ),
            ("r1", "evidence_sha256", "2" * 64, "evidence_changed"),
            ("r1", "value", True, "invalid_paired_calibration_score"),
        ]:
            with self.subTest(field=field):
                changed = deepcopy(request)
                pair = changed["pairs"][0]
                targets = {
                    "protocol": changed["protocol"],
                    **pair,
                    **pair["candidate"]["rows"],
                }
                targets[location][field] = change
                with self.assertRaisesRegex(ArtifactError, error):
                    execute_pair_protocol(changed)
        request["pairs"].reverse()
        with self.assertRaisesRegex(ArtifactError, "run_not_reserved"):
            execute_pair_protocol(request)

    def test_cli_and_loopback_api_return_identical_sealed_bytes(self):
        run = fixture("golden", 0, [((90, 80), (95, 75))])
        env = {**os.environ, "PYTHONPATH": ENGINE_IMPORT_PATH}
        with patch.dict(os.environ, {"PYTHONPATH": ENGINE_IMPORT_PATH}):
            server = make_server(
                "127.0.0.1", 0, create_app(TOKEN), handler_class=QuietHandler
            )
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(thread.join)
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        http = HTTPConnection("127.0.0.1", server.server_port, timeout=5)
        self.addCleanup(http.close)
        verified_record = execute_pair_protocol(run)
        verification = {
            "record": verified_record,
            "fingerprint": verified_record["fingerprint"],
        }
        exact_run = fixture(
            "stability", 0, [((50, 50), (50, 50.0001))], schema=EXACT_PROTOCOL_SCHEMA
        )
        exact_record = execute_pair_protocol(exact_run)
        exact_verification = {
            "record": exact_record,
            "fingerprint": exact_record["fingerprint"],
        }
        suite = prepare_pair_suite(
            {
                "schema": SUITE_PLAN_SCHEMA,
                "target": "example",
                "protocols": {"golden": run["protocol_fingerprint"]},
            }
        )
        suite_check = {
            "plan": suite["plan"],
            "plan_fingerprint": suite["fingerprint"],
            "results": {"golden": verification},
        }
        native = matrix_fixture("labels")
        native_run = matrix_run_input(native, prepare_matrix_calibration(native))
        protocol = native_run["protocol"]
        preview = {
            "check": "labels",
            "threshold": protocol["threshold"],
            "pairs": [
                {
                    side: {
                        "id": protocol["runs"][0][side],
                        "dataset_sha256": protocol["dataset_sha256"],
                        "rows": protocol["rows"],
                        "instrument_sha256": protocol["instruments"][side],
                    }
                    for side in ("baseline", "candidate")
                }
            ],
        }
        for route, command, body, code in [
            ("pairs/plan", "calibration-pair-plan", run["protocol"], 0),
            ("pairs/run", "calibration-pair-run", run, 3),
            ("pairs/verify", "calibration-pair-verify", verification, 0),
            ("pairs/plan", "calibration-pair-plan", exact_run["protocol"], 0),
            ("pairs/run", "calibration-pair-run", exact_run, 3),
            ("pairs/verify", "calibration-pair-verify", exact_verification, 0),
            ("suites/plan", "calibration-suite-plan", suite["plan"], 0),
            ("suites/check", "calibration-suite-check", suite_check, 3),
            ("sources/plan", "calibration-source-plan", preview, 0),
            (
                "sources/plan",
                "calibration-source-plan",
                {**preview, "protocol_schema": EXACT_PROTOCOL_SCHEMA},
                0,
            ),
            (
                "sources/render-preview",
                "calibration-render-preview",
                render_fixture(),
                0,
            ),
            (
                "receipts/prepare",
                "calibration-receipts-prepare",
                receipt_archive(exact_run),
                0,
            ),
            ("matrix/plan", "calibration-matrix-plan", native, 0),
            ("matrix/run", "calibration-matrix-run", native_run, 3),
        ]:
            with self.subTest(route=route):
                payload = encode_artifact(body)
                cli = subprocess.run(
                    [
                        sys.executable,
                        "-B",
                        "-P",
                        "-m",
                        "open_evals_engine",
                        command,
                        "-",
                    ],
                    input=payload,
                    capture_output=True,
                    env=env,
                    check=False,
                    timeout=5,
                )
                self.assertEqual(cli.returncode, code, cli.stderr)
                http.request(
                    "POST",
                    f"/v1/calibration/{route}",
                    payload,
                    {
                        "Content-Type": "application/json",
                        "Authorization": f"Bearer {TOKEN}",
                    },
                )
                response = http.getresponse()
                self.assertEqual(response.status, 200)
                response_body = response.read()
                self.assertEqual(response_body, cli.stdout)
                if route in ("pairs/verify", "suites/check"):
                    self.assertEqual(json.loads(response_body)["decision"], "fail")

    def test_suite_requires_every_pinned_protocol_and_replays_each_result(self):
        stability = fixture("stability", 5, [((80, 90), (80, 91))])
        golden = fixture("golden", 0, [((70, 75), (60, 65))])
        inputs = {"consistency": stability, "golden": golden}
        suite = prepare_pair_suite(
            {
                "schema": SUITE_PLAN_SCHEMA,
                "target": "quality",
                "protocols": {
                    name: run["protocol_fingerprint"] for name, run in inputs.items()
                },
            }
        )
        results = {}
        for name, run in inputs.items():
            record = execute_pair_protocol(run)
            results[name] = {"record": record, "fingerprint": record["fingerprint"]}
        request = {
            "plan": suite["plan"],
            "plan_fingerprint": suite["fingerprint"],
            "results": results,
        }
        report = check_pair_suite(request)
        self.assertEqual(report["decision"], "pass")
        self.assertEqual(report["missing"], [])
        self.assertEqual(report, check_pair_suite(deepcopy(request)))
        empty = check_pair_suite({**request, "results": {}})
        self.assertEqual(empty["decision"], "inconclusive")
        self.assertEqual(empty["missing"], ["consistency", "golden"])

        failed = deepcopy(stability)
        failed["pairs"][0]["candidate"]["rows"]["r1"]["value"] = 10
        record = execute_pair_protocol(failed)
        failed_check = check_pair_suite(
            {
                **request,
                "results": {
                    "consistency": {
                        "record": record,
                        "fingerprint": record["fingerprint"],
                    }
                },
            }
        )
        self.assertEqual(failed_check["decision"], "fail")
        self.assertEqual(failed_check["missing"], ["golden"])

        duplicate = {**suite["plan"], "protocols": {"a": "a" * 64, "b": "a" * 64}}
        with self.assertRaisesRegex(
            ArtifactError, "duplicate_paired_calibration_suite_protocol"
        ):
            prepare_pair_suite(duplicate)
        with self.assertRaisesRegex(ArtifactError, "suite_plan_changed"):
            check_pair_suite({**request, "plan_fingerprint": "0" * 64})
        with self.assertRaisesRegex(
            ArtifactError, "unexpected_paired_calibration_suite_result"
        ):
            check_pair_suite({**request, "results": {"extra": results["golden"]}})
        with self.assertRaisesRegex(ArtifactError, "suite_protocol_mismatch"):
            check_pair_suite({**request, "results": {"consistency": results["golden"]}})
        altered = deepcopy(request)
        altered["results"]["consistency"]["record"]["decision"] = "fail"
        with self.assertRaisesRegex(ArtifactError, "replay_mismatch"):
            check_pair_suite(altered)
