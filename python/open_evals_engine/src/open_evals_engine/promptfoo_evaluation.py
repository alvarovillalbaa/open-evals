"""Compile and execute an eval contract with a host-approved Promptfoo CLI."""

from __future__ import annotations

import hashlib
import json
import time
from collections.abc import Callable, Iterable, Mapping, Sequence
from pathlib import Path
from typing import Any

from .contracts import EvalCase, EvalSetContract
from .promptfoo_config import PromptfooConfigBuilder
from .promptfoo_runner import prepare_promptfoo_run_directory, run_promptfoo

# Variance-measuring runs require a fresh provider result on every attempt.
UNCACHED_MODES = frozenset({"calibration", "certification"})


def new_promptfoo_run_id(*, slug: str, mode: str, metadata: dict[str, Any]) -> str:
    """Generate a run identifier before the host submits an attempt."""
    seed = json.dumps(
        {"slug": slug, "mode": mode, "metadata": metadata, "time": time.time_ns()},
        sort_keys=True,
        default=str,
    )
    return f"promptfoo-{hashlib.sha256(seed.encode('utf-8')).hexdigest()[:20]}"


def promptfoo_attempt_environment(
    environment: Mapping[str, str], *, run_dir: Path, cache_root: Path
) -> dict[str, str]:
    """Give the attempt a home and default cache path, preserving host overrides."""
    env = dict(environment)
    env.setdefault("FORCE_COLOR", "0")
    env.setdefault("PROMPTFOO_DISABLE_TELEMETRY", "true")
    env.setdefault("PROMPTFOO_DISABLE_REMOTE_GENERATION", "true")
    env["HOME"] = str(run_dir)
    env.setdefault("XDG_CONFIG_HOME", str(run_dir / ".config"))
    env.setdefault("XDG_CACHE_HOME", str(run_dir / ".cache"))
    env.setdefault("PROMPTFOO_CONFIG_DIR", str(run_dir / ".promptfoo"))
    env.setdefault("PROMPTFOO_CACHE_PATH", str(cache_root / ".promptfoo-cache"))
    return env


class PromptfooEvaluationRunner:
    """Run a contract using the host's serializer and subprocess configuration.

    The host supplies the executable and is responsible for its isolation,
    credentials, and local configuration. Run identifiers and target slugs
    must be approved by that host for use as directory names.
    """

    def __init__(
        self,
        builder: PromptfooConfigBuilder,
        *,
        executable: Sequence[str],
        work_dir: Path,
        serialize_config: Callable[[dict[str, Any]], str],
        working_directory: Callable[[Path], Path],
        environment: Callable[[Path, bool], Mapping[str, str]],
        tag_prefix: str = "open-evals",
    ) -> None:
        self._builder = builder
        self._executable = executable
        self._work_dir = work_dir
        self._serialize_config = serialize_config
        self._working_directory = working_directory
        self._environment = environment
        self._tag_prefix = tag_prefix

    def run_eval(
        self,
        *,
        eval_set: EvalSetContract,
        pairs: Iterable[EvalCase],
        slug: str,
        mode: str,
        target_kind: str,
        external_url: str | None = None,
        metadata: dict[str, Any] | None = None,
        run_id: str | None = None,
        on_process_started: Callable[[int], None] | None = None,
        should_cancel: Callable[[], bool] | None = None,
    ) -> dict[str, Any]:
        """Reserve an attempt, compile its config, and keep the terminal receipt."""
        started = int(time.time())
        metadata = metadata or {}
        run_id = run_id or new_promptfoo_run_id(slug=slug, mode=mode, metadata=metadata)
        run_dir = prepare_promptfoo_run_directory(self._work_dir / slug / run_id)
        config = self._builder.build_config(
            eval_set=eval_set,
            pairs=list(pairs),
            slug=slug,
            mode=mode,
            target_kind=target_kind,
            external_url=external_url,
            run_id=run_id,
            metadata=metadata,
        )
        config_text = self._serialize_config(config)
        cache_enabled = mode not in UNCACHED_MODES
        result = run_promptfoo(
            self._executable,
            run_dir=run_dir,
            config_text=config_text,
            cwd=self._working_directory(run_dir),
            env=self._environment(run_dir, cache_enabled),
            cache_enabled=cache_enabled,
            tags={
                f"{self._tag_prefix}-run-id": run_id,
                f"{self._tag_prefix}-slug": slug,
            },
            expected_version=self._builder._promptfoo_version(),
            on_process_started=on_process_started,
            should_cancel=should_cancel,
        )
        return {
            **result,
            "eval_id": self._builder._eval_id(eval_set),
            "run_id": run_id,
            "config": config,
            "config_text": config_text,
            **(
                {"duration_sec": int(time.time()) - started}
                if result["status"] == "completed"
                else {}
            ),
        }
