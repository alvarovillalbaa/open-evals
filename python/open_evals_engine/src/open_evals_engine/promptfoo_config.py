"""Render a Promptfoo eval configuration and fingerprint its grading contract."""

from __future__ import annotations

import hashlib
import json
from collections.abc import Callable
from dataclasses import asdict
from typing import Any

from .contracts import EvalCase, EvalSetContract, MetricSpec
from .datasets import build_promptfoo_tests
from .evaluators import UnsupportedMetricError, resolve_metric
from .evidence import JudgeViewPolicy, resolve_judge_view
from .judge_capture import compile_judge_capture
from .matrix import metrics_for_case, partition_evaluators
from .promptfoo_capabilities import require_promptfoo_supports
from .provider_profiles import ProviderProfile, ResolvedEvalProvider

PRE_MATERIALIZED_TARGET_KINDS = frozenset({"provided_output", "historical_output"})


def _threshold_0_to_1(value: float | int | None) -> float:
    if value is None:
        return 0.8
    number = float(value)
    if number > 1:
        return max(0.0, min(1.0, number / 100.0))
    return max(0.0, min(1.0, number))


def _stringify_messages(messages: list[dict[str, str]]) -> str:
    parts = []
    for message in messages:
        role = str(message.get("role") or "message").upper()
        parts.append(f"{role}:\n{message.get('content') or ''}")
    return "\n\n".join(parts)


class PromptfooConfigBuilder:
    """Build a Promptfoo configuration from an eval contract and rows.

    The host resolves provider profiles and rubric assets. A host permitting
    Python assertions must supply an isolation check that raises unless the
    assertion will run within its policy.
    """

    def __init__(
        self,
        *,
        resolve_provider: Callable[
            [str | None, str], ResolvedEvalProvider[ProviderProfile]
        ],
        compile_rubric: Callable[
            [EvalSetContract, MetricSpec, JudgeViewPolicy, dict[str, str]],
            list[dict[str, str]],
        ],
        promptfoo_version: Callable[[], str],
        require_python_isolation: Callable[[MetricSpec], None] | None = None,
        scoped_judge_transport: str | None = None,
        target_label_prefix: str = "",
    ) -> None:
        self._resolve_provider = resolve_provider
        self._compile_rubric = compile_rubric
        self._promptfoo_version = promptfoo_version
        self._require_python_isolation = require_python_isolation
        self._scoped_judge_transport = scoped_judge_transport
        self._target_label_prefix = target_label_prefix

    def build_config(
        self,
        *,
        eval_set: EvalSetContract,
        pairs: list[EvalCase],
        slug: str,
        mode: str,
        target_kind: str,
        external_url: str | None,
        run_id: str,
        metadata: dict[str, Any],
    ) -> dict[str, Any]:
        """Render applicable assertions, target metadata, and the grading hash."""
        tests = build_promptfoo_tests(pairs)
        if target_kind in PRE_MATERIALIZED_TARGET_KINDS:
            # These kinds grade an output the row already carries; a blank one
            # would only fail later, inside the Promptfoo subprocess.
            blank = [
                str(test["vars"].get("row_id"))
                for test in tests
                if test["vars"].get("output") in (None, "")
            ]
            if blank:
                raise ValueError(
                    f"target_kind={target_kind} requires a non-empty output; "
                    f"blank rows: {blank[:10]}"
                )
        for test in tests:
            test["assert"] = self._build_assertions(
                eval_set,
                evaluators=self._evaluators_for_test(eval_set, test),
            )
        target = self._resolve_provider(
            self._suite_profile(eval_set, "target"), "target"
        )
        target_spec = {
            **target.promptfoo_spec,
            "label": f"{self._target_label_prefix}{slug}:{target_kind}",
            "config": {
                **target.promptfoo_spec.get("config", {}),
                "target_slug": slug,
                "target_kind": target_kind,
                "external_url": external_url,
                "no_persistence": True,
            },
        }
        return {
            "description": f"{eval_set.name} ({slug}/{mode})",
            "prompts": ["{{ input }}"],
            "providers": [target_spec],
            "tests": tests,
            "metadata": {
                **metadata,
                "provider": "promptfoo",
                "promptfoo_run_id": run_id,
                "target_slug": slug,
                "target_type": eval_set.target_type,
                "archetype": eval_set.archetype,
                "eval_set_name": eval_set.name,
                "mode": mode,
                "target_kind": target_kind,
                "target_provider": target.attribution(),
                "contract_version": eval_set.metadata.get("contract_version"),
                "contract_fingerprint": self._contract_fingerprint(eval_set),
            },
        }

    def _evaluators_for_test(
        self,
        eval_set: EvalSetContract,
        test: dict[str, Any],
    ) -> tuple[MetricSpec, ...]:
        return metrics_for_case(eval_set.evaluators, test.get("vars") or {})

    def _build_assertions(
        self,
        eval_set: EvalSetContract,
        *,
        evaluators: tuple[MetricSpec, ...] | None = None,
    ) -> list[dict[str, Any]]:
        evaluators = eval_set.evaluators if evaluators is None else evaluators
        delegated, _core = partition_evaluators(evaluators)
        return [self._build_assertion(eval_set, evaluator) for evaluator in delegated]

    def _build_assertion(
        self,
        eval_set: EvalSetContract,
        evaluator: MetricSpec,
    ) -> dict[str, Any]:
        """Compile one metric into the assertion its registered identity names.

        Dispatch is keyed on the resolved ``implementation_id``, never on the
        metric's display name. A model-backed metric always carries the provider
        resolved for its role; nothing falls back to Promptfoo's defaults.
        """
        implementation = resolve_metric(evaluator.metric_id)
        builder = self._ASSERTION_BUILDERS.get(implementation.implementation_id)
        if builder is None:
            raise UnsupportedMetricError(
                f"Metric {implementation.metric_id!r} resolves to "
                f"{implementation.implementation_id!r}, which the Promptfoo "
                "adapter cannot emit. Core-executed metrics must be partitioned "
                "out with partition_evaluators() before assertions are built."
            )
        assertion_type = implementation.implementation_id.split(":", 1)[1]
        require_promptfoo_supports(assertion_type, self._promptfoo_version())
        assertion = builder(self, eval_set, evaluator)
        if implementation.provider_role is not None:
            provider = self._provider_for(
                eval_set, evaluator, role=implementation.provider_role
            )
            spec = provider.promptfoo_spec
            if (
                assertion_type == "llm-rubric"
                and provider.profile.transport == self._scoped_judge_transport
            ):
                capture = compile_judge_capture(
                    assertion,
                    resolve_judge_view(evaluator.metadata),
                    provider_fingerprint=provider.fingerprint,
                    promptfoo_version=self._promptfoo_version(),
                )
                if capture is not None:
                    spec = {
                        **spec,
                        "config": {**spec["config"], "judge_capture": capture},
                    }
            assertion["provider"] = spec
        return assertion

    def _provider_for(
        self,
        eval_set: EvalSetContract,
        evaluator: MetricSpec,
        *,
        role: str,
    ) -> ResolvedEvalProvider[ProviderProfile]:
        return self._resolve_provider(
            evaluator.provider_profile or self._suite_profile(eval_set, role), role
        )

    @staticmethod
    def _suite_profile(eval_set: EvalSetContract, role: str) -> str | None:
        providers = (eval_set.metadata or {}).get("providers") or {}
        value = providers.get(role) if isinstance(providers, dict) else None
        return str(value) if value else None

    def _build_assert_set_assertion(
        self,
        eval_set: EvalSetContract,
        evaluator: MetricSpec,
    ) -> dict[str, Any]:
        children = [
            self._build_assertion(eval_set, child) for child in evaluator.children
        ]
        if not children:
            raise UnsupportedMetricError(
                f"Composite metric {evaluator.name!r} declares no children; a "
                "composite with no children has no metric"
            )
        return {
            "type": "assert-set",
            "metric": evaluator.name,
            "threshold": _threshold_0_to_1(evaluator.primary_threshold.value),
            "weight": float(evaluator.primary_threshold.weight or 1.0),
            "assert": children,
        }

    def _build_similarity_assertion(
        self,
        eval_set: EvalSetContract,
        evaluator: MetricSpec,
    ) -> dict[str, Any]:
        del eval_set
        return {
            "type": "similar",
            "metric": evaluator.name,
            "value": "{{ expected }}",
            "threshold": _threshold_0_to_1(evaluator.primary_threshold.value),
            "weight": float(evaluator.primary_threshold.weight or 1.0),
        }

    def _build_python_assertion(
        self,
        eval_set: EvalSetContract,
        evaluator: MetricSpec,
    ) -> dict[str, Any]:
        del eval_set
        source = evaluator.params.get("source")
        if not source:
            raise UnsupportedMetricError(
                f"Python metric {evaluator.name!r} declares no 'source'; a "
                "default always-pass assertion would silently gate nothing"
            )
        if self._require_python_isolation is None:
            raise UnsupportedMetricError(
                f"Python metric {evaluator.name!r} requires host-approved isolation"
            )
        self._require_python_isolation(evaluator)
        return {
            "type": "python",
            "metric": evaluator.name,
            "value": source,
            "threshold": _threshold_0_to_1(evaluator.primary_threshold.value),
            "weight": float(evaluator.primary_threshold.weight or 1.0),
        }

    def _build_string_assertion(
        self,
        eval_set: EvalSetContract,
        evaluator: MetricSpec,
    ) -> dict[str, Any]:
        del eval_set
        implementation = resolve_metric(evaluator.metric_id)
        return {
            "type": implementation.implementation_id.split(":", 1)[1],
            "metric": evaluator.name,
            "value": evaluator.params.get("value", "{{ expected }}"),
            "weight": float(evaluator.primary_threshold.weight or 1.0),
        }

    def _build_llm_rubric_assertion(
        self,
        eval_set: EvalSetContract,
        evaluator: MetricSpec,
    ) -> dict[str, Any]:
        messages = self._compile_rubric(
            eval_set,
            evaluator,
            resolve_judge_view(evaluator.metadata),
            self._suite_blocks(eval_set),
        )
        return {
            "type": "llm-rubric",
            "metric": evaluator.name,
            "value": _stringify_messages(messages),
            "threshold": _threshold_0_to_1(evaluator.primary_threshold.value),
            "weight": float(evaluator.primary_threshold.weight or 1.0),
        }

    @staticmethod
    def _suite_blocks(eval_set: EvalSetContract) -> dict[str, str]:
        blocks = (eval_set.metadata or {}).get("blocks") or {}
        return (
            {str(k): str(v) for k, v in blocks.items()}
            if isinstance(blocks, dict)
            else {}
        )

    # Keyed on the registry's ``implementation_id``. A metric whose
    # implementation is absent here fails loudly in ``_build_assertion`` rather
    # than degrading to a different assertion type.
    _ASSERTION_BUILDERS = {
        "promptfoo:assert-set": _build_assert_set_assertion,
        "promptfoo:similar": _build_similarity_assertion,
        "promptfoo:python": _build_python_assertion,
        "promptfoo:equals": _build_string_assertion,
        "promptfoo:contains": _build_string_assertion,
        "promptfoo:icontains": _build_string_assertion,
        "promptfoo:regex": _build_string_assertion,
        "promptfoo:llm-rubric": _build_llm_rubric_assertion,
    }

    def _eval_id(self, eval_set: EvalSetContract) -> str:
        return (
            f"promptfoo:{eval_set.target_slug}:{self._contract_fingerprint(eval_set)}"
        )

    def _contract_fingerprint(self, eval_set: EvalSetContract) -> str:
        """Hash exactly what grades a row: compiled assertions (provider specs
        included) plus the specs of metrics computed in-process."""
        delegated, core = partition_evaluators(eval_set.evaluators)
        payload = json.dumps(
            {
                "assertions": [
                    self._build_assertion(eval_set, evaluator)
                    for evaluator in delegated
                ],
                "core": [asdict(evaluator) for evaluator in core],
            },
            sort_keys=True,
            ensure_ascii=False,
            default=str,
        )
        return hashlib.sha256(payload.encode("utf-8")).hexdigest()[:16]
