# Local Evals migration

These tools run from an open-evals checkout. The root commands expose the local
runners without changing the product navigation, managed Harbor contracts,
workspace access, or default development and CI commands. Each link pins the
source version used for migration. Historical verification belongs to those
revisions.

| Source | Destination | Offline verification from the repository root |
| --- | --- | --- |
| [computer-use-qa](https://github.com/alvarovillalbaa/computer-use-qa/tree/611a0c303ec7eeeffadb9a22c89500165282fa6a) | [Browser QA](../tools/browser-qa/README.md) | `pnpm test:browser-qa` |
| [realtime-qa](https://github.com/alvarovillalbaa/realtime-qa/tree/e081341eaf80ba35f706c973457d6678be4f6aac) | [Phone QA](../tools/phone-qa/README.md) | `pnpm test:phone-qa` after installing its locked dependencies |
| [my-evals](https://github.com/alvarovillalbaa/my-evals/tree/82d43d2c61941299d6d5e94a0442cce64e5f333f) | [Personal Evals](../tools/personal-evals/README.md) | `python3 tools/personal-evals/scripts/check.py` for static checks, then `pnpm test:personal-evals` for offline unit tests |

Use Python 3.12 or newer and Git for Personal Evals. The unit tests use authored
tasks, disposable repositories and simulated transports. They do not execute
Harbor tasks or publish results. Live integration needs separate evidence.

## Cutover checklist

1. Stop the old servers. Inventory the selected suites and any call or delivery
   in progress in private storage. Keep an untouched backup with restricted
   permissions. Never commit suites, calls, traces, secrets, journals or dumps.
2. Before starting Phone QA, reconcile every pending call with the original
   provider account. A fresh checkout cannot see an older call hold. If there
   is any uncertainty, keep the hold and leave both phone runners stopped.
3. For an existing installation, move the chosen private state only after
   reviewing its scope. Browser QA reads `tools/browser-qa/data/suite.json`.
   Phone QA reads the entire `tools/phone-qa/data/` directory, including
   `call-hold.json`. Use a new destination, preserve permissions and verify
   file hashes and counts before switching. Never overwrite another suite.
   Personal Evals reads explicit paths. Verify each selected bundle and retain
   its original manifests, task IDs, policy, run plans and delivery journal.
4. Run the offline checks above. Check a representative browser journey on an
   approved local fixture. Verify phone consent rejection, replay grading and
   the unresolved-call hold with simulated transports. Compare the same
   accepted personal bundle and paired evidence against its original report.
   Run any live checks separately with destination, consent and cost approval.
5. Keep the sources available until the destination lands and the checks pass.
   To revert, stop the new tools, reconcile any operations since cutover and
   resume the original checkout with current verified state. Never restore an
   older journal or clear a hold to retry an ambiguous operation.

## Integration boundary

No automatic imports, external calls on installation, uploads or data migrations
are part of this change. Local runs do not appear in hosted Evals automatically.
For evidence delivery use the [SDK](trace-ingestion.md) with an approved project
and explicit redaction. Preserve stable identities and observed timestamps.
Never treat drafts, a cancelled run, missing evidence, an unconfirmed call or
a transport error as a successful evaluation.

Personal suites use a pinned external Harbor revision. Keep their comparison
workflow separate from [managed Harbor tasks](runbooks/harbor-tasks.md) until
task versions, file hashes, protocol and sample identities can be checked for
equivalence. The old repositories retain historical proposals, evidence, and
operator scripts for recorded or paid provider trials. The readback scoring
fixtures here run independently of the external live harness. Both QA tools
also include a `scripts/verify-native.mjs` Chromium fixture. For Phone QA,
point `QA_PLAYWRIGHT_MODULE` to an installed Playwright entry point.
