import { EmptyState, LinkButton, PageHeader, StateGate, Stat } from "../../../components";
import { loadWorkspaceSystemStudyDetail } from "@/lib/system-study-review";

type Review = NonNullable<Extract<Awaited<ReturnType<typeof loadWorkspaceSystemStudyDetail>>, { status: "ready" }>["data"]>;

const labels = {
  pass: "Passed", fail: "Failed", unavailable: "Unavailable", missing: "Missing", inconclusive: "Inconclusive",
} as const;

function ReviewReport({ studyId, review }: { studyId: string; review: Review }) {
  const regressions = review.cases.filter(({ baseline, candidate }) => baseline === "pass" && candidate === "fail").length;
  const unavailable = review.cases.filter(({ baseline, candidate }) => baseline === "unavailable" || candidate === "unavailable").length;
  return (
    <div className="grid min-w-0 gap-6">
      <dl className="grid min-w-0 gap-2 text-sm">
        <div><dt className="text-muted-foreground">Study</dt><dd className="break-all font-mono">{studyId}</dd></div>
        <div><dt className="text-muted-foreground">System</dt><dd className="break-all font-mono">{review.systemId}</dd></div>
        <div><dt className="text-muted-foreground">Dataset version</dt><dd className="break-all font-mono">{review.datasetVersionId}</dd></div>
      </dl>
      <section aria-label="Study summary" className="grid gap-2 sm:grid-cols-3">
        <Stat label="Release verdict" value={labels[review.decision]} tone={review.decision === "pass" ? "good" : "bad"} />
        <Stat label="Pass-to-fail cases" value={regressions} tone={regressions ? "bad" : "neutral"} />
        <Stat label="Unscored cases" value={unavailable} />
      </section>
      {review.reasons.length > 0 && <section aria-labelledby="gate-reasons">
        <h2 id="gate-reasons" className="font-semibold">Release blockers</h2>
        <ul className="mt-2 list-disc space-y-1 pl-5 text-sm">{review.reasons.map(reason => <li key={reason}>{reason.replaceAll("_", " ")}</li>)}</ul>
      </section>}
      <section aria-labelledby="study-cases" className="grid min-w-0 gap-3">
        <h2 id="study-cases" className="font-semibold">Paired cases</h2>
        <table aria-labelledby="study-cases" className="w-full table-fixed border border-border bg-panel text-left text-sm">
          <thead className="border-b border-border bg-muted"><tr>
            <th scope="col" className="w-1/2 p-2.5">Case</th><th scope="col" className="p-2.5">Baseline</th>
            <th scope="col" className="p-2.5">Candidate</th>
          </tr></thead>
          <tbody className="divide-y divide-border">{review.cases.map(item => (
            <tr key={item.caseId}>
              <th scope="row" className="break-all p-2.5 text-left font-mono text-xs font-normal">
                {item.caseId}{item.caseId !== item.rowId && <span className="mt-1 block text-muted-foreground">Saved row {item.rowId}</span>}
              </th>
              <td className="break-words p-2.5">{labels[item.baseline]}</td>
              <td className="break-words p-2.5">{labels[item.candidate]}</td>
            </tr>
          ))}</tbody>
        </table>
      </section>
      {review.calibration.length > 0 && <section aria-labelledby="study-calibration" className="grid min-w-0 gap-3">
        <h2 id="study-calibration" className="font-semibold">Calibration</h2>
        <ul className="divide-y divide-border border border-border bg-panel">
          {review.calibration.map(({ checkId, stage, decision, qualificationFingerprint }) => (
            <li key={`${checkId}/${stage?.kind === "member" ? stage.memberId : stage?.kind ?? "policy"}`} className="grid min-w-0 gap-1 p-3 text-sm">
              <div className="flex flex-wrap justify-between gap-2">
                <span className="min-w-0 break-all">{checkId} · {stage?.kind === "member" ? `Council member ${stage.memberId}` : stage?.kind ?? "full policy"}</span>
                <span className="font-medium">{labels[decision]}</span>
              </div>
              <span className="break-all font-mono text-xs text-muted-foreground">{qualificationFingerprint}</span>
            </li>
          ))}
        </ul>
      </section>}
      {review.repeatability.length > 0 && <section aria-labelledby="study-repeatability" className="grid min-w-0 gap-3">
        <h2 id="study-repeatability" className="font-semibold">Repeatability</h2>
        <ul className="divide-y divide-border border border-border bg-panel">
          {review.repeatability.map(({ id, caseId, decision, recordFingerprint }) => (
            <li key={id} className="grid min-w-0 gap-1 p-3 text-sm">
              <div className="flex flex-wrap justify-between gap-2"><span className="min-w-0 break-all">{id}</span><span className="font-medium">{labels[decision]}</span></div>
              <span className="break-all font-mono text-xs text-muted-foreground">{caseId}</span>
              {recordFingerprint && <span className="break-all font-mono text-xs text-muted-foreground">{recordFingerprint}</span>}
            </li>
          ))}
        </ul>
      </section>}
      <details className="min-w-0 border border-border bg-panel p-4">
        <summary className="cursor-pointer text-sm font-medium">Evidence fingerprints</summary>
        <dl className="mt-3 grid min-w-0 gap-3 text-sm">
          <div><dt>Study plan</dt><dd className="break-all font-mono text-xs text-muted-foreground">{review.studyFingerprint}</dd></div>
          <div><dt>Terminal archive</dt><dd className="break-all font-mono text-xs text-muted-foreground">{review.terminalFingerprint}</dd></div>
          <div><dt>Release report</dt><dd className="break-all font-mono text-xs text-muted-foreground">{review.reportFingerprint}</dd></div>
          <div><dt>Workspace archive</dt><dd className="break-all font-mono text-xs text-muted-foreground">{review.archiveFingerprint}</dd></div>
        </dl>
      </details>
    </div>
  );
}

export default async function SystemStudyPage({ params }: { params: Promise<{ studyId: string }> }) {
  const { studyId } = await params;
  const state = await loadWorkspaceSystemStudyDetail(studyId);
  return (
    <div className="grid min-w-0 gap-5">
      <PageHeader title="System study review" actions={<LinkButton href="/evals/system-studies">Back to system studies</LinkButton>} />
      {state.status === "unreadable" ? <EmptyState title="This study could not be read" /> : (
        <StateGate state={state} accessDeniedTitle="System study unavailable"
          accessDeniedBody="A workspace session with evaluation read access is required.">
          {({ data }) => data ? <ReviewReport studyId={studyId} review={data} /> : <EmptyState title="Study not found in this workspace" />}
        </StateGate>
      )}
    </div>
  );
}
