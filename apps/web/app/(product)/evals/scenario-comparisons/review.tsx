"use client";

import { useActionState, useState } from "react";
import type { ScenarioCampaignComparison } from "@open-evals/core";
import { Stat } from "../../components";
import { replayScenarioComparison } from "./replay";

const formatNumber = new Intl.NumberFormat("en", { maximumFractionDigits: 2 });
const reasonLabels: Record<string, string> = {
  unscored_scenario_cases: "Some paired cases are unscored",
  absolute_threshold_failed: "Candidate pass rate is below the overall minimum",
  required_case_regression: "A passing case failed on the candidate",
  maximum_case_score_drop_exceeded: "A case exceeded the allowed score drop",
  unavailable_trajectory_evidence: "Required trajectory evidence is unavailable",
  trajectory_scope_changed: "The trajectory scope changed between arms",
  required_trajectory_check_failed: "A required trajectory check failed",
  scenario_slice_gate_failed: "At least one scenario slice failed its gate",
  required_judge_repeatability_not_passed: "At least one case has unstable or unavailable judge repeatability",
  unscored_cases: "Some cases in the slice are unscored",
  candidate_pass_rate_below_minimum: "Candidate pass rate is below the slice minimum",
  pass_rate_drop_exceeded: "Pass rate drop exceeds the slice limit",
};

function rate(value: number | null, units = "%") {
  return value === null ? "Unavailable" : formatNumber.format(value) + units;
}

function Reasons({ reasons }: { reasons: string[] }) {
  return reasons.length > 0 && (
    <ul className="list-disc space-y-1 pl-5 text-sm text-muted-foreground">
      {reasons.map(reason => <li key={reason}>{reasonLabels[reason] ?? reason}</li>)}
    </ul>
  );
}

type Pair = ScenarioCampaignComparison["report"]["cases"][number];
const regressed = (pair: Pair) => pair.baseline?.passed === true && pair.candidate?.passed === false;
const unscored = (pair: Pair) => pair.baseline === null || pair.candidate === null;
type CaseFilter = "all" | "regressions" | "unscored";

function Outcome({ outcome }: { outcome: Pair["baseline"] }) {
  if (!outcome) return <>Unavailable</>;
  return <>{outcome.passed ? "Pass" : "Fail"} · {formatNumber.format(outcome.score)}</>;
}

function PairedCases({ cases }: { cases: Pair[] }) {
  const [filter, setFilter] = useState<CaseFilter>("all");
  const regressions = cases.filter(regressed).length;
  const missing = cases.filter(unscored).length;
  const selected = filter === "regressions" ? cases.filter(regressed) : filter === "unscored" ? cases.filter(unscored) : cases;
  const filters = [{ value: "all", label: "All cases", count: cases.length },
    { value: "regressions", label: "Pass to fail", count: regressions },
    { value: "unscored", label: "Unscored", count: missing }] as const;
  return (
    <section aria-labelledby="paired-cases-heading" className="grid min-w-0 gap-3">
      <h2 id="paired-cases-heading" className="text-lg font-semibold">Paired cases</h2>
      <div role="group" aria-label="Filter paired cases" className="flex flex-wrap gap-2">
        {filters.map(item => (
          <button type="button" key={item.value} onClick={() => setFilter(item.value)} aria-pressed={filter === item.value}
            className="min-h-9 rounded-md border border-border px-3 text-sm font-medium hover:bg-muted aria-pressed:bg-foreground aria-pressed:text-background">
            {item.label} ({item.count})
          </button>
        ))}
      </div>
      {selected.length ? (
        <div className="min-w-0 overflow-x-auto rounded-md border border-border" tabIndex={0} role="region" aria-label="Paired case scores">
          <table className="w-full min-w-[28rem] table-fixed text-left text-sm">
            <caption className="sr-only">Baseline and candidate decisions with scores from 0 to 100</caption>
            <thead className="bg-muted">
              <tr>{["Scenario", "Variant", "Baseline", "Candidate"].map(label => <th scope="col" className="px-3 py-2 font-medium" key={label}>{label}</th>)}</tr>
            </thead>
            <tbody>
              {selected.map(pair => (
                <tr className="border-t border-border" key={JSON.stringify([pair.scenarioId, pair.variantId])}>
                  <th scope="row" className="break-words px-3 py-2 font-medium">{pair.scenarioId}</th>
                  <td className="break-words px-3 py-2">{pair.variantId}</td>
                  <td className="px-3 py-2"><Outcome outcome={pair.baseline} /></td>
                  <td className="px-3 py-2"><Outcome outcome={pair.candidate} /></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : <p role="status" className="text-sm text-muted-foreground">No cases match this filter.</p>}
    </section>
  );
}

function ComparisonReport({ comparison }: { comparison: ScenarioCampaignComparison }) {
  const { report, plan } = comparison;
  const passed = comparison.decision === "pass";
  const sliceGates = "sliceGates" in plan ? plan.sliceGates ?? [] : [];
  const pins = [
    { label: "Plan fingerprint", value: comparison.planFingerprint },
    { label: "Comparison fingerprint", value: comparison.fingerprint },
    { label: "Baseline archive fingerprint", value: plan.baselineFingerprint },
    { label: "Candidate archive fingerprint", value: plan.candidateFingerprint },
  ];
  return (
    <div className="grid min-w-0 gap-6">
      <section aria-labelledby="comparison-heading" className="grid gap-3">
        <h2 id="comparison-heading" aria-live="polite" className="break-words text-lg font-semibold">
          {passed ? "Comparison passed" : "Comparison blocked"} · {plan.target}
        </h2>
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
          <Stat label="Baseline pass rate" value={rate(report.baselinePassRate)} />
          <Stat label="Candidate pass rate" value={rate(report.candidatePassRate)} />
          <Stat label="Pass to fail" value={report.cases.filter(regressed).length} />
        </div>
        <Reasons reasons={report.reasons} />
      </section>
      {report.slices?.length ? (
        <section aria-labelledby="slice-heading" className="grid gap-3">
          <h2 id="slice-heading" className="text-lg font-semibold">Scenario slices</h2>
          <p className="text-sm text-muted-foreground">Unavailable candidate rates first, then lowest pass rate.</p>
          <ol className="grid grid-cols-1 gap-3 md:grid-cols-2">
            {report.slices.map(slice => {
              const gate = sliceGates.find(item => item.id === slice.id);
              return (
                <li key={slice.id} className="grid min-w-0 content-start gap-3 rounded-md border border-border bg-panel p-4">
                  <div className="flex items-start justify-between gap-3">
                    <h3 className="min-w-0 break-words font-medium">{slice.id}</h3>
                    <span className="shrink-0 text-sm">{slice.decision === "pass" ? "Pass" : "Blocked"}</span>
                  </div>
                  <dl className="grid grid-cols-2 gap-x-3 gap-y-2 text-sm">
                    <div><dt className="text-muted-foreground">Paired cases</dt><dd>{slice.caseCount}</dd></div>
                    <div><dt className="text-muted-foreground">Baseline pass rate</dt><dd>{rate(slice.baselinePassRate)}</dd></div>
                    <div><dt className="text-muted-foreground">Candidate pass rate</dt><dd>{rate(slice.candidatePassRate)}</dd></div>
                    <div><dt className="text-muted-foreground">Pass-rate drop</dt><dd>{rate(slice.passRateDrop, " pp")}</dd></div>
                    {gate && <>
                      <div><dt className="text-muted-foreground">Candidate minimum</dt><dd>{rate(gate.minimumCandidatePassRate)}</dd></div>
                      <div><dt className="text-muted-foreground">Maximum drop</dt><dd>{rate(gate.maximumPassRateDrop, " pp")}</dd></div>
                    </>}
                  </dl>
                  <Reasons reasons={slice.reasons} />
                </li>
              );
            })}
          </ol>
        </section>
      ) : null}
      <PairedCases cases={report.cases} />
      <details className="rounded-md border border-border bg-panel p-4">
        <summary className="cursor-pointer font-medium">Evidence fingerprints</summary>
        <dl className="mt-3 grid gap-3 sm:grid-cols-2">
          {pins.map(pin => (
            <div className="min-w-0 text-sm" key={pin.label}>
              <dt className="text-muted-foreground">{pin.label}</dt>
              <dd className="break-all font-mono text-xs">{pin.value}</dd>
            </div>
          ))}
        </dl>
      </details>
    </div>
  );
}

export function ScenarioComparisonReview() {
  const [state, replay, pending] = useActionState(replayScenarioComparison, { status: "idle" });
  return (
    <div className="grid min-w-0 gap-6" aria-busy={pending || undefined}>
      <form action={replay} className="grid justify-items-start gap-3 rounded-md border border-border bg-panel p-4">
        <label htmlFor="comparison-selection" className="font-medium">Approved comparison request</label>
        <p id="selection-help" className="text-sm text-muted-foreground">
          Choose a workspace comparison JSON file with both execution IDs, the approved plan and its fingerprint.
        </p>
        <input id="comparison-selection" name="selection" type="file" accept=".json,application/json" required disabled={pending}
          aria-describedby="selection-help" className="w-full min-w-0 max-w-lg text-sm file:mr-3 file:rounded-md file:border file:border-border file:bg-background file:px-3 file:py-2 file:font-medium" />
        <button type="submit" disabled={pending} className="min-h-9 rounded-md bg-foreground px-3 py-2 text-sm font-medium text-background disabled:opacity-60">
          {pending ? "Replaying comparison…" : "Replay comparison"}
        </button>
      </form>
      {!pending && state.status === "error" && <p role="alert" className="rounded-md border border-border p-4 text-sm text-danger">{state.message}</p>}
      {!pending && state.status === "ready" && <ComparisonReport comparison={state.comparison} key={state.comparison.fingerprint} />}
    </div>
  );
}
