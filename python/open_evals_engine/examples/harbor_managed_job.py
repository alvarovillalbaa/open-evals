"""Prepare or run a local Harbor job bound to an Open Evals approval."""

import argparse
import asyncio
import json
import re
import subprocess
import sys
from contextlib import redirect_stdout
from hashlib import sha256
from importlib.metadata import version
from importlib.util import module_from_spec, spec_from_file_location
from pathlib import Path
from tempfile import TemporaryDirectory

from harbor.job import Job
from harbor.models.job.config import JobConfig

HARBOR_VERSION = "0.22.0"
PLAN_SCHEMA = "open-evals-harbor-managed-plan-v1"
DEFAULT_CLI = Path(__file__).resolve().parents[3] / "apps/cli/bin/open-evals.mjs"
PIN = re.compile(r"[a-f0-9]{64}")
SETUP_AGENTS = {
    "harbor_setup_agents:SetupNop",
    "harbor_setup_agents:SetupOracle",
}


def read_json(path, expected_sha256=None):
    raw = path.read_bytes()
    if expected_sha256 is not None and sha256(raw).hexdigest() != expected_sha256:
        raise ValueError("reviewed JSON input digest mismatch")
    return json.loads(raw)


def read_config(path, expected_sha256):
    raw = path.read_bytes()
    if sha256(raw).hexdigest() != expected_sha256:
        raise ValueError("reviewed job configuration digest mismatch")
    config = JobConfig.model_validate_json(raw)
    if config.environment.type != "docker" or config.environment.import_path:
        raise ValueError("managed jobs use the native Docker environment")
    if config.datasets or not config.tasks or config.is_regrade:
        raise ValueError("use explicit local tasks in the managed job configuration")
    if any(task.path is None or task.is_git_task() or task.is_package_task() for task in config.tasks):
        raise ValueError("managed jobs require local task paths")
    if any(agent.skills for agent in config.agents):
        raise ValueError("stage agent skills before preparing the managed job")
    if config.install_only or config.verifier.disable:
        raise ValueError("managed evaluation requires native verification")
    return config


def load_setup_agents(config):
    if not any(
        (agent.import_path or agent.name) in SETUP_AGENTS for agent in config.agents
    ):
        return
    name = "harbor_setup_agents"
    spec = spec_from_file_location(name, Path(__file__).with_name(f"{name}.py"))
    if spec is None or spec.loader is None:
        raise ValueError("Bundled Harbor setup controls are unavailable")
    module = module_from_spec(spec)
    spec.loader.exec_module(module)
    sys.modules[name] = module


def evaluate_with_cli(args, operation, value=None, source="-"):
    result = subprocess.run(
        ["node", str(args.open_evals_cli), "system", f"harbor-{operation}", source],
        input=json.dumps(value) if source == "-" else "",
        text=True,
        capture_output=True,
        timeout=30,
    )
    if result.returncode not in ((0, 3) if operation == "run" else (0,)):
        raise ValueError(f"Open Evals {operation} rejected the job: {result.stderr.strip()}")
    return json.loads(result.stdout)


def approve_lock(lock, args):
    approved = evaluate_with_cli(args, "lock-plan", {
        "draft": args.draft,
        "catalog": args.catalog,
        "expectedCatalogFingerprint": args.expected_catalog_fingerprint,
        "jobLock": lock.model_dump_json(exclude_none=True),
    })
    managed_plan = {
        "schema": PLAN_SCHEMA,
        "configSha256": args.expected_config_sha256,
        "catalogFingerprint": approved["catalogFingerprint"],
        "planFingerprint": approved["planFingerprint"],
    }
    fingerprint = sha256(json.dumps(managed_plan, sort_keys=True, separators=(",", ":")).encode()).hexdigest()
    return {**approved, "managedPlan": managed_plan, "managedPlanFingerprint": fingerprint}


class ManagedJob(Job):
    def _write_job_lock(self):
        # Harbor 0.22 calls this after resolving the lock and before queuing trials.
        approved = approve_lock(self._job_lock, self.approval_args)
        if approved["managedPlanFingerprint"] != self.approval_args.expected_managed_plan_fingerprint:
            raise ValueError("resolved managed plan differs from the approved fingerprint")
        super()._write_job_lock()
        self.approved = approved


async def manage(args, config):
    if args.command == "plan":
        with TemporaryDirectory(prefix="open-evals-harbor-plan-") as temporary:
            config.jobs_dir, config.job_name = Path(temporary), "candidate"
            job = await ManagedJob.create(config)
            try:
                job._init_job_lock()
                return approve_lock(job._job_lock, args)
            finally:
                job._close_logger_handlers()

    directory = args.job_directory.parent.resolve(strict=True) / args.job_directory.name
    directory.mkdir(mode=0o700, exist_ok=False)
    config.jobs_dir, config.job_name = directory.parent, directory.name
    job = await ManagedJob.create(config)
    job.approval_args = args
    result = await job.run()
    sources = evaluate_with_cli(args, "job-source", source=str(directory))
    source_pin = evaluate_with_cli(args, "source-pin", sources)
    record = evaluate_with_cli(args, "run", {
        "plan": job.approved["plan"],
        "expectedPlanFingerprint": job.approved["planFingerprint"],
        "sources": sources,
        "expectedSourceFingerprint": source_pin["sourceFingerprint"],
    })
    return {**job.approved, "jobDirectory": str(directory), "jobId": str(result.id), "record": record}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("command", choices=("plan", "run"))
    parser.add_argument("--config", type=Path, required=True)
    parser.add_argument("--expected-config-sha256", required=True)
    parser.add_argument("--draft", type=Path, required=True)
    parser.add_argument("--expected-draft-sha256")
    parser.add_argument("--catalog", type=Path, required=True, help="Approved catalog receipt")
    parser.add_argument("--expected-catalog-sha256")
    parser.add_argument("--expected-catalog-fingerprint", required=True)
    parser.add_argument("--open-evals-cli", type=Path, default=DEFAULT_CLI)
    parser.add_argument("--expected-managed-plan-fingerprint")
    parser.add_argument("--job-directory", type=Path)
    args = parser.parse_args()

    try:
        if version("harbor") != HARBOR_VERSION:
            raise ValueError(f"managed execution requires Harbor {HARBOR_VERSION}")
        for key in ("expected_config_sha256", "expected_catalog_fingerprint"):
            if not PIN.fullmatch(getattr(args, key)):
                raise ValueError("expected pins must be lowercase SHA-256 digests")
        for pin in (args.expected_draft_sha256, args.expected_catalog_sha256):
            if pin is not None and not PIN.fullmatch(pin):
                raise ValueError("expected pins must be lowercase SHA-256 digests")
        if args.command == "run" and (
            not PIN.fullmatch(args.expected_managed_plan_fingerprint or "") or args.job_directory is None
        ):
            raise ValueError("run requires an approved managed plan fingerprint and a new job directory")
        config = read_config(args.config, args.expected_config_sha256)
        load_setup_agents(config)
        args.draft = read_json(args.draft, args.expected_draft_sha256)
        args.catalog = read_json(args.catalog, args.expected_catalog_sha256)["catalog"]
        with redirect_stdout(sys.stderr):
            outcome = asyncio.run(manage(args, config))
    except (OSError, ValueError, KeyError, subprocess.SubprocessError) as error:
        parser.exit(2, f"Harbor managed job: {error}\n")
    print(json.dumps(outcome, indent=2))
    return 3 if args.command == "run" and outcome["record"]["decision"] != "pass" else 0


if __name__ == "__main__":
    raise SystemExit(main())
