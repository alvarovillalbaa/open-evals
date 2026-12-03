# Route source changes to evaluations

Use a change-impact report to choose the target evaluations, judge
calibrations and static checks for an approved change list. The input
contains repository-relative paths and the workspace's routing policy.

```json
{
  "schema": "open-evals-change-impact-request-v1",
  "changed_paths": [
    "agents/support/reply.py",
    "judges/support.md",
    ".github/workflows/ci.yml"
  ],
  "policy": {
    "behavior": {"paths": [], "prefixes": ["agents/"]},
    "instrument": {"paths": [], "prefixes": ["judges/"]},
    "static": {"paths": [], "prefixes": [".github/workflows/"]},
    "model_routes": [
      {
        "match": {"paths": [], "prefixes": ["agents/support/"]},
        "targets": ["support"]
      }
    ],
    "calibration_routes": [
      {
        "match": {"paths": ["judges/support.md"], "prefixes": []},
        "targets": ["support-judge"]
      }
    ]
  }
}
```

List more specific model routes first. The first matching model rule
selects the evaluation targets. All matching calibration rules contribute
to judge calibration. Use trailing slashes for directory prefixes and
`paths` for exact files. File names retain leading dots. The static scope
records paths that require static validation.

Paths in the instrument scope require a calibration. Other declared
behavior paths require a model evaluation. The report blocks when either
requirement is unmet. A passing report records a
complete routing decision for the supplied policy and changed paths.
The selected evaluations and calibrations run through their usual
execution paths.

Python integrations use `summarize_change_impact` with a
`calibration_targets_for_path` resolver for each changed instrument path.
The summary blocks when any individual instrument path has no calibration
target and reports those paths in `unmapped_judge_instrument_paths`.
Calibrations selected for other paths do not resolve that gap.

Use `capture_change_impact` with the same resolvers to freeze their
target assignments in a portable impact report. Keep its request
fingerprint for replay and use the report to [check the required release
evidence](release-comparison.md#check-the-release-evidence-required-by-a-change).

```sh
open-evals engine change-impact-project request.json --out impact.json
```

The command writes an impact report and exits 3 when routing blocks.
Keep its `request_fingerprint` with the independently reviewed request.
To verify, send `{record, expected_request_fingerprint}` to
`open-evals engine change-impact-verify`. Verification replays the supplied
change list against the retained policy and checks the entire report.

The self-hosted engine accepts the same JSON at
`POST /v1/change-impact/project` and `POST /v1/change-impact/verify`
with the worker bearer token. HTTP 200 includes a completed blocked
report. A request can list up to 8,192 changed paths. The project payload
limit is 1 MiB and the verification payload limit is 4 MiB.
[Verification evidence](results/2026/11-21/change-impact/verification.json)

## Route changes from reviewed baseline files

Set `policy.calibration_routes` to `[]` when the local baseline directory
supplies the routes.

```sh
open-evals engine change-impact-project request.json \
  --calibration-baselines ./calibration --out impact.json
```

Each `<target_slug>.json` carries `schema_version` set to
`eval-judge-calibration-baseline-v1`, a matching `target_slug`, and an
`instrument_paths` array of repository-relative paths. Multiple baselines can
cover the same file. The CLI rejects invalid baseline files when it resolves
changed instrument paths. An instrument path with no matching baseline still
blocks the report.

The report freezes the matched paths and target slugs in
`request.policy.calibration_routes`. Replay that request or verify the report
through `/v1/change-impact` with the usual request fingerprint. The report
contains routing evidence. Baseline scores, review text and local file locations
stay in the source checkout.

Python callers can resolve the matches with
`open_evals_engine.calibration.baselines.baseline_targets_for_paths` and supply
them to `summarize_change_impact` or `capture_change_impact`. The same module
reads the existing baseline schema and preserves its 24-character fingerprint.
[Baseline routing verification](results/2026/11-21/calibration-baseline-impact/verification.json)

### Pin the reviewed baseline files

Use `open-evals-change-impact-request-v2` with
`"calibration_baseline_pins": {}` and an empty
`policy.calibration_routes` when projecting from local baseline files.
The report retains the SHA-256 of the exact bytes of every selected
baseline. Review and retain the request fingerprint before reserving runs.

```sh
open-evals engine change-impact-project request.json \
  --calibration-baselines ./calibration --out impact.json
open-evals engine change-impact-verify verification.json \
  --calibration-baselines ./calibration
```

The verification input contains the original `record` and the independently
retained `expected_request_fingerprint`. Run the second command from the
checkout that will supply the baseline files. It verifies the routes and
hashes again, rejects a changed, missing or newly selected baseline, and
returns `calibration_baselines_verified: true` on successful verification.
A blocked impact report still has `decision: "fail"` after verification.

The self-hosted API can replay a captured report from its retained request
and hashes. The local CLI check verifies the files themselves. The API
accepts no local file path, and the portable record contains no reviewer
text or baseline data. Existing v1 reports keep their replay format.
[Baseline pin verification](results/2026/11-22/change-impact-baseline-pins/verification.json)

## Route changes within a shared source file

A repository adapter can call `targets_from_keyed_diff` when a file
contains several named target blocks. It supplies the Git patch for the
change, a reader for the corresponding new source, a block-header pattern,
and a map from block names to evaluation targets.

A unified hunk has separate old and new line counts. A deletion advances
only the old count. A context line advances both, and an addition advances
the new count and supplies a line number to match against the new source.
For example, replacing deleted text on line 2 immediately above the second
block's header on line 3 still changes the first block. A deleted line
beginning with `--` appears as `---` in the patch. Its first character is
the deletion marker, and the remaining two belong to the source text.
The hunk counts tell the router when file headers can begin again.

The reader is called only when the named file has added lines in a complete
patch. A deletion-only or truncated patch yields no keyed targets. The
adapter can then apply its file-level routing rule.
[Git and adapter verification](../../lab/docs/results/2026/11-21/open-evals-keyed-diff-routing.md)
