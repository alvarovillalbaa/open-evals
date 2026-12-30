# Open Evals Engine

Run deterministic evaluations and compare paired decisions with Python 3.12 or later. The core uses the standard library. The source checks below require neither provider credentials nor a running application.

From this directory, execute a deterministic example and the package checks.

```sh
PYTHONPATH=src python3.12 -B -S -m open_evals_engine run examples/deterministic-plan.json
PYTHONPATH=src:tests python3.12 -B -S -m unittest discover -s tests
```

[Example plans](examples/) cover literal matches, retrieval and temporal bounds. Use the same ordered row IDs and pinned evidence in both arms of a comparison. Reserve independent calibration and test families. A passing agreement check covers the supplied labels only. Model quality, human agreement and permission to train need separate evidence.

For reproducible source identity, sort all Python files under `src/open_evals_engine` by path. For each file write its lowercase SHA-256 digest, two spaces, its path relative to this directory using forward slashes, and one LF. Take SHA-256 of the concatenated UTF-8 bytes. The initial reference snapshot is `dfe12903e396e42340a4f3c799a3643386ebbf487d0eb81224e65acfa7179fda`.

The portable test modules here use this package and its own fixtures. Cross-application CLI, historical research archives and provider parity exercises have separate inputs and are outside the package checks. External providers, job execution, remote targets and alert delivery require explicit configuration.
