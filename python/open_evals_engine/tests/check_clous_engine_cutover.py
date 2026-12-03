"""Read-only compatibility and source checks for the Clous engine import cutover."""

from __future__ import annotations

import argparse
import ast
import hashlib
import json
import subprocess
import sys
from pathlib import Path

from open_evals_engine.distribution import pin_engine_wheel

LEGACY = "clous_evals_core"
ENGINE = "open_evals_engine"


def _uses(root: Path) -> dict[str, list[tuple[str, str]]]:
    paths = (
        subprocess.run(
            [
                "git",
                "-C",
                str(root),
                "ls-files",
                "-z",
                "--cached",
                "--others",
                "--exclude-standard",
                "--",
                "ai",
                "app",
                "backend",
                "evaluations",
                "lib/configs",
                "lib/utils/scripts",
                "services",
            ],
            capture_output=True,
            check=True,
            timeout=20,
        )
        .stdout.decode()
        .split("\0")
    )
    uses = {}
    for name in sorted(set(paths)):
        path = root / name
        if path.suffix != ".py" or not path.is_file() or path.is_symlink():
            continue
        raw = path.read_bytes()
        if not any(namespace.encode() in raw for namespace in (LEGACY, ENGINE)):
            continue
        imports = []
        for node in ast.walk(ast.parse(raw, filename=name)):
            if isinstance(node, ast.ImportFrom) and node.module:
                if node.module.split(".", 1)[0] in (LEGACY, ENGINE):
                    imports.extend((node.module, item.name) for item in node.names)
            elif isinstance(node, ast.Import):
                imports.extend(
                    (item.name, "")
                    for item in node.names
                    if item.name.split(".", 1)[0] in (LEGACY, ENGINE)
                )
        if imports:
            uses[name] = imports
    return uses


def _without_docs(node: ast.AST) -> ast.AST:
    for member in ast.walk(node):
        if isinstance(
            member, (ast.Module, ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)
        ):
            body = member.body
            if (
                body
                and isinstance(body[0], ast.Expr)
                and isinstance(body[0].value, ast.Constant)
            ):
                if isinstance(body[0].value.value, str):
                    del body[0]
        if isinstance(member, ast.ImportFrom) and member.module:
            if member.module.split(".", 1)[0] == LEGACY:
                member.module = member.module.replace(LEGACY, ENGINE, 1)
        if isinstance(member, ast.alias) and member.name.split(".", 1)[0] == LEGACY:
            member.name = member.name.replace(LEGACY, ENGINE, 1)
    return node


def _syntax(raw: bytes) -> str:
    return ast.dump(_without_docs(ast.parse(raw)), include_attributes=False)


def _probe(root: Path, namespace: str, symbols: list[tuple[str, str]]):
    script = """
import importlib, json, pathlib, sys
sys.path.insert(0, sys.argv[1])
namespace = sys.argv[2]
symbols = json.loads(sys.argv[3])
module_paths = {}
for name, symbol in symbols:
    module = importlib.import_module(name)
    path = pathlib.Path(module.__file__).resolve()
    if not path.is_relative_to(pathlib.Path(sys.argv[1]).resolve() / namespace):
        raise RuntimeError(f"Unexpected origin for {name}: {path}")
    if symbol:
        exec(f"from {name} import {symbol}", {})
    module_paths[name] = str(path)
print(json.dumps(module_paths, sort_keys=True))
"""
    native = [(name.replace(LEGACY, namespace, 1), symbol) for name, symbol in symbols]
    result = subprocess.run(
        [
            sys.executable,
            "-I",
            "-S",
            "-B",
            "-c",
            script,
            str(root),
            namespace,
            json.dumps(native),
        ],
        capture_output=True,
        check=True,
        timeout=20,
    )
    return sorted(json.loads(result.stdout))


def _wheel_status(wheel: Path, source: Path):
    pin = pin_engine_wheel(wheel)
    inventory = pin["files"]
    sources = {
        path.relative_to(source.parent).as_posix(): hashlib.sha256(
            path.read_bytes()
        ).hexdigest()
        for path in source.rglob("*.py")
    }
    return {
        "archive_sha256": pin["wheel_sha256"],
        "source_sha256": pin["source_sha256"],
        "python_file_count": len(inventory),
        "missing_current_files": sorted(sources.keys() - inventory.keys()),
        "unexpected_files": sorted(inventory.keys() - sources.keys()),
        "changed_files": sorted(
            name
            for name in sources.keys() & inventory.keys()
            if sources[name] != inventory[name]
        ),
        "matches_current_source": sources == inventory,
    }


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--clous-root", type=Path, required=True)
    parser.add_argument("--wheel", type=Path)
    args = parser.parse_args()
    clous = args.clous_root.resolve()
    root = Path(__file__).resolve().parents[1] / "src"
    source = root / ENGINE
    legacy_parent = clous / "packages/clous-evals-core"
    legacy = legacy_parent / LEGACY
    uses = _uses(clous)
    symbols = sorted({item for imports in uses.values() for item in imports})
    if not symbols:
        raise ValueError("No Clous engine imports found")
    legacy_symbols = [
        (name, symbol) for name, symbol in symbols if name.split(".", 1)[0] == LEGACY
    ]
    old_imports = _probe(legacy_parent, LEGACY, legacy_symbols)
    new_imports = _probe(root, ENGINE, symbols)
    legacy_sources = sorted(legacy.rglob("*.py"))
    mismatches = []
    for path in legacy_sources:
        name = path.relative_to(legacy)
        port = source / name
        if not port.is_file() or _syntax(path.read_bytes()) != _syntax(
            port.read_bytes()
        ):
            mismatches.append(name.as_posix())
    receipt = {
        "python": sys.version.split()[0],
        "source_consumers": sorted(uses),
        "vendored_import_consumers": [
            path
            for path, imports in uses.items()
            if any(name.split(".", 1)[0] == LEGACY for name, _ in imports)
        ],
        "open_evals_import_consumers": [
            path
            for path, imports in uses.items()
            if any(name.split(".", 1)[0] == ENGINE for name, _ in imports)
        ],
        "imported_symbols": [
            f"{name}:{symbol}" if symbol else name for name, symbol in symbols
        ],
        "legacy_imported_modules": old_imports,
        "open_evals_imported_modules": new_imports,
        "legacy_python_files": len(legacy_sources),
        "legacy_python_lines": sum(
            len(path.read_bytes().splitlines()) for path in legacy_sources
        ),
        "legacy_syntax_mismatches": mismatches,
    }
    if args.wheel:
        wheel = args.wheel.resolve()
        receipt["wheel"] = _wheel_status(wheel, source)
        if receipt["wheel"]["matches_current_source"]:
            receipt["wheel"]["imported_modules"] = _probe(wheel, ENGINE, symbols)
    print(json.dumps(receipt, sort_keys=True, indent=2))
    if mismatches:
        return 1
    return 3 if args.wheel and not receipt["wheel"]["matches_current_source"] else 0


if __name__ == "__main__":
    raise SystemExit(main())
