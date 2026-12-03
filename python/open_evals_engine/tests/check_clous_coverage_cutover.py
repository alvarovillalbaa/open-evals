"""Compare Clous's static coverage compiler against the vendored and pinned engines."""

from __future__ import annotations

import argparse
import ast
import hashlib
import importlib.machinery
import json
import os
import subprocess
import sys
import tempfile
import zipfile
from collections.abc import Sequence
from pathlib import Path
from types import CodeType, ModuleType
from typing import Any
from unittest.mock import patch

LEGACY = "clous_evals_core"
ENGINE = "open_evals_engine"


def _digest(value: Any) -> str:
    return hashlib.sha256(
        json.dumps(
            value, allow_nan=False, sort_keys=True, separators=(",", ":")
        ).encode()
    ).hexdigest()


class _RewriteImports(importlib.machinery.SourceFileLoader):
    def __init__(
        self, name: str, path: str, root: Path, rewritten: dict[str, int]
    ) -> None:
        super().__init__(name, path)
        self.root = root
        self.rewritten = rewritten

    def get_code(self, fullname: str) -> CodeType:
        path = Path(self.path)
        raw = path.read_bytes()
        tree = ast.parse(raw, filename=self.path)
        count = 0
        for node in ast.walk(tree):
            if isinstance(node, ast.ImportFrom) and node.level == 0 and node.module:
                first, suffix, remainder = node.module.partition(".")
                if first == LEGACY:
                    node.module = ENGINE + suffix + remainder
                    count += 1
            elif isinstance(node, ast.Import) and any(
                alias.name.split(".", 1)[0] == LEGACY for alias in node.names
            ):
                raise ValueError(
                    f"Unsupported module import in {path.relative_to(self.root)}"
                )
        if count:
            self.rewritten[path.relative_to(self.root).as_posix()] = count
        return compile(tree, self.path, "exec", dont_inherit=True)


class _CandidateFinder:
    def __init__(self, root: Path) -> None:
        self.root = root
        self.rewritten: dict[str, int] = {}

    def find_spec(
        self,
        fullname: str,
        path: Sequence[str] | None = None,
        target: ModuleType | None = None,
    ) -> importlib.machinery.ModuleSpec | None:
        if fullname.split(".", 1)[0] == LEGACY:
            raise ModuleNotFoundError("Vendored engine import disabled", name=fullname)
        spec = importlib.machinery.PathFinder.find_spec(fullname, path, target)
        if spec is None or not isinstance(
            spec.loader, importlib.machinery.SourceFileLoader
        ):
            return None
        source = Path(spec.origin).resolve()
        if (
            source.is_relative_to(self.root)
            and not source.is_relative_to(Path(sys.prefix).resolve())
            and LEGACY.encode() in source.read_bytes()
        ):
            spec.loader = _RewriteImports(
                fullname, spec.origin, self.root, self.rewritten
            )
            return spec
        return None


def _probe(
    root: Path,
    package: Path,
    pin_path: Path | None,
    *,
    on_disk: bool = False,
    source_only: bool = False,
    source_lock: Path | None = None,
) -> dict[str, Any]:
    from django.conf import settings

    if source_only and (pin_path is not None or not on_disk):
        raise ValueError(
            "Source rehearsal requires real candidate imports without an install pin"
        )
    if pin_path is not None and source_lock is not None:
        raise ValueError("Use one candidate engine identity")
    use_candidate = pin_path is not None or source_only or source_lock is not None
    namespace = ENGINE if use_candidate else LEGACY
    sys.path[:0] = [str(package), str(root)]
    if source_lock is not None:
        from open_evals_engine.distribution import verify_engine_source

        verify_engine_source(json.loads(source_lock.read_bytes()))
    if not settings.configured:
        settings.configure(
            BASE_DIR=root, PROMPTFOO_EVALS_WORK_DIR="/tmp/open-evals-static"
        )
    finder = _CandidateFinder(root)
    if use_candidate and not on_disk:
        sys.meta_path.insert(0, finder)

    from lib.utils.scripts.validation.validate_ai_eval_coverage import (
        validate_eval_coverage,
    )
    from services.ai.evals.promptfoo_provider import PromptfooEvalsProvider

    configs = {}
    build = PromptfooEvalsProvider.build_config

    def capture(provider: PromptfooEvalsProvider, **kwargs: Any) -> dict[str, Any]:
        result = build(provider, **kwargs)
        target = kwargs["slug"]
        if target in configs:
            raise ValueError(f"Duplicate coverage target {target}")
        configs[target] = _digest(result)
        return result

    with patch.object(PromptfooEvalsProvider, "build_config", capture):
        coverage = validate_eval_coverage()
    if coverage["status"] != "passed" or len(configs) != coverage["target_count"]:
        raise ValueError(f"Incomplete coverage compilation: {coverage['failures']}")

    imported = sorted(
        name for name in sys.modules if name.split(".", 1)[0] == namespace
    )
    if not imported or any(
        not Path(sys.modules[name].__file__)
        .resolve()
        .is_relative_to(package / namespace)
        for name in imported
    ):
        raise ValueError("Unexpected engine origin in coverage compiler")
    proof = {
        "coverage": coverage,
        "compiled_configs": configs,
        "engine_modules": imported,
        "translated_consumers": finder.rewritten,
    }
    if use_candidate and any(name.split(".", 1)[0] == LEGACY for name in sys.modules):
        raise ValueError("Candidate loaded a vendored module")
    if pin_path is not None:
        from open_evals_engine.distribution import verify_installed_engine

        proof["attestation"] = {
            key: value
            for key, value in verify_installed_engine(
                json.loads(pin_path.read_bytes())
            ).items()
            if key != "origin"
        }
    if source_lock is not None:
        proof["attestation"] = {
            key: value
            for key, value in verify_engine_source(
                json.loads(source_lock.read_bytes())
            ).items()
            if key != "origin"
        }
    return proof


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--clous-root", type=Path, required=True)
    parser.add_argument("--clous-python", type=Path, required=True)
    candidate = parser.add_mutually_exclusive_group(required=True)
    candidate.add_argument("--wheel", type=Path)
    candidate.add_argument("--source-lock", type=Path)
    parser.add_argument(
        "--engine-project", type=Path, default=Path(__file__).resolve().parents[1]
    )
    args = parser.parse_args()
    root, python = (item.absolute() for item in (args.clous_root, args.clous_python))
    from open_evals_engine.distribution import pin_engine_wheel

    sandbox = "/usr/bin/sandbox-exec"
    if not Path(sandbox).is_file():
        parser.error("This rehearsal uses the macOS read-only, network-denied sandbox")
    with tempfile.TemporaryDirectory(prefix="open-evals-coverage-check-") as scratch:
        temporary = Path(scratch).resolve()
        if args.wheel is not None:
            package = temporary / "wheel"
            pin = pin_engine_wheel(args.wheel)
            with zipfile.ZipFile(args.wheel) as archive:
                archive.extractall(package)
            pin_path = temporary / "wheel-pin.json"
            pin_path.write_text(json.dumps(pin), encoding="utf-8")
            identity = {"wheel_sha256": pin["wheel_sha256"]}
        else:
            package = args.engine_project.absolute() / "src"
            pin_path = args.source_lock.absolute()
            identity = {}

        def run(
            engine: Path, candidate_pin: Path | None = None, *, source: bool = False
        ) -> dict[str, Any]:
            command = [
                sandbox,
                "-p",
                "(version 1)(allow default)(deny network*)(deny file-write*)",
                str(python),
                "-I",
                "-B",
                "-X",
                f"pycache_prefix={os.devnull}",
                str(Path(__file__).resolve()),
                "--probe-source" if source else "--probe",
                str(root),
                str(engine),
                str(candidate_pin or ""),
            ]
            result = subprocess.run(
                command,
                cwd=root,
                env={"PATH": os.defpath},
                capture_output=True,
                timeout=120,
            )
            if result.returncode:
                raise SystemExit(result.stderr.decode())
            return json.loads(result.stdout)

        before = run(root / "packages/clous-evals-core")
        after = run(package, pin_path, source=args.source_lock is not None)
    if not after["translated_consumers"] or any(
        before[key] != after[key] for key in ("coverage", "compiled_configs")
    ):
        raise SystemExit(
            "Coverage or compiled configurations differ after the import cutover"
        )
    print(
        json.dumps(
            {
                **identity,
                "engine": after["attestation"],
                "vendored_engine_modules": before["engine_modules"],
                "candidate_engine_modules": after["engine_modules"],
                "translated_consumers": after["translated_consumers"],
                "matched": True,
                "coverage_sha256": _digest(after["coverage"]),
                "coverage": after["coverage"],
                "compiled_configs_sha256": _digest(after["compiled_configs"]),
                "compiled_configs": after["compiled_configs"],
            },
            indent=2,
            sort_keys=True,
        )
    )


if __name__ == "__main__":
    if len(sys.argv) == 5 and sys.argv[1] in {"--probe", "--probe-source"}:
        _, operation, root_path, engine_path, pin_file = sys.argv
        source = operation == "--probe-source"
        print(
            json.dumps(
                _probe(
                    Path(root_path).resolve(),
                    Path(engine_path).resolve(),
                    Path(pin_file) if pin_file and not source else None,
                    source_lock=Path(pin_file) if source else None,
                )
            )
        )
    else:
        main()
