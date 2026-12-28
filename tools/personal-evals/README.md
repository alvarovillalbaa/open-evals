# Portable personal evaluations

Use Python 3.12 or newer on macOS or Linux. The CLI uses the standard library,
plus Git for explicitly selected committed files. Run these commands from
`tools/personal-evals/`. The repository root shortcut `pnpm evals:personal`
also resolves relative paths inside this directory.

Snapshots need Git with `git --no-lazy-fetch` and
`git rev-parse --output-object-format=storage`. If a snapshot returns
`repository_git_upgrade_required`, upgrade the Git executable on your PATH.
The CLI keeps lazy fetching disabled for these offline reads.

```sh
python3 scripts/check.py
python3 -B -m unittest discover -s tests/unit -t .
python3 -m personal_evals --help
python3 -m personal_evals validate examples/suite.json
mkdir -p artifacts
python3 -m personal_evals bundle examples/suite.json --out artifacts/demo
python3 -m personal_evals verify artifacts/demo
```

The example is an authored format fixture. Its one task cannot meet the
declared minimum of ten pairs. Use selected, authorized inputs in a private
location for real comparisons. Outputs refuse overwrites.

1. For repository-derived tasks, use `snapshot` for explicit committed paths,
   then `generation-request`, `generation-import` and owner acceptance of
   the reviewed draft. No generation request is sent by these commands.
2. Freeze task IDs, grader versions, file hashes, split, policy and decision
   thresholds in the bundle. Prepare separate `plan` outputs for the baseline
   and candidate using the same agent version and attempt count.
3. `command` renders the proposed Harbor invocation. Execution requires
   independent approval and the [pinned Harbor profile](https://github.com/alvarovillalbaa/my-evals/tree/82d43d2c61941299d6d5e94a0442cce64e5f333f/docs/references/harbor.md).
   Use `import` for each corresponding job and `compare` for the pair.
   Incomplete or mismatched evidence cannot justify a model switch.
4. `delivery-plan` and `delivery-verify` work offline. Publication is a
   separate explicit operation requiring sharing approval, an accepted bundle,
   a verified destination and its durable journal. Never repeat an uncertain
   branch or PR write.

See the [original CLI examples](https://github.com/alvarovillalbaa/my-evals/tree/82d43d2c61941299d6d5e94a0442cce64e5f333f/README.md),
[artifact format](https://github.com/alvarovillalbaa/my-evals/tree/82d43d2c61941299d6d5e94a0442cce64e5f333f/docs/references/formats.md),
[license](LICENSE) and [migration guide](../../docs/local-evals.md).
