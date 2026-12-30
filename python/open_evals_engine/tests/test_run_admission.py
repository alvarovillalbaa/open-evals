import unittest

from open_evals_engine.contracts import EvalDatasetContract, EvalSetContract, MetricSpec
from open_evals_engine.pinned_run_inputs import resolve_pinned_run_contracts
from open_evals_engine.run_admission import (
    DatasetRevisionPin,
    ExecutionPinPolicy,
    RunAdmissionError,
    validate_run_admission,
)


class RunAdmissionTests(unittest.TestCase):
    def setUp(self):
        self.plan = {
            "target_slug": "review-target",
            "eval_set_name": "review-suite",
            "evaluator_names": ["result"],
            "execution": {
                "adapter": "recorded_output",
                "provider": "fixture-engine",
                "provider_version": 3,
            },
            "datasets": [
                {
                    "name": "examples",
                    "dataset_kind": "golden",
                    "fingerprint": "fixture-checksum",
                }
            ],
            "sampling": {"row_ids": ["case-2", "case-1"]},
            "fingerprint": "client-value",
        }

    def admit(self, dataset=None):
        return validate_run_admission(
            self.plan,
            lookup_eval_set={self.definition.target_slug: self.definition}.get,
            dataset=dataset
            or DatasetRevisionPin("examples", "golden", "fixture-checksum"),
            policy=ExecutionPinPolicy(
                provider_key="fixture-engine",
                provider_version=3,
                adapter_version=2,
                grader_version=5,
                calibration_version=7,
            ),
            execution_adapter_key="recorded_output",
            execution_adapter_version=2,
            grader_key=self.definition.name,
            grader_version=5,
        )

    @property
    def definition(self):
        return EvalSetContract(
            name="review-suite",
            target_slug="review-target",
            evaluators=(MetricSpec(name="result", metric_id="string_equals"),),
            datasets=(EvalDatasetContract(name="examples", dataset_kind="golden"),),
        )

    def test_uses_host_issued_pins_and_clears_only_the_returned_fingerprint(self):
        admitted = self.admit()
        self.assertEqual(admitted, {**self.plan, "fingerprint": ""})
        self.assertEqual(self.plan["fingerprint"], "client-value")

    def test_malformed_evaluator_names_are_rejected_with_a_validation_code(self):
        for invalid in (["result", {}], ["other", 2]):
            with self.subTest(invalid=invalid):
                self.plan["evaluator_names"] = invalid
                with self.assertRaises(RunAdmissionError) as failure:
                    self.admit()
                self.assertEqual(failure.exception.code, "evaluator_name")

    def test_matching_sealed_revision_must_belong_to_the_eval_set(self):
        self.plan["datasets"][0]["name"] = "other-examples"
        with self.assertRaises(RunAdmissionError) as failure:
            self.admit(
                DatasetRevisionPin("other-examples", "golden", "fixture-checksum")
            )
        self.assertEqual(failure.exception.code, "dataset_contract")
        self.assertEqual(
            str(failure.exception), "Pinned dataset is not in the eval-set contract"
        )

    def test_worker_can_resolve_a_production_snapshot_admitted_by_the_same_contract(
        self,
    ):
        self.plan["datasets"][0].update(
            name="window",
            dataset_kind="real_world_snapshot",
            source_kind="production_snapshot",
        )
        plan = self.admit(
            DatasetRevisionPin("window", "real_world_snapshot", "fixture-checksum")
        )
        _, resolved = resolve_pinned_run_contracts(
            self.definition,
            plan,
            load_dataset_identity=lambda: ("window", "real_world_snapshot"),
        )
        self.assertEqual(
            (resolved.name, resolved.source_kind), ("window", "production_snapshot")
        )
        self.assertEqual(resolved.evaluator_names, ("result",))
