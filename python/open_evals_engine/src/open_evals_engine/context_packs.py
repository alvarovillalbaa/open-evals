"""Context-pack planning for contextual eval runs."""

from __future__ import annotations

from dataclasses import asdict, dataclass, field, replace
from datetime import UTC, datetime
from typing import Any, Literal

from open_evals_engine.scenario_context_fingerprint import scenario_context_fingerprint

ContextAuthority = Literal[
    "legal",
    "platform_mandatory",
    "company_mandatory",
    "company_advisory",
    "user_preference",
]


@dataclass(frozen=True)
class ContextRule:
    rule_id: str
    statement: str
    authority: ContextAuthority
    severity: Literal["critical", "high", "standard", "diagnostic"] = "standard"
    source_ref: dict[str, Any] = field(default_factory=dict)
    source_hash: str = ""
    effective_from: datetime | None = None
    effective_until: datetime | None = None


@dataclass(frozen=True)
class EvalContextPack:
    context_pack_id: str
    context_version: str
    snapshot_at: datetime
    scope: dict[str, Any]
    platform_rules: tuple[ContextRule, ...] = ()
    company_rules: tuple[ContextRule, ...] = ()
    user_constraints: tuple[ContextRule, ...] = ()
    business_objectives: tuple[dict[str, Any], ...] = ()
    execution_evidence: dict[str, Any] = field(default_factory=dict)
    outcome_evidence: tuple[dict[str, Any], ...] = ()
    source_manifest: tuple[dict[str, Any], ...] = ()
    conflicts: tuple[dict[str, Any], ...] = ()
    missing_requirements: tuple[str, ...] = ()

    @property
    def fingerprint(self) -> str:
        return scenario_context_fingerprint(asdict(self))

    def to_dict(self) -> dict[str, Any]:
        payload = asdict(self)
        payload["context_fingerprint"] = self.fingerprint
        return payload


@dataclass(frozen=True)
class EvalPlanCreateInput:
    config_id: str
    target_slug: str
    source: Literal["golden", "historical", "one_off", "synthetic"] = "golden"
    scope: Literal["platform", "current_company", "current_user"] = "platform"
    requested_context_domains: tuple[str, ...] = ()
    one_off_input: Any | None = None
    mode: Literal["diagnostic", "gate"] = "diagnostic"
    row_limit: int | None = None


@dataclass(frozen=True)
class EvalRunPlanPreview:
    plan_id: str
    input: EvalPlanCreateInput
    context_pack: EvalContextPack
    estimated_rows: int | None = None
    warnings: tuple[str, ...] = ()

    def to_dict(self) -> dict[str, Any]:
        return {
            "plan_id": self.plan_id,
            "input": asdict(self.input),
            "context_pack": self.context_pack.to_dict(),
            "estimated_rows": self.estimated_rows,
            "warnings": list(self.warnings),
        }


class EvalContextPlanner:
    """Build immutable context snapshots from server-approved source evidence."""

    def _rules_at(self, snapshot_at: datetime | None) -> datetime:
        return snapshot_at or datetime.now(UTC)

    def create_plan(
        self,
        request: EvalPlanCreateInput,
        *,
        company: Any | None = None,
        user: Any | None = None,
        execution_evidence: dict[str, Any] | None = None,
        approved_rules: list[ContextRule] | None = None,
        snapshot_at: datetime | None = None,
    ) -> EvalRunPlanPreview:
        context_pack = self.build_context_pack(
            request,
            company=company,
            user=user,
            execution_evidence=execution_evidence or {},
            approved_rules=approved_rules or [],
            snapshot_at=snapshot_at,
        )
        plan_id = scenario_context_fingerprint(
            {
                "request": asdict(request),
                "context_fingerprint": context_pack.fingerprint,
            }
        )
        warnings = []
        if context_pack.missing_requirements:
            warnings.append("context_requirements_missing")
        if request.mode == "gate" and context_pack.missing_requirements:
            warnings.append("gate_mode_requires_complete_context")
        return EvalRunPlanPreview(
            plan_id=f"eval-plan-{plan_id}",
            input=request,
            context_pack=context_pack,
            estimated_rows=request.row_limit,
            warnings=tuple(warnings),
        )

    def build_context_pack(
        self,
        request: EvalPlanCreateInput,
        *,
        company: Any | None,
        user: Any | None,
        execution_evidence: dict[str, Any],
        approved_rules: list[ContextRule],
        snapshot_at: datetime | None = None,
    ) -> EvalContextPack:
        now = self._rules_at(snapshot_at)
        snapshot_at = snapshot_at or now
        requested = set(request.requested_context_domains)
        rules_by_authority = {
            "platform_mandatory": [],
            "company_mandatory": [],
            "company_advisory": [],
            "user_preference": [],
            "legal": [],
        }
        approved_rules = [
            rule
            for rule in approved_rules
            if (rule.effective_from is None or rule.effective_from <= now)
            and (rule.effective_until is None or rule.effective_until > now)
        ]
        for rule in approved_rules:
            source_company = rule.source_ref.get("company_id") or rule.source_ref.get(
                "company"
            )
            if source_company and str(source_company) != str(
                getattr(company, "id", "")
            ):
                raise ValueError("Context rule belongs to a different company")
            rules_by_authority.setdefault(rule.authority, []).append(rule)
        covered_domains = {
            str(rule.source_ref.get("domain"))
            for rule in approved_rules
            if rule.source_ref.get("domain")
        }
        covered_domains.update(execution_evidence.get("context_domains") or ())
        missing = tuple(sorted(requested - covered_domains))
        source_manifest = tuple(
            {
                "rule_id": rule.rule_id,
                "authority": rule.authority,
                "source_ref": rule.source_ref,
                "source_hash": rule.source_hash,
            }
            for rule in approved_rules
        )
        return EvalContextPack(
            context_pack_id=f"context-{scenario_context_fingerprint({'target': request.target_slug, 'snapshot_at': snapshot_at.isoformat()})}",
            context_version="eval-context-pack-v1",
            snapshot_at=snapshot_at,
            scope={
                "scope": request.scope,
                "company_id": str(getattr(company, "id", "") or ""),
                "user_id": str(getattr(user, "id", "") or ""),
            },
            platform_rules=tuple(rules_by_authority.get("platform_mandatory", ()))
            + tuple(rules_by_authority.get("legal", ())),
            company_rules=tuple(rules_by_authority.get("company_mandatory", ()))
            + tuple(rules_by_authority.get("company_advisory", ())),
            user_constraints=tuple(rules_by_authority.get("user_preference", ())),
            execution_evidence=execution_evidence,
            source_manifest=source_manifest,
            missing_requirements=missing,
        )


@dataclass(frozen=True)
class CompanyPlanInputs:
    """Per-company inputs for an isolated fan-out plan."""

    company: Any
    user: Any | None = None
    execution_evidence: dict[str, Any] = field(default_factory=dict)
    approved_rules: tuple[ContextRule, ...] = ()


def fan_out_company_plans(
    planner: EvalContextPlanner,
    request: EvalPlanCreateInput,
    company_inputs: list[CompanyPlanInputs],
) -> list[EvalRunPlanPreview]:
    """Build one isolated plan per company — never mix tenants in a run.

    Each company gets its own context pack from only its own approved rules and
    execution evidence, scoped to that company. Callers aggregate only redacted
    metrics across the resulting previews; the packs themselves stay per-tenant.
    """
    company_request = replace(request, scope="current_company")
    previews: list[EvalRunPlanPreview] = []
    seen_company_ids: set[str] = set()
    for inputs in company_inputs:
        company_id = str(getattr(inputs.company, "id", "") or "")
        if company_id and company_id in seen_company_ids:
            continue
        seen_company_ids.add(company_id)
        previews.append(
            planner.create_plan(
                company_request,
                company=inputs.company,
                user=inputs.user,
                execution_evidence=dict(inputs.execution_evidence or {}),
                approved_rules=list(inputs.approved_rules),
            )
        )
    return previews
