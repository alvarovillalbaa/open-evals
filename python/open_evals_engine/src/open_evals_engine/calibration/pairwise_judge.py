"""Qualify blinded machine preferences in both presentation orders."""

from collections import Counter
from collections.abc import Callable
from typing import Any

from ..artifacts import RECORD_BYTES, ArtifactError, _fields, _fingerprint, _identifier
from .blind_review import _read_plan, _resolve_review_plan
from .heldout import _bounded, _pin, _proportion

PAIRWISE_JUDGE_BYTES = 2 * RECORD_BYTES + 4096
PAIRWISE_JUDGE_VIEWS_BYTES = 2 * RECORD_BYTES + 65_536
_SCOPE = {"human_plan", "expected_human_plan_fingerprint", "judge"}
_STUDY = _SCOPE | {"expected_plan_fingerprint"}
_LABELS = {"A", "B", "tie", "abstain"}


def _integer(value: Any, minimum: int, maximum: int) -> int:
    if type(value) is not int or not minimum <= value <= maximum:
        raise ArtifactError("invalid_pairwise_judge_limit")
    return value


def _prepare(value: Any) -> tuple[dict[str, Any], dict[str, Any]]:
    human = _read_plan(value["human_plan"], value["expected_human_plan_fingerprint"])
    return human, _seal_judge_plan(human, value["judge"])


def _seal_judge_plan(human: dict[str, Any], judge: Any) -> dict[str, Any]:
    if human["kind"] not in ("pairwise", "pick_best"):
        raise ArtifactError("pairwise_human_review_required")
    fields = {
        "provider",
        "model",
        "minimum_confidence",
        "input_token_ceiling",
        "output_token_ceiling",
        "maximum_calls",
    }
    judge = _fields(judge, fields, fields)
    if judge["provider"] != "openai-decisions":
        raise ArtifactError("unsupported_pairwise_judge_provider")
    _identifier(judge["model"])
    if _proportion(judge["minimum_confidence"]) <= 0.5:
        raise ArtifactError("invalid_pairwise_judge_confidence")
    _integer(judge["input_token_ceiling"], 2049, 1_000_000)
    _integer(judge["output_token_ceiling"], 0, 65536)
    calls = 2 * len(human["items"])
    if calls > _integer(judge["maximum_calls"], 2, 256):
        raise ArtifactError("pairwise_judge_call_budget_exceeded")
    body = {
        "schema": "open-evals-pairwise-judge-plan-v1",
        "human_plan_fingerprint": human["fingerprint"],
        "judge": dict(judge),
        "calls": calls,
    }
    return {**body, "fingerprint": _fingerprint(body)}


def prepare_pairwise_judge(value: Any) -> dict[str, Any]:
    request = _fields(value, _SCOPE, _SCOPE)
    return _prepare(request)[1]


def _study(request: dict[str, Any]) -> tuple[dict[str, Any], dict[str, Any]]:
    human, plan = _prepare(request)
    if _pin(request["expected_plan_fingerprint"]) != plan["fingerprint"]:
        raise ArtifactError("pairwise_judge_plan_pin_mismatch")
    return human, plan


def _view_id(plan: dict[str, Any], original: dict[str, Any], order: str) -> str:
    return _fingerprint([plan["fingerprint"], original["id"], order])


def _job(plan: dict[str, Any], item: dict[str, Any], order: str) -> dict[str, Any]:
    original = item["view"]
    texts = [output["text"] for output in original["outputs"]]
    flip = order == "reversed"
    view = {
        "schema": original["schema"],
        "id": _view_id(plan, original, order),
        "instructions": original["instructions"],
        "outputs": [
            {"label": label, "text": text}
            for label, text in zip(
                ("A", "B"), reversed(texts) if flip else texts, strict=True
            )
        ],
    }
    body = {
        "schema": "open-evals-pairwise-judge-job-v1",
        "judge": {
            key: value for key, value in plan["judge"].items() if key != "maximum_calls"
        },
        "view": {**view, "evidence_sha256": _fingerprint(view)},
    }
    return {**body, "fingerprint": _fingerprint(body)}


def pairwise_judge_view(value: Any) -> dict[str, Any]:
    fields = _STUDY | {"row_id", "order"}
    request = _fields(value, fields, fields)
    human, plan = _study(request)
    order = request["order"]
    if order not in ("original", "reversed"):
        raise ArtifactError("invalid_pairwise_judge_order")
    row_id = _identifier(request["row_id"])
    for item in human["items"]:
        if item["row_id"] == row_id:
            return _job(plan, item, order)
    raise ArtifactError("unknown_human_review_row")


def pairwise_judge_manifest(value: Any) -> dict[str, Any]:
    """Identify both presentations without exposing their answers or source assignments."""
    human, plan = _study(_fields(value, _STUDY, _STUDY))
    jobs = []
    for item in human["items"]:
        for order in ("original", "reversed"):
            job = _job(plan, item, order)
            jobs.append(
                {
                    "row_id": item["row_id"],
                    "order": order,
                    "view_id": job["view"]["id"],
                    "job_fingerprint": job["fingerprint"],
                }
            )
    body = {
        "schema": "open-evals-pairwise-judge-manifest-v1",
        "plan_fingerprint": plan["fingerprint"],
        "jobs": jobs,
    }
    return {**body, "fingerprint": _fingerprint(body)}


def pairwise_judge_views(value: Any) -> dict[str, Any]:
    """Project up to eight manifest views in the caller's requested order."""
    fields = _STUDY | {"view_ids"}
    request = _fields(value, fields, fields)
    human, plan = _study(request)
    selected = request["view_ids"]
    if not isinstance(selected, list) or not 1 <= len(selected) <= 8:
        raise ArtifactError("invalid_pairwise_judge_view_batch")
    view_ids = [_pin(view_id) for view_id in selected]
    wanted = set(view_ids)
    if len(wanted) != len(view_ids):
        raise ArtifactError("duplicate_pairwise_judge_view")
    jobs = {}
    for item in human["items"]:
        for order in ("original", "reversed"):
            view_id = _view_id(plan, item["view"], order)
            if view_id in wanted:
                jobs[view_id] = _job(plan, item, order)
    if jobs.keys() != wanted:
        raise ArtifactError("unknown_pairwise_judge_view")
    batch = {
        "schema": "open-evals-pairwise-judge-views-v1",
        "plan_fingerprint": plan["fingerprint"],
        "jobs": [jobs[view_id] for view_id in view_ids],
    }
    _bounded(batch, PAIRWISE_JUDGE_VIEWS_BYTES)
    return batch


def _receipt(job: dict[str, Any], raw: Any, request_ids: set[str]) -> str:
    fields = {
        "schema",
        "job_fingerprint",
        "provider",
        "model",
        "request_id",
        "choice",
        "confidence",
        "comparison_probability",
        "input_tokens",
        "output_tokens",
    }
    receipt = _fields(raw, fields, fields)
    judge = job["judge"]
    if (
        receipt["schema"] != "open-evals-pairwise-judge-receipt-v1"
        or receipt["job_fingerprint"] != job["fingerprint"]
        or receipt["provider"] != judge["provider"]
        or receipt["model"] != judge["model"]
    ):
        raise ArtifactError("pairwise_judge_receipt_binding_mismatch")
    request_id = _identifier(receipt["request_id"])
    if request_id in request_ids:
        raise ArtifactError("duplicate_pairwise_judge_request_id")
    request_ids.add(request_id)
    choice = receipt["choice"]
    if not isinstance(choice, str) or choice not in _LABELS:
        raise ArtifactError("invalid_pairwise_judge_choice")
    _integer(receipt["input_tokens"], 0, judge["input_token_ceiling"])
    _integer(receipt["output_tokens"], 0, judge["output_token_ceiling"])
    confidence = _proportion(receipt["confidence"])
    probability = _proportion(receipt["comparison_probability"])
    if min(confidence, probability) < judge["minimum_confidence"]:
        return "abstain"
    return choice


def resolve_pairwise_judge(value: Any) -> dict[str, Any]:
    fields = _STUDY | {"receipts", "human_reviews"}
    request = _fields(value, fields, fields)
    _bounded(request, PAIRWISE_JUDGE_BYTES)
    human, plan = _study(request)
    return _resolve_study(
        human,
        plan,
        request["receipts"],
        request["human_reviews"],
        job_for=lambda item, order: _job(plan, item, order),
    )


def _resolve_study(
    human: dict[str, Any],
    plan: dict[str, Any],
    machine: Any,
    human_reviews: Any,
    *,
    job_for: Callable[[dict[str, Any], str], dict[str, Any]],
) -> dict[str, Any]:
    if not isinstance(machine, dict) or len(machine) > plan["calls"]:
        raise ArtifactError("invalid_pairwise_judge_receipts")
    reference = _resolve_review_plan(human, human_reviews)
    consumed, request_ids = set(), set()
    counts: Counter[str] = Counter()
    agreement = {"human_resolved": 0, "compared": 0, "agreed": 0, "disagreed": 0}
    rows = []
    label_swap = {"A": "B", "B": "A"}
    for item, review in zip(human["items"], reference["items"], strict=True):
        judgments = []
        receipt_pins = []
        for order in ("original", "reversed"):
            job = job_for(item, order)
            view_id = job["view"]["id"]
            if view_id not in machine:
                continue
            consumed.add(view_id)
            receipt = machine[view_id]
            choice = _receipt(job, receipt, request_ids)
            if order == "reversed":
                choice = label_swap.get(choice, choice)
            judgments.append(item["source_by_label"].get(choice, choice))
            receipt_pins.append(_fingerprint(receipt))
        winner = None
        if len(judgments) < 2:
            status = "pending"
        elif "abstain" in judgments:
            status = "abstained"
        elif judgments[0] != judgments[1]:
            status = "position_sensitive"
        else:
            winner = judgments[0]
            status = "tie" if winner == "tie" else "preferred"
        human_choice = review["resolution"]
        matches = None
        if human_choice is not None:
            agreement["human_resolved"] += 1
            if winner is not None:
                matches = winner == human_choice.get("source_fingerprint", "tie")
                agreement["compared"] += 1
                agreement["agreed" if matches else "disagreed"] += 1
        counts[status] += 1
        rows.append(
            {
                "row_id": item["row_id"],
                "status": status,
                "preference": winner,
                "human_agreement": matches,
                "receipt_fingerprints": receipt_pins,
            }
        )
    if consumed != set(machine):
        raise ArtifactError("unknown_pairwise_judge_view")
    body = {
        "schema": "open-evals-pairwise-judge-report-v1",
        "plan_fingerprint": plan["fingerprint"],
        "human_report_fingerprint": reference["fingerprint"],
        "status": "pending" if counts["pending"] else "complete",
        "counts": dict(counts),
        "human_agreement": agreement,
        "rows": rows,
    }
    return {**body, "fingerprint": _fingerprint(body)}
