import Link from "next/link";
import { isEngineRunId } from "@open-evals/core";
import { EmptyState, LinkButton, PageHeader, StateGate } from "../../components";
import { loadWorkspaceSystemStudyHistory } from "@/lib/system-study-review";

const path = "/evals/system-studies";
const utc = new Intl.DateTimeFormat("en", { timeZone: "UTC", dateStyle: "medium", timeStyle: "short" });

export default async function SystemStudiesPage({ searchParams }: {
  searchParams: Promise<{ before?: string | string[] }>;
}) {
  const { before } = await searchParams;
  const heading = <PageHeader title="System studies" actions={<LinkButton href="/evals">Back to Evals</LinkButton>} />;
  if (before !== undefined && !isEngineRunId(before)) {
    return <div className="grid gap-5">{heading}<EmptyState title="Invalid page cursor"
      action={<LinkButton href={path}>First page</LinkButton>} /></div>;
  }
  const state = await loadWorkspaceSystemStudyHistory(before);
  return (
    <div className="grid min-w-0 gap-5">
      {heading}
      {state.status === "unreadable" ? <EmptyState title="System studies could not be read" /> : (
        <StateGate state={state} accessDeniedTitle="System studies unavailable"
          accessDeniedBody="A workspace session with evaluation read access is required.">
          {({ data }) => (
            <>
              {data.studies.length ? (
                <ol aria-label="Saved system studies" className="grid min-w-0 divide-y divide-border border border-border bg-panel">
                  {data.studies.map(study => (
                    <li key={study.studyId} className="grid min-w-0 gap-2 p-4 sm:grid-cols-[minmax(0,1fr)_auto]">
                      <div className="min-w-0">
                        <h2 className="break-all font-medium"><Link href={`${path}/${study.studyId}`} className="underline underline-offset-2">{study.systemId}</Link></h2>
                        <p className="mt-1 break-all font-mono text-xs text-muted-foreground">{study.studyId}</p>
                        <p className="mt-1 break-all text-sm text-muted-foreground">Dataset {study.datasetVersionId}</p>
                      </div>
                      <div className="text-sm sm:text-right">
                        <p className={study.decision === "pass" ? "font-semibold text-emerald-700 dark:text-emerald-300" : "font-semibold text-danger"}>
                          {study.decision === "pass" ? "Passed" : "Failed"}
                        </p>
                        <time className="text-muted-foreground" dateTime={study.createdAt}>{utc.format(new Date(study.createdAt))} UTC</time>
                      </div>
                    </li>
                  ))}
                </ol>
              ) : <EmptyState title={before ? "No studies on this page" : "No saved system studies"}
                body={before ? undefined : "Finalize or import a paired study to review its release results here."} />}
              {(before || data.nextBefore) && (
                <nav aria-label="System study pages" className="flex flex-wrap gap-2">
                  {before && <LinkButton href={path}>First page</LinkButton>}
                  {data.nextBefore && <LinkButton href={`${path}?before=${data.nextBefore}`}>Older studies</LinkButton>}
                </nav>
              )}
            </>
          )}
        </StateGate>
      )}
    </div>
  );
}
