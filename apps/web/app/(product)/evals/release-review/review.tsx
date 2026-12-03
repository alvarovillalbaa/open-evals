"use client";

import { parseJsonWithUniqueKeys } from "@open-evals/core/strict-json";
import { useState, useSyncExternalStore, type FormEvent } from "react";
import { Stat } from "../../components";

const transitions = {
  stable_pass: { label: "Pass → pass", tone: "bg-emerald-50 text-emerald-900 dark:bg-emerald-950/60 dark:text-emerald-200" },
  regression: { label: "Pass → fail", tone: "bg-red-100 text-red-900 dark:bg-red-950 dark:text-red-200" },
  improvement: { label: "Fail → pass", tone: "bg-sky-100 text-sky-900 dark:bg-sky-950 dark:text-sky-200" },
  persistent_failure: { label: "Fail → fail", tone: "bg-amber-100 text-amber-950 dark:bg-amber-950 dark:text-amber-200" },
  baseline_only: { label: "Baseline only", tone: "bg-muted text-foreground" },
  candidate_only: { label: "Candidate only", tone: "bg-muted text-foreground" },
  inconclusive: { label: "Inconclusive", tone: "bg-muted text-foreground" },
};
type Transition = keyof typeof transitions;
type Verdict = { score: number | null; passed: boolean | null; outcome?: string } | null;
type Cell = {
  row_id: string; evaluator: string; critical: boolean; transition: Transition;
  baseline: Verdict; candidate: Verdict;
};
type ReviewFilter = "all" | "regressions" | "critical_regressions";
type Review = {
  plan_fingerprint: string; comparison_fingerprint: string; fingerprint: string;
  decision: "pass" | "fail"; offset: number; limit: number; next_offset: number | null;
  total_cells: number; counts: Record<Transition | "critical_regressions", number>; cells: Cell[];
} & (
  | { schema: "open-evals-release-matrix-review-v1"; filter?: never; matched_cells?: never }
  | { schema: "open-evals-release-matrix-review-v2"; filter: Exclude<ReviewFilter, "all">; matched_cells: number }
);
type Submission = { request: Record<string, unknown>; planFingerprint: string; limit: number };
const maxRequestBytes = 4_198_400;
const pin = /^[a-f0-9]{64}$/;
const number = new Intl.NumberFormat("en", { maximumFractionDigits: 2 });
const fieldClass = "rounded-md border border-border bg-background px-3 py-2 text-sm";
const buttonClass = "min-h-9 rounded-md border border-border px-3 text-sm font-medium hover:bg-muted disabled:opacity-50";
const subscribeToClient = () => () => {};

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function readRequest(text: string): Record<string, unknown> {
  if (new TextEncoder().encode(text).byteLength > maxRequestBytes) throw new Error("The release request is too large.");
  let value: unknown;
  try { value = parseJsonWithUniqueKeys(text); }
  catch { throw new Error("Enter valid release request JSON with unique keys."); }
  if (!isRecord(value)) throw new Error("Enter a release plan or a release request.");
  if (Object.hasOwn(value, "plan")) {
    if (!isRecord(value.plan) || Object.keys(value).some(key => !["plan", "calibration", "page"].includes(key))) {
      throw new Error("The release request must contain a plan and may contain calibration and page settings.");
    }
    return { plan: value.plan, ...(Object.hasOwn(value, "calibration") ? { calibration: value.calibration } : {}) };
  }
  return { plan: value };
}

function statusMessage(status: number) {
  switch (status) {
    case 401: return "Your session has expired. Sign in again to review the release.";
    case 403: return "Your workspace role does not have access to this review.";
    case 404: return "One or both runs are unavailable in this workspace.";
    case 409: return "The saved run fingerprints or dataset snapshot differ from the release plan.";
    case 413: return "The release request is too large.";
    case 422: return "The worker could not compare these runs. Check the plan, instrument and calibration.";
    default: return "The review is temporarily unavailable. Try again.";
  }
}

async function readPage(submission: Submission, offset: number, filter: ReviewFilter): Promise<Review> {
  const pageFilter = filter === "all" ? undefined : filter;
  const response = await fetch("/api/v1/engine-runs/review", {
    method: "POST", cache: "no-store", redirect: "error", signal: AbortSignal.timeout(45_000),
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ...submission.request, page: { offset, limit: submission.limit, filter: pageFilter } }),
  });
  if (!response.ok) throw new Error(statusMessage(response.status));
  const review = await response.json() as Review;
  const schema = filter === "all" ? "open-evals-release-matrix-review-v1" : "open-evals-release-matrix-review-v2";
  if (review.schema !== schema || review.filter !== pageFilter
      || review.offset !== offset || review.limit !== submission.limit) {
    throw new Error("The server returned an invalid review page.");
  }
  if (review.plan_fingerprint !== submission.planFingerprint) {
    throw new Error("The review does not match the approved plan fingerprint.");
  }
  return review;
}

function score(value: Verdict) {
  return value?.score == null ? "—" : number.format(value.score);
}

function VerdictDetail({ label, value }: { label: string; value: Verdict }) {
  const status = value === null ? "Unavailable" : value.passed === null ? "Inconclusive" : value.passed ? "Pass" : "Fail";
  return (
    <div>
      <dt className="text-sm text-muted-foreground">{label}</dt>
      <dd className="mt-1 text-sm font-medium">{status}{value?.score != null && <> · {score(value)}</>}</dd>
      {value?.outcome && <dd className="text-sm capitalize text-muted-foreground">{value.outcome.replaceAll("_", " ")}</dd>}
    </div>
  );
}

function EvaluatorMatrix({ cells, selected, select }: { cells: Cell[]; selected: Cell | null; select: (cell: Cell) => void }) {
  const rows = new Map<string, Map<string, Cell>>();
  const evaluators = [...new Set(cells.map(cell => cell.evaluator))].sort();
  for (const cell of cells) {
    const metrics = rows.get(cell.row_id) ?? new Map<string, Cell>();
    metrics.set(cell.evaluator, cell);
    rows.set(cell.row_id, metrics);
  }
  return (
    <div className="min-w-0 overflow-x-auto rounded-md border border-border" tabIndex={0} role="region" aria-label="Paired evaluator matrix">
      <table className="w-full min-w-[22rem] border-separate border-spacing-0 text-left text-sm">
        <caption className="sr-only">Baseline and candidate verdicts and scores by row and evaluator</caption>
        <thead>
          <tr className="bg-muted">
            <th scope="col" className="sticky left-0 z-10 min-w-32 max-w-44 bg-muted px-3 py-3 font-medium">Row</th>
            {evaluators.map(name => <th key={name} scope="col" className="min-w-36 max-w-56 break-words px-3 py-3 font-medium">{name}</th>)}
          </tr>
        </thead>
        <tbody>
          {[...rows].map(([rowId, metrics]) => (
            <tr key={rowId}>
              <th scope="row" className="sticky left-0 z-10 max-w-36 break-all border-t border-border bg-panel px-3 py-3 font-mono text-xs sm:max-w-52">{rowId}</th>
              {evaluators.map(name => {
                const cell = metrics.get(name);
                return (
                  <td key={name} className="border-t border-border p-1">
                    {cell ? (
                      <button type="button" aria-pressed={selected === cell}
                        aria-label={`${rowId}, ${name}, ${transitions[cell.transition].label}${cell.critical ? ", critical evaluator" : ""}`}
                        onClick={() => select(cell)}
                        className={`grid min-h-14 w-full gap-0.5 rounded-sm px-2.5 py-1.5 text-left ring-inset hover:ring-1 focus-visible:ring-2 aria-pressed:ring-2 ${transitions[cell.transition].tone}`}>
                        <span className="whitespace-nowrap text-xs font-semibold">{transitions[cell.transition].label}{cell.critical && " · Critical"}</span>
                        <span className="text-sm tabular-nums">{score(cell.baseline)} → {score(cell.candidate)}</span>
                      </button>
                    ) : <span className="px-2 text-muted-foreground" aria-label="No verdict shown">—</span>}
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function ReleaseReview() {
  const interactive = useSyncExternalStore(subscribeToClient, () => true, () => false);
  const [requestText, setRequestText] = useState("");
  const [approvedPin, setApprovedPin] = useState("");
  const [limit, setLimit] = useState(25);
  const [loaded, setLoaded] = useState<{ submission: Submission; review: Review } | null>(null);
  const [selected, setSelected] = useState<Cell | null>(null);
  const [showRequest, setShowRequest] = useState(true);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function load(submission: Submission, offset: number, filter: ReviewFilter, comparisonFingerprint?: string) {
    setPending(true);
    setError(null);
    try {
      const review = await readPage(submission, offset, filter);
      if (comparisonFingerprint && review.comparison_fingerprint !== comparisonFingerprint) {
        throw new Error("The comparison changed between pages. Submit the release request again.");
      }
      setLoaded({ submission, review });
      setSelected(null);
      setShowRequest(false);
    } catch (failure) {
      setError(failure instanceof TypeError || !(failure instanceof Error)
        ? "The review connection failed. Try again." : failure.message);
    } finally {
      setPending(false);
    }
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending) return;
    setLoaded(null);
    setSelected(null);
    try {
      const planFingerprint = approvedPin.trim();
      if (!pin.test(planFingerprint)) throw new Error("Enter the approved 64-character plan fingerprint.");
      await load({ request: readRequest(requestText), planFingerprint, limit }, 0, "all");
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "The release request is invalid.");
    }
  }

  const review = loaded?.review;
  const cells = review?.cells ?? [];
  const filter = review?.filter ?? "all";
  const matchedCells = review?.matched_cells ?? review?.total_cells;
  const activeCell = selected ?? cells.find(cell => cell.transition === "regression") ?? cells[0] ?? null;

  return (
    <div className="grid min-w-0 gap-6">
      {loaded && (
        <div>
          <button type="button" aria-controls="release-review-request" aria-expanded={showRequest}
            className={buttonClass} disabled={pending} onClick={() => setShowRequest(shown => !shown)}>
            {showRequest ? "Hide release request" : "Edit release request"}
          </button>
        </div>
      )}
      <form id="release-review-request" hidden={!showRequest} onSubmit={submit} className="rounded-md border border-border bg-panel p-4 sm:p-5">
        <fieldset disabled={!interactive || pending} onChange={() => { setLoaded(null); setSelected(null); setError(null); }}
          className="grid min-w-0 gap-4">
          <div className="grid gap-1.5">
            <label htmlFor="release-request" className="text-sm font-medium">Release request JSON</label>
            <textarea id="release-request" aria-describedby="release-request-help"
              rows={5} required value={requestText} onChange={event => setRequestText(event.target.value)}
              className={`${fieldClass} w-full resize-y font-mono text-xs`} spellCheck={false} />
            <p id="release-request-help" className="text-xs text-muted-foreground">Paste the request used to compare two saved native runs.</p>
          </div>
          <div className="grid min-w-0 gap-4 sm:grid-cols-[minmax(0,1fr)_auto_auto] sm:items-end">
            <div className="grid gap-1.5">
              <label htmlFor="approved-plan" className="text-sm font-medium">Approved plan fingerprint</label>
              <input id="approved-plan" value={approvedPin} onChange={event => setApprovedPin(event.target.value)}
                className={`${fieldClass} w-full font-mono text-xs`} autoComplete="off" spellCheck={false} required />
            </div>
            <div className="grid gap-1.5">
              <label htmlFor="review-limit" className="text-sm font-medium">Cells per page</label>
              <select id="review-limit" value={limit} onChange={event => setLimit(Number(event.target.value))} className={`${fieldClass} w-full`}>
                {[5, 25, 100].map(size => <option key={size} value={size}>{size}</option>)}
              </select>
            </div>
            <button type="submit" className="min-h-9 rounded-md bg-foreground px-4 text-sm font-medium text-background disabled:opacity-50">Review comparison</button>
          </div>
        </fieldset>
      </form>
      {pending && <p role="status" className="text-sm text-muted-foreground">Loading evaluator verdicts…</p>}
      {error && <p role="alert" className="rounded-md border border-danger/30 bg-panel p-3 text-sm text-danger">{error}</p>}
      {review && loaded && (
        <section aria-labelledby="matrix-heading" aria-busy={pending} className="grid min-w-0 gap-4">
          <div>
            <h2 id="matrix-heading" className="text-lg font-semibold">Evaluator verdicts</h2>
            <p className={review.decision === "pass" ? "text-sm font-medium text-emerald-700 dark:text-emerald-300" : "text-sm font-medium text-danger"}>
              {review.decision === "pass" ? "Release passed" : "Release blocked"}
            </p>
          </div>
          <div className="grid grid-cols-2 gap-2 md:grid-cols-4">
            <Stat label="Evaluator cells" value={review.total_cells} />
            <Stat label="Regressions" value={review.counts.regression} />
            <Stat label="Critical regressions" value={review.counts.critical_regressions} />
            <Stat label="Improvements" value={review.counts.improvement} />
          </div>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-2">
              <label htmlFor="verdict-filter" className="text-sm font-medium">Show</label>
              <select id="verdict-filter" value={filter} disabled={pending} className={fieldClass}
                onChange={event => load(loaded.submission, 0, event.target.value as ReviewFilter, review.comparison_fingerprint)}>
                <option value="all">All verdicts</option>
                <option value="regressions">Regressions</option>
                <option value="critical_regressions">Critical regressions</option>
              </select>
            </div>
            <p className="text-sm tabular-nums text-muted-foreground" role="status">
              {cells.length ? `Cells ${review.offset + 1}–${review.offset + cells.length} of ${matchedCells}` : "No matching verdicts"}
            </p>
          </div>
          {cells.length ? <EvaluatorMatrix cells={cells} selected={activeCell} select={setSelected} /> : (
            <p className="rounded-md border border-dashed border-border bg-panel p-4 text-sm text-muted-foreground">
              {filter === "critical_regressions" ? "No critical regressions in this comparison."
                : filter === "regressions" ? "No regressions in this comparison." : "No evaluator verdicts were returned."}
            </p>
          )}
          {activeCell && <section aria-label="Selected verdict" className="grid gap-3 rounded-md border border-border bg-panel p-4">
            <p className="break-words text-sm font-medium">{activeCell.row_id} · {activeCell.evaluator}</p>
            <dl className="grid grid-cols-2 gap-3">
              <VerdictDetail label="Baseline" value={activeCell.baseline} />
              <VerdictDetail label="Candidate" value={activeCell.candidate} />
            </dl>
          </section>}
          {(review.offset > 0 || review.next_offset !== null) && (
            <nav aria-label="Evaluator matrix pages" className="flex flex-wrap gap-2">
              <button type="button" className={buttonClass} disabled={pending || review.offset === 0}
                onClick={() => load(loaded.submission, Math.max(0, review.offset - review.limit), filter, review.comparison_fingerprint)}>Previous page</button>
              <button type="button" className={buttonClass} disabled={pending || review.next_offset === null}
                onClick={() => { if (review.next_offset !== null) void load(loaded.submission, review.next_offset, filter, review.comparison_fingerprint); }}>Next page</button>
            </nav>
          )}
          <details className="rounded-md border border-border bg-panel p-4">
            <summary className="cursor-pointer text-sm font-medium">Evidence fingerprints</summary>
            <dl className="mt-3 grid gap-2 text-xs">
              {Object.entries({ Plan: review.plan_fingerprint, Comparison: review.comparison_fingerprint, Page: review.fingerprint }).map(([label, value]) => (
                <div key={label}><dt className="text-muted-foreground">{label}</dt><dd className="break-all font-mono">{value}</dd></div>
              ))}
            </dl>
          </details>
        </section>
      )}
    </div>
  );
}
