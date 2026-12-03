import json
import unittest
from pathlib import Path

from open_evals_engine.artifacts import ArtifactError, execute_plan
from open_evals_engine.change_impact import REQUEST_SCHEMA, project_change_impact
from open_evals_engine.comparison.inspect_release import (
    KIND,
    check_inspect_ai_release,
    prepare_inspect_ai_release,
)
from open_evals_engine.comparison.release import (
    SOURCE_PLAN_SCHEMA,
    compare_release_sources,
)
from open_evals_engine.comparison.release_evidence import (
    MIXED_REQUEST_SCHEMA,
    check_release_evidence,
    prepare_release_evidence,
)
from open_evals_engine.inspect_ai_archive import (
    PLAN_SCHEMA,
    compare_inspect_ai,
    pin_inspect_ai_log,
)
from test_release_sources import calibrated_request, replace_pair_source

INSPECT_LOG = (
    Path(__file__).resolve().parents[3]
    / "docs/results/2026/11-28/inspect-ai-parity/literal-inspect.json"
)


def fixture(*, calibrate_comparison):
    log = json.loads(INSPECT_LOG.read_bytes())
    plan = {
        "schema": "open-evals-engine-plan-v1",
        "dataset": "fixed-responses",
        "dataset_kind": "golden",
        "eval_set": "confirmations",
        "threshold": 50,
        "evaluators": [{"name": "text", "metric_id": "text_equals", "threshold": 50}],
        "rows": [
            {
                "row_id": row["id"],
                "input": row["input"],
                "expected": row["target"],
                "output": row["output"]["completion"],
            }
            for row in log["samples"]
        ],
    }
    candidate = execute_plan(plan)
    baseline = execute_plan(
        {**plan, "rows": [{**row, "output": row["expected"]} for row in plan["rows"]]}
    )
    parity_plan = {
        "schema": PLAN_SCHEMA,
        "inspect_log_fingerprint": pin_inspect_ai_log(log)["log_fingerprint"],
        "native_run_fingerprint": candidate["fingerprint"],
        "scorers": {"text": {"name": "literal", "encoding": "binary"}},
    }
    parity = compare_inspect_ai(
        {"plan": parity_plan, "inspect_log": log, "native_run": candidate}
    )
    release = calibrated_request()
    calibration = release["sources"].pop("calibration")
    release["sources"].update(baseline=baseline, candidate=candidate)
    for arm, record in release["sources"].items():
        release["plan"][arm]["result_fingerprint"] = record["fingerprint"]
    if calibrate_comparison:
        release["sources"]["calibration"] = calibration
    else:
        release["plan"].pop("calibration_plan_fingerprint")
        release["plan"]["schema"] = SOURCE_PLAN_SCHEMA
    approval = prepare_inspect_ai_release(
        {"comparison_plan": release["plan"], "parity_plan": parity_plan}
    )
    request = {
        "plan": approval["plan"],
        "expected_plan_fingerprint": approval["plan_fingerprint"],
        "comparison": {
            "record": compare_release_sources(release),
            "sources": release["sources"],
        },
        "parity": {
            "record": parity,
            "inspect_log": log,
            "expected_record_fingerprint": parity["fingerprint"],
        },
    }
    return release, request, calibration, parity_plan["inspect_log_fingerprint"]


class InspectReleaseCalibrationTests(unittest.TestCase):
    def test_rejects_inspect_archive_as_embedded_calibration_source(self):
        release, request, calibration, log_fingerprint = fixture(
            calibrate_comparison=True
        )
        self.assertEqual(check_inspect_ai_release(request)["decision"], "pass")
        release["sources"]["calibration"] = replace_pair_source(
            calibration, log_fingerprint
        )
        native = compare_release_sources(release)
        self.assertEqual(native["decision"], "pass")
        request["comparison"]["record"] = native
        with self.assertRaisesRegex(
            ArtifactError, "calibration_release_cohort_overlap"
        ):
            check_inspect_ai_release(request)

    def test_rejects_inspect_archive_as_separately_routed_calibration_source(self):
        _, request, calibration, log_fingerprint = fixture(calibrate_comparison=False)
        record = check_inspect_ai_release(request)
        target = request["plan"]["target"]
        behavior = {"paths": ["agent.py"], "prefixes": []}
        instrument = {"paths": ["judge.md"], "prefixes": []}
        change = project_change_impact(
            {
                "schema": REQUEST_SCHEMA,
                "changed_paths": ["agent.py", "judge.md"],
                "policy": {
                    "behavior": behavior,
                    "instrument": instrument,
                    "static": {"paths": [], "prefixes": []},
                    "model_routes": [{"match": behavior, "targets": [target]}],
                    "calibration_routes": [{"match": instrument, "targets": [target]}],
                },
            }
        )
        impact = {
            "record": change,
            "expected_request_fingerprint": change["request_fingerprint"],
        }
        plan = prepare_release_evidence(
            {
                "schema": MIXED_REQUEST_SCHEMA,
                "impact": impact,
                "comparison_plans": {
                    target: {
                        "kind": KIND,
                        "plan_fingerprint": request["expected_plan_fingerprint"],
                    }
                },
                "calibration_plans": {target: calibration["plan_fingerprint"]},
            }
        )
        request.pop("plan")
        evidence = {
            **plan,
            "impact": impact,
            "comparisons": {
                target: {
                    **request,
                    "record": record,
                    "expected_record_fingerprint": record["fingerprint"],
                }
            },
            "calibrations": {target: calibration},
        }
        self.assertEqual(check_release_evidence(evidence)["decision"], "pass")
        evidence["calibrations"][target] = replace_pair_source(
            calibration, log_fingerprint
        )
        with self.assertRaisesRegex(
            ArtifactError, "calibration_release_cohort_overlap"
        ):
            check_release_evidence(evidence)
