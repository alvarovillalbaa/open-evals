"""Export the Open Evals workers and CLI, optionally with a matching engine wheel."""

import argparse
import gzip
import hashlib
import io
import json
from pathlib import Path
import re
import subprocess
import sys
import tarfile


ROOT = Path(__file__).resolve().parents[1]
MAX_BYTES = 8 * 1024 * 1024
ENGINE_PROJECT = "python/open_evals_engine"
WHEEL_NAME = re.compile(r"open_evals_engine-[A-Za-z0-9.!+_-]+-py3-none-any\.whl")
EXECUTABLES = {"open-evals", "apps/cli/bin/open-evals.mjs"}
FILES = (
    "LICENSE",
    "apps/cli/bin/open-evals.mjs",
    "apps/cli/examples/retrieval-generation/plan.json",
    "apps/cli/examples/retrieval-generation/case.json",
    "apps/cli/src/cli-args.ts",
    "apps/cli/src/gym-probe.mjs",
    "apps/cli/src/judge-score-collect.mjs",
    "apps/cli/src/native-file-runs.mjs",
    "apps/cli/src/private-files.ts",
    "apps/cli/src/scenario/scenarios.json",
    "apps/cli/src/workers.mjs",
    "apps/cli/src/workspace-calibration-command.ts",
    "apps/cli/src/workspace-calibration.ts",
    "apps/cli/src/workspace-campaign-command.ts",
    "apps/cli/src/workspace-dataset-command.ts",
    "apps/cli/src/workspace-eval-command.ts",
    "apps/cli/src/workspace-eval.ts",
    "apps/cli/src/workspace-experiments.ts",
    "apps/cli/src/workspace-file-command.ts",
    "apps/cli/src/workspace-gym-command.ts",
    "apps/cli/src/workspace-harbor-run-command.ts",
    "apps/cli/src/workspace-improve-command.ts",
    "apps/cli/src/workspace-judge-fallback-command.ts",
    "apps/cli/src/workspace-login-command.ts",
    "apps/cli/src/workspace-optimize.ts",
    "apps/cli/src/workspace-release.ts",
    "apps/cli/src/workspace-release-evidence-command.ts",
    "apps/cli/src/workspace-session.ts",
    "apps/cli/src/workspace-suite-command.ts",
    "apps/cli/src/workspace-suite.ts",
    "apps/cli/src/workspace-system-command.ts",
    "packages/adapters/src/openai-agents.ts",
    "packages/adapters/src/openai-decisions.ts",
    "packages/adapters/src/system-judge-router.ts",
    "packages/core/src/auth.ts",
    "packages/core/src/decisions-rubric.ts",
    "packages/core/src/engine-request-timeout.ts",
    "packages/core/src/experiment.ts",
    "packages/core/src/hash.ts",
    "packages/core/src/harbor-execution.ts",
    "packages/core/src/scenario-run.ts",
    "packages/core/src/strict-json.ts",
    "packages/core/src/system-run.ts",
    "packages/core/src/system-span-inputs.ts",
    "packages/core/src/system-suite-batch.ts",
    "packages/core/src/workspace-campaign-grant.ts",
    "packages/core/src/workspace-engine-run.ts",
    "packages/core/src/workspace-gym-run.ts",
    "packages/core/src/workspace-gym-study.ts",
    "packages/core/src/workspace-harbor-comparison.ts",
    "packages/core/src/workspace-improvement-run.ts",
    "packages/core/src/workspace-improvement-study.ts",
    "packages/core/src/workspace-judge-fallback.ts",
    "packages/core/src/workspace-login.ts",
    "packages/core/src/workspace-release-evidence.ts",
    "packages/core/src/workspace-system-run.ts",
    "packages/core/src/workspace-system-study.ts",
    "packages/sdk/src/http-endpoint.ts",
    "python/open_evals_engine/README.md",
    "python/open_evals_engine/examples/deterministic-plan.json",
    "python/open_evals_engine/examples/gym_worker_probe.py",
    "python/open_evals_engine/examples/harbor_managed_job.py",
    "python/open_evals_engine/examples/harbor_setup_agents.py",
    "python/open_evals_engine/examples/harbor_task_catalog.py",
    "python/open_evals_engine/examples/literal-text-plan.json",
    "python/open_evals_engine/examples/retrieval-quality-plan.json",
    "python/open_evals_engine/pyproject.toml",
    "python/open_evals_optimizers/pyproject.toml",
    "python/open_evals_optimizers/uv.lock",
    "scripts/export-engine-wheel-context.py",
)
PATTERNS = (
    "apps/cli/examples/optimizer-probe/*.mjs",
    "apps/cli/examples/optimizer-probe/*.json",
    "apps/cli/examples/system-suite-probe/*.mjs",
    "apps/cli/examples/system-suite-probe/*.json",
    "apps/cli/src/scenario/*.mjs",
    "apps/cli/src/system/*.mjs",
    "packages/core/src/*.mjs",
    "python/open_evals_engine/src/open_evals_engine/**/*.py",
    "python/open_evals_optimizers/src/open_evals_optimizers/*.py",
)


def read_source(name: str, remaining: int) -> bytes:
    source = ROOT / name
    if (
        name in {"LICENSE", "python/open_evals_optimizers/uv.lock"}
        and not source.exists()
        and not source.is_symlink()
    ):
        # A sparse checkout can omit these tracked distribution inputs.
        args = ["git", "-C", str(ROOT)]
        listed = subprocess.run(
            [*args, "ls-files", "-t", "--", name], capture_output=True, check=True
        ).stdout
        if listed == f"S {name}\n".encode():
            content = subprocess.check_output([*args, "show", f":{name}"])
            if len(content) > remaining:
                raise ValueError("Worker sources exceed the archive size limit")
            return content
    if source.resolve() != source or not source.is_file():
        raise ValueError(f"Expected a regular source file at {name}")
    with source.open("rb") as handle:
        content = handle.read(remaining + 1)
    if len(content) > remaining:
        raise ValueError("Worker sources exceed the archive size limit")
    return content


def add_engine_release(members: dict[str, bytes], wheel: Path, remaining: int) -> None:
    if not WHEEL_NAME.fullmatch(wheel.name):
        raise ValueError("Expected an Open Evals engine wheel filename")
    # Use the same distribution contract as the engine CLI in a clean process.
    verified = subprocess.run(
        [
            sys.executable,
            "-I",
            "-S",
            "-B",
            "-c",
            "import sys\n"
            "from pathlib import Path\n"
            "project, wheel = map(Path, sys.argv[1:])\n"
            "sys.path.insert(0, str(project / 'src'))\n"
            "from open_evals_engine.artifacts import ArtifactError, encode_artifact\n"
            "from open_evals_engine.distribution import match_engine_wheel, pin_engine_source\n"
            "try:\n"
            "    lock = pin_engine_source(project)\n"
            "    pin = match_engine_wheel(lock, wheel)\n"
            "except ArtifactError as error:\n"
            "    sys.exit(str(error))\n"
            "sys.stdout.buffer.write(encode_artifact({'source_lock': lock, 'wheel_pin': pin}))\n",
            str(ROOT / ENGINE_PROJECT),
            str(wheel),
        ],
        capture_output=True,
        timeout=30,
    )
    if verified.returncode:
        raise ValueError(verified.stderr.decode("utf-8", errors="replace").strip())
    release = json.loads(verified.stdout)
    lock, pin = release["source_lock"], release["wheel_pin"]
    source_prefix = f"{ENGINE_PROJECT}/src/"
    files = {
        name.removeprefix(source_prefix): hashlib.sha256(raw).hexdigest()
        for name, raw in members.items()
        if name.startswith(source_prefix)
    }
    build_inputs = {
        name: hashlib.sha256(members[f"{ENGINE_PROJECT}/{name}"]).hexdigest()
        for name in lock["build_inputs"]
    }
    if files != lock["files"] or build_inputs != lock["build_inputs"]:
        raise ValueError("Archived engine source differs from the verified source lock")
    if not wheel.name.startswith(f"open_evals_engine-{pin['version']}-"):
        raise ValueError("Wheel filename version differs from the engine pin")
    pinned = {
        f"engine-release/{name.replace('_', '-')}.json": json.dumps(
            value, sort_keys=True, separators=(",", ":"), ensure_ascii=False
        ).encode()
        + b"\n"
        for name, value in release.items()
    }
    remaining -= sum(map(len, pinned.values()))
    if remaining < 0:
        raise ValueError("Worker release exceeds the archive size limit")
    with wheel.open("rb") as handle:
        raw = handle.read(remaining + 1)
    if len(raw) > remaining:
        raise ValueError("Worker release exceeds the archive size limit")
    if hashlib.sha256(raw).hexdigest() != pin["wheel_sha256"]:
        raise ValueError("Wheel bytes changed during export")
    members.update(pinned)
    members[f"engine-release/{wheel.name}"] = raw


def archive_members(wheel: Path | None = None) -> dict[str, bytes]:
    names = set(FILES)
    for pattern in PATTERNS:
        relative_paths = (path.relative_to(ROOT) for path in ROOT.glob(pattern))
        matches = {
            path.as_posix()
            for path in relative_paths
            if all(
                not part.startswith(".") and part != "__pycache__"
                for part in path.parts
            )
        }
        if not matches:
            raise ValueError(f"Missing worker sources matching {pattern}")
        names.update(matches)
    members = {
        "package.json": b'{"type":"module","private":true}\n',
        "open-evals": read_source("apps/cli/portable/open-evals", MAX_BYTES),
    }
    remaining = MAX_BYTES - sum(map(len, members.values()))
    for name in sorted(names):
        members[name] = read_source(name, remaining)
        remaining -= len(members[name])
    if wheel is not None:
        add_engine_release(members, wheel, remaining)
    members["SHA256SUMS"] = "".join(
        f"{hashlib.sha256(content).hexdigest()}  {name}\n"
        for name, content in sorted(members.items())
    ).encode()
    return members


def export(out: Path, wheel: Path | None = None) -> None:
    members = archive_members(wheel)
    handle = out.open("xb")
    try:
        with (
            handle,
            gzip.GzipFile(
                fileobj=handle, filename="", mode="wb", mtime=0
            ) as compressed,
        ):
            with tarfile.open(fileobj=compressed, mode="w|") as archive:
                for name, content in sorted(members.items()):
                    item = tarfile.TarInfo(f"open-evals-workers/{name}")
                    item.mode = 0o755 if name in EXECUTABLES else 0o644
                    item.size = len(content)
                    archive.addfile(item, io.BytesIO(content))
    except BaseException:
        out.unlink()
        raise


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out", required=True, type=Path)
    parser.add_argument(
        "--engine-wheel",
        type=Path,
        help="Bundle a wheel that matches the exported engine source",
    )
    args = parser.parse_args()
    try:
        export(args.out, args.engine_wheel)
    except (OSError, ValueError, subprocess.SubprocessError) as error:
        parser.exit(2, f"{error}\n")
