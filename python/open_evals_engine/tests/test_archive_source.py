"""Exercise the boundary between a frozen archive and paired receipts."""

from copy import deepcopy
from dataclasses import replace
from hashlib import sha256
from unittest import TestCase
from unittest.mock import Mock
from uuid import UUID

from open_evals_engine.artifacts import ArtifactError, _fingerprint, encode_artifact
from open_evals_engine.calibration.archive_repeatability import (
    bind_archived_repeatability,
    collect_archived_repeatability,
    prepare_archived_repeatability,
)
from open_evals_engine.calibration.archive_source import (
    CalibrationArchiveIdentity,
    bind_heldout_calibration_archive,
    bind_paired_calibration_archives,
    collect_scored_reference_archive,
    project_calibration_archive,
)
from open_evals_engine.calibration.judge_repeatability_projection import (
    replay_judge_repeatability,
)
from open_evals_engine.calibration.paired import (
    MIXED_SUITE_PLAN_SCHEMA,
    prepare_pair_suite,
)
from open_evals_engine.calibration.heldout import (
    REFERENCE_COHORT_PLAN_SCHEMA,
    SOURCE_PLAN_SCHEMA,
    fit_judge_threshold,
    prepare_reference_cohort,
    project_blind_review,
    qualify_judge_threshold,
)
from open_evals_engine.calibration.reference_archive import (
    ArchivedReference,
    archive_reference_source_sha256,
    project_reference_archive,
)


class CalibrationArchiveTests(TestCase):
    def setUp(self):
        self.identity = CalibrationArchiveIdentity(
            "run", "a" * 64, "calibration", "dataset", "b" * 64
        )
        assertion = {
            "name": "quality",
            "metric_id": "llm_rubric",
            "outcome": "passed",
            "passed": True,
            "score": 83,
            "reasoning": "private judge output",
            "judge_prompt": {
                "source": "registered-provider",
                "cached": False,
                "response_id": "response",
                "sha256": "c" * 64,
                "case": {"sha256": "d" * 64, "instrument_sha256": "e" * 64},
            },
        }
        self.archive = {
            "schema": "evaluation_run_result",
            "schema_version": 1,
            "evaluation_run_id": "run",
            "plan_fingerprint": "a" * 64,
            "mode": "calibration",
            "dataset_version": {"id": "dataset", "checksum": "b" * 64},
            "batch_progress": {
                "stop_reason": None,
                "total_rows": 1,
                "observed_rows": 1,
            },
            "provider": {"status": "completed"},
            "status": "withheld",
            "executed_row_ids": ["private-row"],
            "unrun_row_ids": [],
            "rows": [
                {
                    "row_id": "private-row",
                    "output": "private answer",
                    "assertions": [assertion, {**assertion, "name": "other"}],
                }
            ],
        }

    def project(self, archive, *, include_score=False, aliases=None):
        return project_calibration_archive(
            archive,
            identity=self.identity,
            row_aliases={"private-row": "case-1"} if aliases is None else aliases,
            evaluator="quality",
            receipt_source="registered-provider",
            include_score=include_score,
        )

    def test_preserves_only_selected_receipt_fields_and_can_omit_the_score(self):
        result = self.project(self.archive)
        self.assertEqual(
            result,
            {
                "case-1": {
                    "passed": True,
                    "score": None,
                    "cached": False,
                    "response_id": "response",
                    "rubric_sha256": "c" * 64,
                    "evidence_sha256": "d" * 64,
                    "instrument_sha256": "e" * 64,
                }
            },
        )
        self.assertEqual(
            self.project(self.archive, include_score=True)["case-1"]["score"], 83
        )

    def test_rejects_partial_runs_wrong_identity_and_invalid_aliases(self):
        for edits, message in (
            ({"plan_fingerprint": "0" * 64}, "frozen provided-output"),
            (
                {"dataset_version": {"id": "other", "checksum": "b" * 64}},
                "every reserved row",
            ),
            ({"rows": []}, "every reserved row"),
            ({"batch_progress": {"stop_reason": "cancelled"}}, "every reserved row"),
            ({"executed_row_ids": ["another-row"]}, "every reserved row"),
        ):
            with self.subTest(edits=edits):
                with self.assertRaisesRegex(ArtifactError, message):
                    self.project({**self.archive, **edits})
        with self.assertRaisesRegex(ArtifactError, "exact reserved rows"):
            self.project(self.archive, aliases={"private-row": "private-row"})

    def test_requires_a_single_completed_local_judgment(self):
        changed = deepcopy(self.archive)
        assertions = changed["rows"][0]["assertions"]
        assertions[1]["name"] = "quality"
        with self.assertRaisesRegex(ArtifactError, "exactly one selected"):
            self.project(changed)
        assertions.pop()
        assertions[0]["judge_prompt"]["source"] = "untrusted-provider"
        with self.assertRaisesRegex(ArtifactError, "completed local"):
            self.project(changed)

    def repeatability_inputs(self):
        previews, runs, archives = [], {}, {}
        for index in range(10):
            slot, run_id = f"reserved-{index + 1}", str(UUID(int=index + 1))
            previews.append(
                {
                    "id": slot,
                    "dataset_sha256": self.identity.dataset_sha256,
                    "instrument_sha256": "e" * 64,
                    "rows": {"f" * 64: "d" * 64},
                }
            )
            runs[slot] = run_id
            archived = deepcopy(self.archive)
            archived["evaluation_run_id"] = run_id
            assertion = archived["rows"][0]["assertions"][0]
            assertion["judge_prompt"]["response_id"] = f"private-response-{index + 1}"
            assertion["score"] = 82 if index % 2 else 83
            archives[run_id] = (
                _fingerprint(archived),
                replace(self.identity, run_id=run_id, calibration_slot=slot),
                archived,
            )
        return (
            {
                "previews": previews,
                "score_threshold": 80,
                "maximum_score_stddev": 1,
                "maximum_decision_flip_pct": 0,
            },
            {"evaluator": "quality", "rows": {"private-row": "f" * 64}, "runs": runs},
            archives,
        )

    def test_repeatability_export_and_suite_binding_rebuilds_only_from_authorized_runs(
        self,
    ):
        draft, sources, archives = self.repeatability_inputs()
        sealed = prepare_archived_repeatability(draft)
        reader = {
            "load_archive": archives.__getitem__,
            "is_run_id": archives.__contains__,
            "receipt_source": "registered-provider",
        }
        projection = collect_archived_repeatability(
            sealed, sealed["fingerprint"], sources, **reader
        )
        request = {
            "projection": projection["projection"],
            "expected_projection_fingerprint": projection["fingerprint"],
        }
        replay = replay_judge_repeatability(request)
        self.assertEqual(replay["decision"], "pass")
        self.assertEqual(replay["rows"][0]["score_stddev"], 0.5)
        self.assertNotIn(b"private-", encode_artifact(request))
        self.assertNotIn(b"private judge output", encode_artifact(request))

        suite = prepare_pair_suite(
            {
                "schema": MIXED_SUITE_PLAN_SCHEMA,
                "target": "support",
                "checks": {
                    "repeatability": {
                        "kind": "judge-scores",
                        "plan_fingerprint": projection["fingerprint"],
                    }
                },
            }
        )
        submission = {**request, "record": replay, "fingerprint": replay["fingerprint"]}
        suite_request = {
            "plan": suite["plan"],
            "plan_fingerprint": suite["fingerprint"],
            "results": {"repeatability": submission},
        }
        reservation = {
            "sealed": sealed,
            "expected_plan_fingerprint": sealed["fingerprint"],
            "sources": sources,
        }
        raw = encode_artifact(reservation)
        self.assertEqual(
            bind_paired_calibration_archives(
                suite_request,
                {
                    "repeatability": {
                        "sources_json": raw.decode(),
                        "sources_fingerprint": sha256(raw).hexdigest(),
                    }
                },
                collect_archive=Mock(
                    side_effect=AssertionError("paired archive lookup")
                ),
                is_run_id=archives.__contains__,
                collect_repeatability=lambda item, source: bind_archived_repeatability(
                    item, source, **reader
                ),
            ),
            {"repeatability": {"f" * 64: "private-row"}},
        )
        changed = deepcopy(submission)
        changed["projection"]["trials"][0]["scores"]["f" * 64] = 100
        changed["expected_projection_fingerprint"] = _fingerprint(changed["projection"])
        with self.assertRaisesRegex(
            ArtifactError, "calibration_archive_input_mismatch"
        ):
            bind_archived_repeatability(changed, reservation, **reader)

    def test_native_repeatability_rejects_drift_reused_and_cached_receipts(self):
        draft, sources, archives = self.repeatability_inputs()
        sealed = prepare_archived_repeatability(draft)
        draft["previews"][-1]["instrument_sha256"] = "0" * 64
        with self.assertRaisesRegex(
            ArtifactError, "archived_judge_score_preview_changed"
        ):
            prepare_archived_repeatability(draft)
        first, second = list(archives)[:2]
        checksum, identity, result = archives[second]
        for reason in ("slot", "cache", "response", "verdict"):
            with self.subTest(reason=reason):
                current = deepcopy(result)
                run_identity = identity
                assertion = current["rows"][0]["assertions"][0]
                message = "archived_judge_score_measurement_mismatch"
                if reason == "slot":
                    run_identity = replace(identity, calibration_slot="wrong-slot")
                    message = "archived_judge_score_run_changed"
                elif reason == "cache":
                    assertion["judge_prompt"]["cached"] = True
                elif reason == "response":
                    pinned = archives[first][2]["rows"][0]["assertions"][0][
                        "judge_prompt"
                    ]
                    assertion["judge_prompt"]["response_id"] = pinned["response_id"]
                    message = "judge_score_calibration_response_reused"
                else:
                    assertion["score"] = 1
                archives[second] = (checksum, run_identity, current)
                with self.assertRaisesRegex(ArtifactError, message):
                    collect_archived_repeatability(
                        sealed,
                        sealed["fingerprint"],
                        sources,
                        load_archive=archives.__getitem__,
                        is_run_id=archives.__contains__,
                        receipt_source="registered-provider",
                    )


def scored_archive_fixture():
    instrument = {"provider": "fixture", "model": "rubric", "prompt_sha256": "a" * 64}
    secret = b"r" * 32
    sources = {"pseudonym_key_hex": secret.hex()}
    reviews, archives, cohorts = {}, {}, {}
    for index, split in enumerate(("fit", "holdout"), 1):
        run_id = str(UUID(int=index))
        checksum = sha256(split.encode()).hexdigest()
        local_review = f"private-review-{split}"
        aliases, manifest, human, scored = {}, [], {}, []
        for label, score in (("pass", 90), ("fail", 20)):
            alias = f"{split}-{label}"
            row_id = "private-row-" + alias
            aliases[alias] = row_id
            evidence = {
                "input": None,
                "output": alias + " answer",
                "rubric": "Check it",
            }
            pin = project_blind_review({"id": alias, "evidence": evidence})[
                "evidence_sha256"
            ]
            source = archive_reference_source_sha256(checksum, row_id)
            manifest.append(
                {
                    "id": alias,
                    "group": split,
                    "source_sha256": source,
                    "evidence_sha256": pin,
                }
            )
            votes = [
                {
                    "id": f"{alias}-vote-{j}",
                    "reviewer": f"member-{j}",
                    "role": "primary",
                    "label": label,
                    "score": score / 100,
                    "critical_failure": False,
                }
                for j in (1, 2)
            ]
            human[alias] = ArchivedReference(
                source,
                evidence,
                votes,
                {
                    "source_judgment_ids": [vote["id"] for vote in votes],
                    "outcome_key": label,
                    "normalized_score": score / 100,
                    "agreement_score": 1,
                },
            )
            scored.append(
                {
                    "row_id": row_id,
                    "assertions": [
                        {
                            "name": "quality",
                            "metric_id": "llm_rubric",
                            "score": score,
                            "outcome": "passed" if label == "pass" else "failed_task",
                            "passed": label == "pass",
                            "judge_prompt": {
                                "source": "test-receipt",
                                "cached": False,
                                "response_id": alias,
                                "sha256": "e" * 64,
                                "case": {
                                    "sha256": pin,
                                    "instrument_sha256": instrument["prompt_sha256"],
                                },
                                "reference": {
                                    "evidence_sha256": pin,
                                    "provider": "fixture",
                                    "model": "rubric",
                                },
                            },
                        }
                    ],
                }
            )
        sources[split] = {
            "review_id": local_review,
            "judged_execution_id": run_id,
            "evaluator": "quality",
            "rows": aliases,
        }
        cohorts[split] = prepare_reference_cohort(
            {
                "schema": REFERENCE_COHORT_PLAN_SCHEMA,
                "cohort_id": f"release-{split}",
                "agreement_tolerance": 0.1,
                "rows": manifest,
            }
        )
        reviews[local_review] = (aliases, human)
        identity = CalibrationArchiveIdentity(
            run_id, "b" * 64, "calibration", "dataset", "c" * 64
        )
        archives[run_id] = (
            checksum,
            identity,
            {
                "schema": "evaluation_run_result",
                "schema_version": 1,
                "evaluation_run_id": run_id,
                "plan_fingerprint": identity.plan_fingerprint,
                "mode": identity.mode,
                "status": "withheld",
                "provider": {"status": "completed"},
                "dataset_version": {
                    "id": identity.dataset_id,
                    "checksum": identity.dataset_sha256,
                },
                "batch_progress": {
                    "total_rows": 2,
                    "observed_rows": 2,
                    "stop_reason": None,
                },
                "executed_row_ids": list(aliases.values()),
                "unrun_row_ids": [],
                "rows": scored,
            },
        )
    return sources, reviews, archives, cohorts, instrument


class HeldoutArchiveBindingTests(TestCase):
    def setUp(self):
        self.sources, self.reviews, self.archives, cohorts, instrument = (
            scored_archive_fixture()
        )
        self.reference_reader = Mock(side_effect=self.read_reference)
        self.archive_reader = Mock(side_effect=self.archives.__getitem__)
        projected = {
            split: self.collect(
                sealed, sealed["plan_fingerprint"], self.sources[split], b"r" * 32
            )
            for split, sealed in cohorts.items()
        }
        fit = fit_judge_threshold(
            {
                "schema": SOURCE_PLAN_SCHEMA,
                "instrument": instrument,
                "policy": {
                    "minimum_labels_per_class": 1,
                    "agreement_tolerance": 0.1,
                    "thresholds": [0.5],
                    "minimum_class_coverage": 1,
                    "minimum_reference_coverage": 1,
                    "maximum_false_positive_rate": 0,
                    "maximum_false_negative_rate": 0,
                },
                "calibration_rows": projected["fit"]["rows"],
                "holdout_manifest": cohorts["holdout"]["plan"]["rows"],
            }
        )
        self.record = qualify_judge_threshold(
            {
                "fit": fit,
                "fit_fingerprint": fit["fingerprint"],
                "holdout_rows": projected["holdout"]["rows"],
            }
        )
        self.reference_reader.reset_mock()
        self.archive_reader.reset_mock()

    def read_reference(self, sealed, pin, source, key):
        aliases, rows = self.reviews[source["review_id"]]
        self.assertEqual(source["rows"], aliases)
        self.assertEqual(pin, sealed["plan_fingerprint"])
        return project_reference_archive(**sealed, rows=rows, pseudonym_key=key)

    def collect(self, sealed, pin, source, key):
        return collect_scored_reference_archive(
            sealed,
            pin,
            source,
            key,
            load_reference=self.reference_reader,
            load_archive=self.archive_reader,
            is_run_id=self.archives.__contains__,
            receipt_source="test-receipt",
        )

    def test_rebuilds_both_splits_through_the_authorized_readers(self):
        self.assertEqual(self.record["decision"], "pass")
        bound = bind_heldout_calibration_archive(
            self.record, self.sources, load_scored_reference=self.collect
        )
        self.assertEqual(
            bound, self.sources["fit"]["rows"] | self.sources["holdout"]["rows"]
        )
        self.assertEqual(self.reference_reader.call_count, 2)
        self.assertEqual(
            [call.args[0] for call in self.archive_reader.call_args_list],
            [
                self.sources[split]["judged_execution_id"]
                for split in ("fit", "holdout")
            ],
        )

    def test_rejects_invalid_envelopes_and_reads_no_protected_archive(self):
        other = {**self.record, "decision": "fail"}
        for record, sources in (
            (other, self.sources),
            (self.record, {**self.sources, "pseudonym_key_hex": "bad"}),
            (
                self.record,
                {
                    **self.sources,
                    "fit": {**self.sources["fit"], "judged_execution_id": "bad"},
                },
            ),
        ):
            with self.assertRaises(ValueError):
                bind_heldout_calibration_archive(
                    record, sources, load_scored_reference=self.collect
                )
        self.reference_reader.assert_not_called()
        self.archive_reader.assert_not_called()

    def test_rejects_wrong_judge_archive_and_changed_private_votes(self):
        original = self.sources["fit"]["judged_execution_id"]
        lookup = self.sources["holdout"]["judged_execution_id"]
        self.archive_reader.side_effect = lambda run_id: self.archives[
            lookup if run_id == original else run_id
        ]
        with self.assertRaisesRegex(ArtifactError, "judge_execution_mismatch"):
            bind_heldout_calibration_archive(
                self.record, self.sources, load_scored_reference=self.collect
            )
        self.archive_reader.side_effect = self.archives.__getitem__
        alias = "holdout-pass"
        _, review = self.reviews[self.sources["holdout"]["review_id"]]
        review[alias].judgments[0]["reviewer"] = "other-member"
        with self.assertRaisesRegex(ValueError, "archive_input_mismatch"):
            bind_heldout_calibration_archive(
                self.record, self.sources, load_scored_reference=self.collect
            )

    def test_requires_the_retained_human_cohort_before_reading_the_judge_archive(self):
        _, _, _, cohorts, _ = scored_archive_fixture()
        sealed = cohorts["fit"]
        source = self.sources["fit"]
        with self.assertRaisesRegex(ArtifactError, "reference_cohort_plan_pin"):
            self.collect(sealed, "0" * 64, source, b"r" * 32)
        self.reference_reader.assert_not_called()
        other = prepare_reference_cohort({**sealed["plan"], "cohort_id": "other"})
        self.reference_reader.side_effect = lambda *_: self.read_reference(
            other,
            other["plan_fingerprint"],
            {"review_id": source["review_id"], "rows": source["rows"]},
            b"r" * 32,
        )
        with self.assertRaisesRegex(ArtifactError, "reference_cohort_plan_pin"):
            self.collect(sealed, sealed["plan_fingerprint"], source, b"r" * 32)
        self.archive_reader.assert_not_called()
