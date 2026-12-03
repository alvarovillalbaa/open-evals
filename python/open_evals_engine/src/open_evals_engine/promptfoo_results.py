"""Normalize runtime Promptfoo results before reconciling a sealed manifest."""

from __future__ import annotations

import json
import re
from dataclasses import dataclass, field
from hashlib import sha256
from typing import Any

_SHA256 = re.compile(r"[a-f0-9]{64}")
_RESPONSE_ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.:/-]{0,191}")


def rubric_component_metadata(assertion: dict[str, Any]) -> dict[str, Any] | None:
    """Read metadata originating from the rubric component, outside model output."""
    properties = assertion.get("properties")
    component = properties.get("properties") if isinstance(properties, dict) else None
    return _rubric_metadata(component)


def _rubric_metadata(component: Any) -> dict[str, Any] | None:
    if not isinstance(component, dict):
        return None
    config, metadata = component.get("assertion"), component.get("metadata")
    if (
        not isinstance(config, dict)
        or config.get("type") != "llm-rubric"
        or not isinstance(metadata, dict)
        or metadata.get("graderError")
    ):
        return None
    return metadata


def _rendered_rubric_text(metadata: dict[str, Any] | None) -> str | None:
    if (
        metadata is None
        or metadata.get("renderedGradingPromptImages")
        or metadata.get("renderedGradingPromptAudio")
    ):
        return None
    rendered = metadata.get("renderedGradingPrompt")
    return rendered if isinstance(rendered, str) and rendered else None


def extract_judge_prompt_receipt(
    assertion: dict[str, Any],
    *,
    view_fingerprint: str,
    runtime: tuple[str, str] | None = None,
) -> dict[str, Any] | None:
    """Read a parsed assertion. A runtime tuple names an accepted transport and receipt source."""
    return _judge_prompt_receipt(
        rubric_component_metadata(assertion),
        view_fingerprint=view_fingerprint,
        runtime=runtime,
    )


def _judge_prompt_receipt(
    metadata: dict[str, Any] | None,
    *,
    view_fingerprint: str | None,
    runtime: tuple[str, str] | None,
) -> dict[str, Any] | None:
    if metadata is None:
        return None
    rendered = _rendered_rubric_text(metadata)
    try:
        rendered_sha256 = (
            sha256(rendered.encode("utf-8")).hexdigest() if rendered else None
        )
    except UnicodeEncodeError:
        return None
    runtime_digest = metadata.get("judge_prompt_sha256")
    cached = metadata.get("cachedResponse") is True
    if runtime_digest is None:
        if rendered_sha256 is None:
            return None
        return {
            "sha256": rendered_sha256,
            "source": "promptfoo-rendered-text-v1",
            "cached": cached,
        }
    if (
        runtime is None
        or metadata.get("provider_transport") != runtime[0]
        or metadata.get("provider_role") != "judge"
        or not isinstance(runtime_digest, str)
        or not _SHA256.fullmatch(runtime_digest)
        or (rendered_sha256 is not None and rendered_sha256 != runtime_digest)
    ):
        return None
    receipt: dict[str, Any] = {"sha256": runtime_digest, "source": runtime[1]}
    response_id = metadata.get("judge_response_id")
    if isinstance(response_id, str) and _RESPONSE_ID.fullmatch(response_id):
        receipt["response_id"] = response_id
    case = metadata.get("judge_case")
    if (
        not cached
        and view_fingerprint is not None
        and rendered_sha256 is not None
        and isinstance(case, dict)
        and case.get("view_fingerprint") == view_fingerprint
    ):
        pins = {key: case.get(key) for key in ("sha256", "instrument_sha256")}
        if all(
            isinstance(pin, str) and _SHA256.fullmatch(pin) for pin in pins.values()
        ):
            receipt["case"] = pins
            evidence = case.get("reference_evidence_sha256")
            provider, model = (
                metadata.get("effective_provider"),
                metadata.get("effective_model"),
            )
            if (
                "response_id" in receipt
                and isinstance(evidence, str)
                and _SHA256.fullmatch(evidence)
                and all(isinstance(value, str) and value for value in (provider, model))
                and metadata.get("fallback_used") is False
            ):
                receipt["reference"] = {
                    "evidence_sha256": evidence,
                    "provider": provider,
                    "model": model,
                }
    return {**receipt, "cached": cached}


@dataclass(frozen=True)
class PromptfooAssertionResult:
    """Parsed result for one Promptfoo assertion/component."""

    name: str | None
    score: float | None
    confidence: float | None
    label: str | None
    value: float | str | bool | None
    passed: bool | None
    reasoning: str = ""
    annotation: str = ""
    properties: dict[str, Any] = field(default_factory=dict)

    @classmethod
    def from_raw(cls, result: dict[str, Any]) -> PromptfooAssertionResult:
        normalized_result = _parse_structured_output(result)
        score = extract_provider_score(normalized_result)
        label = extract_provider_label(normalized_result)
        return cls(
            name=(
                normalized_result.get("name")
                or normalized_result.get("metric")
                or normalized_result.get("testing_criteria")
                or normalized_result.get("grader_name")
            ),
            score=score,
            confidence=extract_provider_confidence(normalized_result),
            label=label,
            value=score if score is not None else label,
            passed=normalized_result.get("passed"),
            reasoning=(
                normalized_result.get("reasoning")
                or normalized_result.get("comment")
                or ""
            ),
            annotation=normalized_result.get("annotation") or "",
            properties=normalized_result,
        )

    def to_output_result(self) -> dict[str, Any]:
        return {
            "name": self.name,
            "score": self.score,
            "confidence": self.confidence,
            "label": self.label,
            "value": self.value,
            "passed": self.passed,
            "reasoning": self.reasoning,
            "annotation": self.annotation,
            "properties": self.properties,
        }


@dataclass(frozen=True)
class PromptfooOutputItem:
    """Parsed Promptfoo result row keyed by the canonical eval row id."""

    row_id: str | None
    vars: dict[str, Any]
    response: Any
    results: tuple[PromptfooAssertionResult, ...]
    promptfoo: dict[str, Any]

    def to_output_item(self) -> dict[str, Any]:
        return {
            "row_id": self.row_id,
            "metadata": {"row_id": self.row_id},
            "vars": self.vars,
            "response": self.response,
            "results": [result.to_output_result() for result in self.results],
            "promptfoo": self.promptfoo,
        }


def parse_promptfoo_results(
    payload: dict[str, Any] | list[Any],
    *,
    allow_positional_ids: bool = True,
) -> list[PromptfooOutputItem]:
    """Parse raw Promptfoo JSON, retaining missing IDs for pinned callers."""
    records = _promptfoo_result_records(payload)
    output_items: list[PromptfooOutputItem] = []
    for index, record in enumerate(records):
        vars_payload = _vars_for_promptfoo_record(record)
        row_id = _row_id_from_vars(vars_payload)
        if row_id is None and allow_positional_ids:
            row_id = f"row-{index + 1}"
        response_output = _response_output(record)
        raw_results = _assertion_results_for_record(
            record,
            response_output=response_output,
        )
        output_items.append(
            PromptfooOutputItem(
                row_id=row_id,
                vars=vars_payload,
                response=record.get("response"),
                results=tuple(
                    PromptfooAssertionResult.from_raw(result)
                    for result in raw_results
                    if isinstance(result, dict)
                ),
                promptfoo=record,
            )
        )
    return output_items


def output_items_from_promptfoo_results(
    payload: dict[str, Any] | list[Any],
    *,
    allow_positional_ids: bool = True,
) -> list[dict[str, Any]]:
    return [
        item.to_output_item()
        for item in parse_promptfoo_results(
            payload, allow_positional_ids=allow_positional_ids
        )
    ]


def extract_usage_summary(payload: dict[str, Any] | list[Any]) -> dict[str, Any]:
    """Extract provider-reported token/cost totals without inventing pricing.

    Promptfoo providers do not expose a single stable usage envelope, so this
    only sums explicit top-level result fields. A configured spend limit fails
    closed between batches when the provider supplies no usable telemetry.
    """
    results = _result_rows(payload)
    tokens = 0
    cost_usd = 0.0
    available = False
    for result in results:
        usage = (
            result.get("tokenUsage")
            or result.get("token_usage")
            or result.get("tokensUsed")
            or result.get("tokens_used")
        )
        token_value = _usage_token_value(usage)
        if token_value is not None:
            tokens += token_value
            available = True
        cost_value = _usage_cost_value(
            result.get("cost")
            or result.get("costUsd")
            or result.get("cost_usd")
            or result.get("costUSD")
        )
        if cost_value is not None:
            cost_usd += cost_value
            available = True
    return {
        "available": available,
        "tokens": tokens,
        "cost_usd": round(cost_usd, 6),
    }


def _result_rows(payload: dict[str, Any] | list[Any]) -> list[dict[str, Any]]:
    if isinstance(payload, list):
        return [value for value in payload if isinstance(value, dict)]
    if not isinstance(payload, dict):
        return []
    results = payload.get("results")
    if isinstance(results, dict):
        results = results.get("results")
    return results if isinstance(results, list) else []


def _usage_token_value(value: Any) -> int | None:
    if isinstance(value, (int, float)):
        return int(value)
    if not isinstance(value, dict):
        return None
    for key in ("totalTokens", "total_tokens", "total", "tokens"):
        if value.get(key) is not None:
            return int(value[key])
    prompt = value.get("promptTokens") or value.get("prompt_tokens") or 0
    completion = value.get("completionTokens") or value.get("completion_tokens") or 0
    if prompt or completion:
        return int(prompt) + int(completion)
    return None


def _usage_cost_value(value: Any) -> float | None:
    if isinstance(value, (int, float)):
        return float(value)
    if not isinstance(value, dict):
        return None
    for key in ("total", "usd", "cost_usd", "costUsd"):
        if value.get(key) is not None:
            return float(value[key])
    return None


def extract_output_item_results(item: dict[str, Any]) -> list[dict[str, Any]]:
    raw_results = item.get("results") or item.get("testing_criteria_results") or []
    if isinstance(raw_results, dict):
        raw_results = raw_results.values()
    normalized: list[dict[str, Any]] = []
    for result in raw_results:
        if not isinstance(result, dict):
            continue
        if _looks_like_parsed_assertion_result(result):
            normalized.append(_coerce_output_result(result))
            continue
        normalized.append(PromptfooAssertionResult.from_raw(result).to_output_result())
    return normalized


def extract_output_item_row_id(item: dict[str, Any]) -> str | None:
    """Extract the Promptfoo test row identity from normalized output items."""
    candidates = [
        item,
        item.get("vars") if isinstance(item.get("vars"), dict) else None,
        item.get("item") if isinstance(item.get("item"), dict) else None,
        item.get("input") if isinstance(item.get("input"), dict) else None,
        item.get("sample") if isinstance(item.get("sample"), dict) else None,
        item.get("source_item") if isinstance(item.get("source_item"), dict) else None,
        item.get("datasource_item")
        if isinstance(item.get("datasource_item"), dict)
        else None,
    ]
    nested = []
    for candidate in candidates:
        if not isinstance(candidate, dict):
            continue
        nested.extend(
            value
            for value in (
                candidate.get("item"),
                candidate.get("input"),
                candidate.get("sample"),
                candidate.get("source_item"),
                candidate.get("datasource_item"),
            )
            if isinstance(value, dict)
        )
    candidates.extend(nested)
    for candidate in candidates:
        if not isinstance(candidate, dict):
            continue
        metadata = candidate.get("metadata")
        if isinstance(metadata, dict) and metadata.get("row_id") not in (None, ""):
            return str(metadata["row_id"])
        for key in ("row_id", "source_row_id"):
            if candidate.get(key) not in (None, ""):
                return str(candidate[key])
    return None


def extract_provider_score(result: dict[str, Any]) -> float | None:
    for key in ("score", "value"):
        if result.get(key) is not None and not isinstance(result.get(key), bool):
            try:
                score = float(result[key])
            except (TypeError, ValueError):
                return None
            if 0.0 <= score <= 1.0:
                return round(score * 100, 4)
            return score
    output = result.get("output")
    if isinstance(output, (int, float)):
        score = float(output)
        return round(score * 100, 4) if 0.0 <= score <= 1.0 else score
    if isinstance(output, str):
        try:
            score = float(output.strip())
            return round(score * 100, 4) if 0.0 <= score <= 1.0 else score
        except ValueError:
            parsed_output = _parse_json_object(output)
            if parsed_output is not None:
                return extract_provider_score({**result, "output": parsed_output})
            return None
    if isinstance(output, dict):
        for key, value in output.items():
            if key in {"confidence", "confidence_score"}:
                continue
            if key.endswith("_score") or key == "score":
                try:
                    score = float(value)
                except (TypeError, ValueError):
                    continue
                return round(score * 100, 4) if 0.0 <= score <= 1.0 else score
    passed = result.get("passed")
    if isinstance(passed, bool):
        return 100.0 if passed else 0.0
    return None


def extract_provider_confidence(result: dict[str, Any]) -> float | None:
    for key in ("confidence_score", "confidence"):
        value = result.get(key)
        if value is not None:
            return _normalize_confidence(value)
    output = result.get("output")
    if isinstance(output, str):
        parsed_output = _parse_json_object(output)
        if parsed_output is not None:
            return extract_provider_confidence({**result, "output": parsed_output})
    if isinstance(output, dict):
        for key in ("confidence_score", "confidence"):
            if output.get(key) is not None:
                return _normalize_confidence(output[key])
    return None


def extract_provider_label(result: dict[str, Any]) -> str | None:
    for key in ("label", "output", "result", "value", "final_decision"):
        value = result.get(key)
        if isinstance(value, str) and value.strip():
            return value.strip()
    labels = result.get("labels")
    if isinstance(labels, dict):
        for key in ("final_decision", "failure_type", "label"):
            value = labels.get(key)
            if isinstance(value, str) and value.strip():
                return value.strip()
    output = result.get("output")
    if isinstance(output, str):
        parsed_output = _parse_json_object(output)
        if parsed_output is not None:
            return extract_provider_label({**result, "output": parsed_output})
    if isinstance(output, dict):
        for key in ("label", "result", "final_decision"):
            value = output.get(key)
            if isinstance(value, str) and value.strip():
                return value.strip()
    return None


def _looks_like_parsed_assertion_result(result: dict[str, Any]) -> bool:
    return (
        isinstance(result.get("properties"), dict)
        and "value" in result
        and any(key in result for key in ("score", "confidence", "label"))
    )


def _coerce_output_result(result: dict[str, Any]) -> dict[str, Any]:
    return {
        "name": result.get("name"),
        "score": result.get("score"),
        "confidence": result.get("confidence"),
        "label": result.get("label"),
        "value": result.get("value"),
        "passed": result.get("passed"),
        "reasoning": result.get("reasoning") or "",
        "annotation": result.get("annotation") or "",
        "properties": result.get("properties") or {},
    }


def _parse_structured_output(result: dict[str, Any]) -> dict[str, Any]:
    output = result.get("output")
    if isinstance(output, str):
        parsed_output = _parse_json_object(output)
        if parsed_output is not None:
            return {**result, "output": parsed_output}
    return result


def _normalize_confidence(value: Any) -> float | None:
    try:
        confidence = float(value)
    except (TypeError, ValueError):
        return None
    if 0 <= confidence <= 1:
        return round(confidence * 100, 2)
    return max(0.0, min(100.0, round(confidence, 2)))


def _parse_json_object(value: str) -> dict[str, Any] | None:
    text = value.strip()
    if not text.startswith("{"):
        return None
    try:
        parsed = json.loads(text)
    except json.JSONDecodeError:
        return None
    return parsed if isinstance(parsed, dict) else None


def _promptfoo_result_records(
    payload: dict[str, Any] | list[Any],
) -> list[dict[str, Any]]:
    if isinstance(payload, list):
        return [item for item in payload if _looks_like_promptfoo_result(item)]
    if not isinstance(payload, dict):
        return []
    candidates = [
        payload.get("results"),
        payload.get("data"),
        payload.get("table", {}).get("body")
        if isinstance(payload.get("table"), dict)
        else None,
    ]
    if isinstance(payload.get("results"), dict):
        candidates.extend(
            [
                payload["results"].get("results"),
                payload["results"].get("data"),
                payload["results"].get("table", {}).get("body")
                if isinstance(payload["results"].get("table"), dict)
                else None,
            ]
        )
    records: list[dict[str, Any]] = []
    for candidate in candidates:
        if isinstance(candidate, list):
            records.extend(
                item for item in candidate if _looks_like_promptfoo_result(item)
            )
    if records:
        return records
    return [payload] if _looks_like_promptfoo_result(payload) else []


def _looks_like_promptfoo_result(value: Any) -> bool:
    return isinstance(value, dict) and bool(
        {"vars", "testCase", "gradingResult", "response", "success", "score"}
        & set(value)
    )


def _vars_for_promptfoo_record(record: dict[str, Any]) -> dict[str, Any]:
    for key in ("vars", "variables"):
        value = record.get(key)
        if isinstance(value, dict):
            return value
    test_case = record.get("testCase") or record.get("test_case")
    if isinstance(test_case, dict):
        value = test_case.get("vars") or test_case.get("variables")
        if isinstance(value, dict):
            return value
    return {}


def _row_id_from_vars(vars_payload: dict[str, Any]) -> str | None:
    return extract_output_item_row_id({"vars": vars_payload})


def _response_output(record: dict[str, Any]) -> Any:
    response = record.get("response")
    if isinstance(response, dict):
        return response.get("output") or response.get("text") or response.get("content")
    if response not in (None, ""):
        return response
    return record.get("output")


def _assertion_results_for_record(
    record: dict[str, Any],
    *,
    response_output: Any,
) -> list[dict[str, Any]]:
    grading = record.get("gradingResult") or record.get("grading_result") or {}
    components = []
    if isinstance(grading, dict):
        components = (
            grading.get("componentResults")
            or grading.get("component_results")
            or grading.get("assertionResults")
            or []
        )
    if not components:
        components = (
            record.get("assertionResults") or record.get("assertion_results") or []
        )
    if isinstance(components, dict):
        components = list(components.values())
    if components:
        return [
            _normalize_assertion_result(component, response_output=response_output)
            for component in components
            if isinstance(component, dict)
        ]
    if isinstance(grading, dict) and grading:
        return [_normalize_assertion_result(grading, response_output=response_output)]
    return [
        {
            "name": "promptfoo_result",
            "metric": "promptfoo_result",
            "score": record.get("score"),
            "passed": record.get("success"),
            "reasoning": record.get("reason") or record.get("error") or "",
            "output": response_output,
            "properties": record,
        }
    ]


def _normalize_assertion_result(
    result: dict[str, Any],
    *,
    response_output: Any,
) -> dict[str, Any]:
    assertion = result.get("assertion") or result.get("assertionConfig") or {}
    if not isinstance(assertion, dict):
        assertion = {}
    metric = (
        result.get("metric")
        or assertion.get("metric")
        or result.get("name")
        or result.get("type")
        or assertion.get("type")
        or "promptfoo_assertion"
    )
    passed = result.get("pass")
    if passed is None:
        passed = result.get("passed")
    if passed is None:
        passed = result.get("success")
    annotation = result.get("namedScores") or result.get("tokensUsed") or ""
    if annotation and not isinstance(annotation, str):
        annotation = dumps_pretty(annotation)
    return {
        "name": str(metric),
        "metric": str(metric),
        "score": result.get("score"),
        "passed": passed,
        "reasoning": result.get("reason") or result.get("comment") or "",
        "annotation": annotation,
        "output": result.get("output")
        if result.get("output") is not None
        else response_output,
        "properties": {
            **result,
            "assertion": assertion,
            "output": result.get("output")
            if result.get("output") is not None
            else response_output,
        },
    }


def dumps_pretty(value: Any) -> str:
    return json.dumps(value, ensure_ascii=False, indent=2, sort_keys=True)


__all__ = [
    "PromptfooAssertionResult",
    "PromptfooOutputItem",
    "dumps_pretty",
    "extract_output_item_results",
    "extract_output_item_row_id",
    "extract_judge_prompt_receipt",
    "extract_provider_confidence",
    "extract_provider_label",
    "extract_provider_score",
    "extract_usage_summary",
    "output_items_from_promptfoo_results",
    "parse_promptfoo_results",
]
