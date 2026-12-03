import { notFound, redirect } from "next/navigation";
import {
  acknowledgeWorkspaceReleaseAlert, getReleaseAlertBinding, parseAlertCursor, readWorkspaceReleaseAlerts,
} from "@/lib/release-alerts";
import { LinkButton, PageHeader } from "../../components";
import { AcknowledgeButton } from "./acknowledge-button";

const path = "/evals/release-alerts";
const timestamp = new Intl.DateTimeFormat("en", {
  timeZone: "UTC", dateStyle: "medium", timeStyle: "short",
});

function pageHref(after: number, failed = false) {
  const query = new URLSearchParams();
  if (after) query.set("after", String(after));
  if (failed) query.set("ack", "unconfirmed");
  return query.size ? `${path}?${query}` : path;
}

async function acknowledge(form: FormData) {
  "use server";
  const binding = await getReleaseAlertBinding();
  if (!binding) notFound();
  let after = 0;
  let failed = false;
  try {
    after = parseAlertCursor(form.get("after"));
    await acknowledgeWorkspaceReleaseAlert(binding, form);
  } catch {
    failed = true;
  }
  redirect(pageHref(after, failed));
}

function UtcTime({ value }: { value: number }) {
  return <time dateTime={new Date(value).toISOString()}>{timestamp.format(value)} UTC</time>;
}

type Alert = Awaited<ReturnType<typeof readWorkspaceReleaseAlerts>>["alerts"][number];

function AlertEntry({ alert, after }: { alert: Alert; after: number }) {
  const status = alert.acknowledgment ? "Acknowledged" : "Needs acknowledgment";
  return (
    <li className="grid min-w-0 gap-4 rounded-md border border-border bg-panel p-4 sm:p-5">
      <div className="flex flex-wrap items-baseline justify-between gap-3">
        <div className="min-w-0">
          <h2 className="text-base font-semibold">{alert.label}</h2>
          <p className="mt-1 break-words text-sm text-muted-foreground">{alert.releaseId}</p>
        </div>
        <p className="rounded-md border border-border px-2 py-1 text-sm">
          {alert.severity === "critical" ? "Critical" : "High"} · {status}
        </p>
      </div>
      <dl className="grid min-w-0 gap-x-5 gap-y-3 text-sm sm:grid-cols-3">
        <div><dt className="text-muted-foreground">Observed</dt><dd><UtcTime value={alert.observedAt} /></dd></div>
        <div className="min-w-0"><dt className="text-muted-foreground">Route</dt><dd className="break-words">{alert.route}</dd></div>
        <div><dt className="text-muted-foreground">Consecutive observations</dt><dd>{alert.consecutive}</dd></div>
        {alert.metrics && (
          <>
            <div><dt className="text-muted-foreground">Score change</dt><dd>{alert.metrics.scoreDelta} points</dd></div>
            <div><dt className="text-muted-foreground">Critical regressions</dt><dd>{alert.metrics.criticalRegressions}</dd></div>
          </>
        )}
      </dl>
      <details className="min-w-0 border-t border-border pt-3">
        <summary className="cursor-pointer text-sm font-medium">Evidence references</summary>
        <dl className="mt-3 grid min-w-0 gap-2 text-xs">
          <div><dt className="text-muted-foreground">Observation</dt><dd className="font-mono">{alert.sequence}</dd></div>
          <div><dt className="text-muted-foreground">Release plan fingerprint</dt><dd className="break-all font-mono">{alert.planFingerprint}</dd></div>
          <div><dt className="text-muted-foreground">Release report fingerprint</dt><dd className="break-all font-mono">{alert.reportFingerprint}</dd></div>
          {alert.targetRef && <div><dt className="text-muted-foreground">Target fingerprint</dt><dd className="break-all font-mono">{alert.targetRef}</dd></div>}
          {alert.acknowledgment && <div><dt className="text-muted-foreground">Acknowledgment fingerprint</dt><dd className="break-all font-mono">{alert.acknowledgment.fingerprint}</dd></div>}
        </dl>
      </details>
      {alert.acknowledgment ? (
        <p className="break-words text-sm text-muted-foreground">
          Acknowledged by {alert.acknowledgment.operatorId} on <UtcTime value={alert.acknowledgment.acknowledgedAt} />
        </p>
      ) : (
        <form action={acknowledge}>
          <input type="hidden" name="after" value={after} />
          <input type="hidden" name="sequence" value={alert.sequence} />
          <input type="hidden" name="entryFingerprint" value={alert.entryFingerprint} />
          <input type="hidden" name="idempotencyKey" value={alert.idempotencyKey} />
          <AcknowledgeButton release={alert.releaseId} />
        </form>
      )}
    </li>
  );
}

export default async function ReleaseAlertsPage({ searchParams }: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const binding = await getReleaseAlertBinding();
  if (!binding) notFound();
  const query = await searchParams;
  const heading = <PageHeader title="Release alerts" actions={<LinkButton href="/evals">Back to Evals</LinkButton>} />;
  let after: number;
  try {
    after = parseAlertCursor(query.after);
  } catch {
    return (
      <div className="grid gap-5">{heading}<p role="alert">This page cursor is invalid.</p>
        <div><LinkButton href={path}>First page</LinkButton></div>
      </div>
    );
  }
  const page = await readWorkspaceReleaseAlerts(binding, after).catch(() => null);
  return (
    <div className="grid min-w-0 gap-5">
      {heading}
      {query.ack === "unconfirmed" && <p role="alert" className="rounded-md border border-border bg-panel p-4 text-sm">
        The acknowledgment could not be confirmed. Check the alert status before retrying.
      </p>}
      {page ? (
        <>
          <p className="break-words text-sm text-muted-foreground">Alert scope <span className="font-medium text-foreground">{page.scope}</span></p>
          {page.alerts.length ? (
            <ol aria-label="Routed release alerts" className="grid min-w-0 gap-3">
              {page.alerts.map(alert => <AlertEntry key={alert.idempotencyKey} alert={alert} after={after} />)}
            </ol>
          ) : <p className="rounded-md border border-dashed border-border bg-panel p-4 text-sm text-muted-foreground">No routed alerts on this page.</p>}
        </>
      ) : <p role="alert" className="rounded-md border border-border bg-panel p-4 text-sm">Release alerts are unavailable.</p>}
      {(after > 0 || page?.next !== undefined) && (
        <nav aria-label="Release alert pages" className="flex flex-wrap gap-2">
          {after > 0 && <LinkButton href={path}>First page</LinkButton>}
          {page?.next !== undefined && <LinkButton href={pageHref(page.next)}>Next page</LinkButton>}
        </nav>
      )}
    </div>
  );
}
