"""Seal as-of context from admitted sources and bind it to evaluation rows."""

from __future__ import annotations

import json
from datetime import UTC, datetime
from types import SimpleNamespace
from typing import Any, get_args

from open_evals_engine.artifacts import (
    PLAN_BYTES,
    RECORD_BYTES,
    ArtifactError,
    _fields,
    _fingerprint,
    _identifier,
    encode_artifact,
    read_matrix_plan,
    validate_json,
)
from open_evals_engine.context_packs import (
    ContextAuthority,
    ContextRule,
    EvalContextPlanner,
    EvalPlanCreateInput,
)

REQUEST_SCHEMA = "open-evals-context-request-v1"
RECORD_SCHEMA = "open-evals-context-pack-v1"
VERIFY_BYTES = PLAN_BYTES + RECORD_BYTES + 1024
BIND_BYTES = 2 * PLAN_BYTES + 1024
_AUTHORITY = get_args(ContextAuthority)
_SEVERITY = ("critical", "high", "standard", "diagnostic")


def _timestamp(value: Any) -> datetime:
    if not isinstance(value, str) or len(value) > 40 or "T" not in value:
        raise ArtifactError("invalid_context_timestamp")
    try:
        instant = datetime.fromisoformat(value)
        if instant.utcoffset() is not None:
            return instant.astimezone(UTC)
    except (ValueError, OverflowError):
        pass
    raise ArtifactError("invalid_context_timestamp")


def _scope(value: Any) -> dict:
    scope = _fields(value, {"kind"}, {"kind", "company_id", "user_id"})
    shapes = {
        "platform": {"kind"},
        "current_company": {"kind", "company_id"},
        "current_user": {"kind", "company_id", "user_id"},
    }
    kind = scope["kind"]
    if not isinstance(kind, str) or scope.keys() != shapes.get(kind):
        raise ArtifactError("invalid_context_scope")
    for field in scope.keys() - {"kind"}:
        _identifier(scope[field])
    return scope


def _source(value: Any, scope: dict) -> dict:
    required = {"ref", "domain", "sha256"}
    source = _fields(value, required, required | {"company_id", "user_id"})
    _identifier(source["domain"])
    ref, digest = source["ref"], source["sha256"]
    if not isinstance(ref, str) or not ref.strip() or len(ref) > 512:
        raise ArtifactError("invalid_context_source")
    if (
        not isinstance(digest, str)
        or len(digest) != 64
        or any(char not in "abcdef0123456789" for char in digest)
    ):
        raise ArtifactError("invalid_context_source")
    for field in ("company_id", "user_id"):
        if field in source and _identifier(source[field]) != scope.get(field):
            raise ArtifactError("context_source_scope_mismatch")
    if "user_id" in source and "company_id" not in source:
        raise ArtifactError("context_source_scope_mismatch")
    return source


def _read_rules(value: Any, scope: dict) -> list[ContextRule]:
    if not isinstance(value, list) or len(value) > 64:
        raise ArtifactError("context_rule_count_outside_limits")
    required = {"id", "statement", "authority", "source"}
    rules = []
    seen = set()
    for raw in value:
        rule = _fields(
            raw, required, required | {"severity", "effective_from", "effective_until"}
        )
        identity = _identifier(rule["id"])
        authority, statement = rule["authority"], rule["statement"]
        severity = rule.get("severity", "standard")
        if (
            authority not in _AUTHORITY
            or severity not in _SEVERITY
            or not isinstance(statement, str)
            or not statement.strip()
            or len(statement) > 4096
            or identity in seen
        ):
            raise ArtifactError("invalid_context_rule")
        seen.add(identity)
        source = _source(rule["source"], scope)
        extent = frozenset(source.keys() & {"company_id", "user_id"})
        permitted = {
            "legal": (frozenset(), frozenset({"company_id"})),
            "platform_mandatory": (frozenset(),),
            "company_mandatory": (frozenset({"company_id"}),),
            "company_advisory": (frozenset({"company_id"}),),
            "user_preference": (frozenset({"company_id", "user_id"}),),
        }
        if extent not in permitted[authority]:
            raise ArtifactError("context_rule_authority_scope_mismatch")
        start = _timestamp(rule["effective_from"]) if "effective_from" in rule else None
        end = _timestamp(rule["effective_until"]) if "effective_until" in rule else None
        if start is not None and end is not None and start >= end:
            raise ArtifactError("invalid_context_rule_window")
        rules.append(
            ContextRule(
                identity,
                statement,
                authority,
                severity,
                source,
                source["sha256"],
                start,
                end,
            )
        )
    return rules


def _read_evidence(value: Any, scope: dict, snapshot: datetime) -> dict:
    if not isinstance(value, list) or len(value) > 64:
        raise ArtifactError("context_evidence_count_outside_limits")
    identities, domains, evidence = set(), set(), []
    fields = {"id", "source", "observed_at", "content"}
    for raw in value:
        item = _fields(raw, fields, fields)
        identity = _identifier(item["id"])
        if identity in identities or item["content"] is None:
            raise ArtifactError("invalid_context_evidence")
        identities.add(identity)
        source = _source(item["source"], scope)
        if _timestamp(item["observed_at"]) > snapshot:
            raise ArtifactError("context_evidence_postdates_snapshot")
        domains.add(source["domain"])
        evidence.append(item)
    return {"context_domains": sorted(domains), "items": evidence}


def prepare_context_artifact(value: Any) -> dict[str, Any]:
    fields = {
        "schema",
        "config_id",
        "target_slug",
        "snapshot_at",
        "scope",
        "mode",
        "requested_domains",
        "rules",
        "evidence",
    }
    request = _fields(value, fields, fields)
    if request["schema"] != REQUEST_SCHEMA:
        raise ArtifactError("unsupported_context_request")
    try:
        validate_json(request, max_depth=26)
        size = len(encode_artifact(request))
    except UnicodeError as exc:
        raise ArtifactError("invalid_context_text") from exc
    if size > PLAN_BYTES:
        raise ArtifactError("artifact_too_large")
    scope = _scope(request["scope"])
    mode, domains = request["mode"], request["requested_domains"]
    if (
        mode not in ("diagnostic", "gate")
        or not isinstance(domains, list)
        or len(domains) > 64
    ):
        raise ArtifactError("invalid_context_requirements")
    domains = [_identifier(domain) for domain in domains]
    if len(set(domains)) != len(domains):
        raise ArtifactError("invalid_context_requirements")
    snapshot = _timestamp(request["snapshot_at"])
    config_id, target = (
        _identifier(request["config_id"]),
        _identifier(request["target_slug"]),
    )
    preview = EvalContextPlanner().create_plan(
        EvalPlanCreateInput(
            config_id,
            target,
            scope=scope["kind"],
            requested_context_domains=tuple(domains),
            mode=mode,
        ),
        company=SimpleNamespace(id=scope.get("company_id", "")),
        user=SimpleNamespace(id=scope.get("user_id", "")),
        execution_evidence=_read_evidence(request["evidence"], scope, snapshot),
        approved_rules=_read_rules(request["rules"], scope),
        snapshot_at=snapshot,
    )
    body = {
        "schema": RECORD_SCHEMA,
        "source_fingerprint": _fingerprint(request),
        "eligible_for_gate": mode == "gate"
        and not preview.context_pack.missing_requirements,
        "preview": json.loads(json.dumps(preview.to_dict(), default=str)),
    }
    return {**body, "fingerprint": _fingerprint(body)}


def _pinned_context(request: Any, pin: Any) -> dict:
    result = prepare_context_artifact(request)
    if pin != result["fingerprint"]:
        raise ArtifactError("context_expected_fingerprint_mismatch")
    return result


def verify_context_artifact(value: Any) -> dict[str, Any]:
    fields = {"request", "record", "expected_fingerprint"}
    verify = _fields(value, fields, fields)
    result = _pinned_context(verify["request"], verify["expected_fingerprint"])
    try:
        validate_json(verify["record"], max_depth=34)
        submitted = encode_artifact(verify["record"])
    except UnicodeError as exc:
        raise ArtifactError("invalid_context_record") from exc
    if submitted != encode_artifact(result):
        raise ArtifactError("context_record_replay_mismatch")
    return {
        "verified": True,
        "fingerprint": result["fingerprint"],
        "eligible_for_gate": result["eligible_for_gate"],
    }


def bind_matrix_context(value: Any) -> dict[str, Any]:
    fields = {"request", "expected_fingerprint", "matrix_plan"}
    bind = _fields(value, fields, fields)
    result = _pinned_context(bind["request"], bind["expected_fingerprint"])
    preview = result["preview"]
    if preview["input"]["mode"] != "gate":
        raise ArtifactError("matrix_requires_gate_context")
    if not result["eligible_for_gate"]:
        raise ArtifactError("gate_context_requirements_missing")
    plan, _, _ = read_matrix_plan(bind["matrix_plan"])
    if preview["input"]["config_id"] != plan["eval_set"]:
        raise ArtifactError("context_matrix_eval_set_mismatch")
    pack = preview["context_pack"]
    scope = pack["scope"]
    projection = {
        "fingerprint": result["fingerprint"],
        "snapshot_at": pack["snapshot_at"],
        "missing_requirements": pack["missing_requirements"],
        "rules": [
            {
                key: rule[key]
                for key in ("rule_id", "authority", "severity", "statement")
            }
            for field in ("platform_rules", "company_rules", "user_constraints")
            for rule in pack[field]
        ],
        "evidence": [
            {
                "id": item["id"],
                "domain": item["source"]["domain"],
                "content": item["content"],
            }
            for item in pack["execution_evidence"]["items"]
        ],
    }
    if len(plan["rows"]) * len(encode_artifact(projection)) > PLAN_BYTES:
        raise ArtifactError("context_bound_matrix_too_large")
    for row in plan["rows"]:
        metadata = row.get("metadata", {})
        if any(
            scope[key] and scope[key] != metadata.get(key)
            for key in ("company_id", "user_id")
        ):
            raise ArtifactError("context_matrix_row_scope_mismatch")
        context = row.get("context")
        if isinstance(context, dict) and "context_pack" in context:
            raise ArtifactError("matrix_already_has_context_pack")
        row["context"] = {"dataset_context": context, "context_pack": projection}
    final, _, _ = read_matrix_plan(plan)
    return {
        "plan": final,
        "plan_fingerprint": _fingerprint(final),
        "context_fingerprint": result["fingerprint"],
    }
