"use client";

import { useRef, useState, useSyncExternalStore, type FormEvent } from "react";
import { Stat } from "../../components";
import {
  caseKey, inspectCase, openReview, readPacket, saveReview,
  type CaseEvidence, type Comparison, type Disposition, type Packet, type PairedCase, type ReviewReceipt,
} from "./model";

const fieldClass = "min-w-0 w-full rounded-md border border-border bg-background px-3 py-2 text-sm";
const buttonClass = "min-h-10 rounded-md border border-border px-3 text-sm font-medium hover:bg-muted disabled:opacity-50";
const subscribeToClient = () => () => {};
const resultLabel = (value: boolean | null) => value === null ? "Unavailable" : value ? "Pass" : "Fail";
type Loaded = { packet: Packet; view: Comparison; selected: PairedCase; evidence: CaseEvidence | null };
type Submission = { id: string; disposition: Disposition; rationale: string };

function SuiteSummary({ view }: { view: Comparison }) {
  return (
    <div className="grid min-w-0 gap-3">
      <div className="grid gap-2 sm:grid-cols-3">
        <Stat label="Original verdict" value={view.decision === "pass" ? "Pass" : "Fail"} tone={view.decision === "pass" ? "good" : "bad"} />
        <Stat label="Paired cases" value={view.cases.length} />
        <Stat label="Need attention" value={view.cases.filter(item => item.attention).length} />
      </div>
      {view.reasons.length > 0 && <ul aria-label="Reasons for the original verdict" className="list-disc space-y-1 break-words pl-5 text-sm text-muted-foreground">
        {view.reasons.map(reason => <li key={reason}>{reason.replaceAll("_", " ")}</li>)}
      </ul>}
      <p className="break-all text-xs text-muted-foreground">Comparison fingerprint <code>{view.fingerprint}</code></p>
    </div>
  );
}

function EvidenceArm({ side, result, detail, harbor }: { side: string; result: boolean | null; detail: Record<string, unknown>; harbor: boolean }) {
  const sections = harbor
    ? [["Trial results", "trials"], ["Task", "task"], ["Reward rule", "rewardRule"], ["Agent", "agent"]]
    : [["Check results", "evaluation"], ["Inputs", "input"], ["Outputs", "outputs"], ["Check definitions and rubrics", "checkDefinitions"], ["Judge observations", "judgments"], ["Agent binding", "binding"]];
  return (
    <article aria-label={side} className="grid min-w-0 content-start gap-3 rounded-md border border-border bg-panel p-4">
      <div className="flex flex-wrap items-baseline justify-between gap-2"><h3 className="font-semibold">{side}</h3><span className="text-sm font-medium">{resultLabel(result)}</span></div>
      {sections.map(([label, key], index) => <details key={key} open={index === 0} className="min-w-0 border-t border-border pt-3">
        <summary className="cursor-pointer text-sm font-medium">{label}</summary>
        <pre className="mt-2 max-h-80 overflow-auto whitespace-pre-wrap break-all rounded bg-muted p-3 text-xs" tabIndex={0} aria-label={`${side} ${label.toLowerCase()}`}>
          {JSON.stringify(detail[key], null, 2)}
        </pre>
      </details>)}
      <p className="break-all text-xs text-muted-foreground">{harbor ? "Source fingerprint" : "Artifact fingerprint"} <code>{String(detail[harbor ? "sourceFingerprint" : "artifactFingerprint"])}</code></p>
    </article>
  );
}

export function SuiteReview({ canWrite }: { canWrite: boolean }) {
  const interactive = useSyncExternalStore(subscribeToClient, () => true, () => false);
  const inFlight = useRef(false);
  const [pending, setPending] = useState("");
  const [error, setError] = useState("");
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [receipt, setReceipt] = useState<ReviewReceipt | null>(null);
  const [submitted, setSubmitted] = useState<Submission | null>(null);
  const [saved, setSaved] = useState(false);
  const disabled = !interactive || Boolean(pending);

  function perform(message: string, operation: () => Promise<void>) {
    if (inFlight.current) return;
    inFlight.current = true;
    setPending(message);
    setError("");
    void operation().catch(error => setError(error instanceof TypeError || (error instanceof Error && error.name === "TimeoutError")
      ? "The review connection was interrupted. Try again."
      : error instanceof Error ? error.message : "Unable to review this comparison."))
      .finally(() => { inFlight.current = false; setPending(""); });
  }

  function load(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    perform("Verifying comparison…", async () => {
      const { packet, view } = await readPacket(form);
      const selected = view.cases.find(item => item.attention) ?? view.cases[0];
      const evidence = await inspectCase(packet, selected.selection);
      setLoaded({ packet, view, selected, evidence });
      setReceipt(null);
      setSubmitted(null);
      setSaved(false);
    });
  }

  function select(key: string) {
    if (!loaded || inFlight.current) return;
    const selected = loaded.view.cases.find(item => caseKey(item.selection) === key);
    if (selected) setLoaded({ ...loaded, selected, evidence: null });
  }

  function inspect() {
    if (!loaded) return;
    perform("Verifying case…", async () => setLoaded({ ...loaded, evidence: await inspectCase(loaded.packet, loaded.selected.selection) }));
  }

  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!loaded || !canWrite || saved) return;
    const form = new FormData(event.currentTarget);
    perform("Saving review…", async () => {
      const disposition = form.get("disposition");
      const rationale = String(form.get("rationale") ?? "").trim();
      let submission = submitted;
      if (!submission) {
        if (disposition !== "accept" && disposition !== "reject" && disposition !== "investigate") throw new Error("Choose a disposition.");
        if (!rationale || rationale.includes("\0") || new TextEncoder().encode(rationale).byteLength > 4096) {
          throw new Error("Enter a rationale of up to 4,096 UTF-8 bytes.");
        }
        submission = { id: crypto.randomUUID(), disposition, rationale };
        setSubmitted(submission);
      }
      const result = await saveReview(loaded.packet, submission.id, submission.disposition, submission.rationale);
      setReceipt(result);
      setSaved(true);
    });
  }

  function reopen(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const reviewId = String(new FormData(event.currentTarget).get("reviewId") ?? "").trim();
    perform("Opening saved review…", async () => setReceipt(await openReview(reviewId)));
  }

  return (
    <div className="grid min-w-0 gap-6">
      <form onSubmit={load} className="rounded-md border border-border bg-panel p-4">
        <fieldset disabled={disabled} className="grid min-w-0 gap-3 sm:grid-cols-2">
          <legend className="mb-2 font-semibold">Open a comparison</legend>
          <label className="grid min-w-0 gap-1 text-sm">Comparison request <input className={fieldClass} type="file" name="comparison" accept=".json,application/json" required /></label>
          <label className="grid min-w-0 gap-1 text-sm">Comparison report <input className={fieldClass} type="file" name="report" accept=".json,application/json" required /></label>
          <label className="grid min-w-0 gap-1 text-sm sm:col-span-2">Retained report fingerprint
            <input className={`${fieldClass} font-mono`} name="fingerprint" required pattern="[0-9a-f]{64}" maxLength={64} spellCheck={false} autoComplete="off" />
          </label>
          <button className={`${buttonClass} w-fit`} type="submit">Verify comparison</button>
        </fieldset>
      </form>
      <div aria-live="polite" className="text-sm">{pending}</div>
      {error && <p role="alert" className="break-words text-sm text-danger">{error}</p>}
      {loaded && <section aria-label="Verified comparison" className="grid min-w-0 gap-5">
        <SuiteSummary view={loaded.view} />
        <div className="flex min-w-0 flex-wrap items-end gap-3">
          <label className="grid min-w-0 flex-1 gap-1 text-sm">Paired case
            <select className={fieldClass} disabled={disabled} value={caseKey(loaded.selected.selection)} onChange={event => select(event.target.value)}>
              {[true, false].map(attention => {
                const cases = loaded.view.cases.filter(item => item.attention === attention);
                return cases.length > 0 && <optgroup key={String(attention)} label={attention ? "Needs attention" : "Other cases"}>
                  {cases.map(({ selection, baseline, candidate }) => <option key={caseKey(selection)} value={caseKey(selection)}>
                    {selection.caseId} · {selection.datasetId} · {selection.systemId} · {resultLabel(baseline)} → {resultLabel(candidate)}
                  </option>)}
                </optgroup>;
              })}
            </select>
          </label>
          <button className={buttonClass} type="button" disabled={disabled} onClick={inspect}>Inspect case</button>
        </div>
        {loaded.evidence && <div className="grid min-w-0 gap-3 md:grid-cols-2">
          <EvidenceArm side="Baseline" result={loaded.selected.baseline} detail={loaded.evidence.baseline} harbor={loaded.selected.selection.kind === "harbor"} />
          <EvidenceArm side="Candidate" result={loaded.selected.candidate} detail={loaded.evidence.candidate} harbor={loaded.selected.selection.kind === "harbor"} />
          <p className="break-all text-xs text-muted-foreground md:col-span-2">Case fingerprint <code>{loaded.evidence.fingerprint}</code></p>
        </div>}
        {canWrite && !saved && <form key={loaded.view.fingerprint} onSubmit={save} className="rounded-md border border-border bg-panel p-4">
          <fieldset disabled={disabled} className="grid min-w-0 gap-3">
            <legend className="mb-2 font-semibold">Record review</legend>
            <label className="grid max-w-xs gap-1 text-sm">Disposition
              <select className={fieldClass} name="disposition" defaultValue="investigate" disabled={submitted !== null}>
                <option value="investigate">Investigate</option><option value="accept">Accept</option><option value="reject">Reject</option>
              </select>
            </label>
            <label className="grid gap-1 text-sm">Rationale
              <textarea name="rationale" className={fieldClass} rows={3} required maxLength={4096} disabled={submitted !== null} />
            </label>
            {submitted && <p className="break-all text-xs text-muted-foreground">Review ID <code>{submitted.id}</code></p>}
            <button type="submit" className={`${buttonClass} w-fit`}>{submitted ? "Retry same review" : "Save review"}</button>
          </fieldset>
        </form>}
      </section>}
      <form onSubmit={reopen} className="rounded-md border border-border bg-panel p-4">
        <fieldset disabled={disabled} className="flex min-w-0 flex-wrap items-end gap-3">
          <legend className="mb-2 font-semibold">Reopen a saved review</legend>
          <label className="grid min-w-0 flex-1 gap-1 text-sm">Saved review ID <input className={fieldClass} name="reviewId" required maxLength={36} spellCheck={false} /></label>
          <button type="submit" className={buttonClass}>Open review</button>
        </fieldset>
      </form>
      {receipt && <section aria-label="Saved review" className="grid min-w-0 gap-3 rounded-md border border-border bg-panel p-4">
        <h2 className="font-semibold">Saved review</h2>
        <p className="capitalize font-medium">{receipt.disposition}</p>
        <p className="whitespace-pre-wrap break-words text-sm">{receipt.rationale}</p>
        <p className="break-all text-xs text-muted-foreground">Review ID <code>{receipt.reviewId}</code></p>
        <p className="break-all text-xs text-muted-foreground">Review fingerprint <code>{receipt.fingerprint}</code></p>
        <SuiteSummary view={receipt.comparison} />
      </section>}
    </div>
  );
}
