"""Compare deployed-shape Clous batch math with the reusable engine policy."""

import argparse
import ast
import importlib.util
import itertools
import sys
from dataclasses import dataclass
from hashlib import sha256
from pathlib import Path
from types import ModuleType
from unittest.mock import patch

from open_evals_engine.artifacts import encode_artifact
from open_evals_engine.batching import EvalStopPolicy


def load_clous(root: Path):
    directory = root / "services/ai/evals"
    plan_source = directory / "run_plan.py"
    batch_source = directory / "row_batches.py"
    plan = ModuleType("services.ai.evals.run_plan")
    plan.dataclass = dataclass
    policy = next(
        node
        for node in ast.parse(plan_source.read_bytes()).body
        if isinstance(node, ast.ClassDef) and node.name == "EvalStopPolicy"
    )
    spec = importlib.util.spec_from_file_location("clous_fixture_batches", batch_source)
    batches = importlib.util.module_from_spec(spec)
    with patch.dict(sys.modules, {plan.__name__: plan, batches.__name__: batches}):
        exec(
            compile(
                ast.Module(body=[policy], type_ignores=[]), str(plan_source), "exec"
            ),
            plan.__dict__,
        )
        spec.loader.exec_module(batches)
    return plan.EvalStopPolicy, batches, sha256(batch_source.read_bytes()).hexdigest()


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--clous-root", required=True, type=Path)
    legacy_policy, legacy, source_sha = load_clous(parser.parse_args().clous_root)
    caps = (
        {},
        {"max_failure_rate": 0.5},
        {"max_failure_rate": 25},
        {"max_cost_usd": 0.25},
        {"max_cost_usd": 0.5},
        {"max_tokens": 5},
        {"max_tokens": 10},
        {"max_tokens": 25},
    )
    stream = sha256()
    scenarios = steps = 0
    reasons = set()
    for total, threshold, size, warmup, shortcuts, cap, fixture in itertools.product(
        (1, 4, 7),
        (50, 80, 90, 100),
        (1, 2),
        (1, 3),
        (False, True),
        caps,
        ("passing", "failing", "alternating", "missing_usage"),
    ):
        options = {
            "batch_size": size,
            "warmup_rows": warmup,
            "math_early_stop": shortcuts,
            "zero_pass_stop": shortcuts,
            **cap,
        }
        before = legacy.RowBatchProgress(total_rows=total, threshold=threshold)
        after = EvalStopPolicy(**options).start(total_rows=total, threshold=threshold)
        for offset in range(0, total, size):
            if not before.can_continue:
                break
            count = min(size, total - offset)
            passed = count if fixture in ("passing", "missing_usage") else 0
            if fixture == "alternating":
                passed = sum(index % 2 for index in range(offset, offset + count))
            available = fixture != "missing_usage" or offset == 0
            before = legacy.update_row_batch_progress(
                before,
                {
                    "row_count": count,
                    "passed_rows": passed,
                    "threshold": threshold,
                    "usage": {"available": available, "cost_usd": 0.25, "tokens": 5},
                },
                stop_policy=legacy_policy(**options),
            )
            after = after.record_batch(
                row_count=count,
                passed_rows=passed,
                cost_usd=0.25,
                tokens=5,
                usage_available=available,
            )
            observed = encode_artifact(after.to_dict())
            if (
                observed != encode_artifact(before.to_dict())
                or before.complete != after.complete
                or before.can_continue != after.can_continue
            ):
                raise AssertionError((options, fixture, before, after))
            stream.update(observed + b"\n")
            steps += 1
            if after.stop_reason:
                reasons.add(after.stop_reason["type"])
        scenarios += 1
    print(
        encode_artifact(
            {
                "scenarios_matched": scenarios,
                "batch_transitions_matched": steps,
                "stop_reasons_verified": sorted(reasons),
                "progress_stream_sha256": stream.hexdigest(),
                "clous_batch_source_sha256": source_sha,
            }
        ).decode()
    )


if __name__ == "__main__":
    main()
