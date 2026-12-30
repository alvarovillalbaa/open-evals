"""Collect stable task IDs and native Harbor lock digests from local tasks."""

import argparse
import json
import os
import re
import sys
import tomllib
from pathlib import Path

from harbor.models.task.paths import TaskPaths
from harbor.publisher.packager import Packager

SELECTION_SCHEMA = "open-evals-harbor-task-selection-v1"
CATALOG_SCHEMA = "open-evals-harbor-task-catalog-v1"
IDENTIFIER = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.:/-]{0,127}")
MAX_SELECTION_BYTES = 128 * 1024


def unique_fields(pairs):
    result = dict(pairs)
    if len(result) != len(pairs):
        raise ValueError("selection contains duplicate keys")
    return result


def task_directory(root, relative):
    if not isinstance(relative, str) or "\\" in relative or "\0" in relative:
        raise ValueError("invalid relative task path")
    path = root
    for part in relative.split("/"):
        if part in {"", ".", ".."}:
            raise ValueError("invalid relative task path")
        path /= part
        if path.is_symlink() or not path.is_dir():
            raise ValueError("task path must name a directory beneath the root")
    return path


def checked_contents(paths):
    # Harbor may read a task's ignore rules before it hashes the package files.
    for file in (
        paths.config_path, paths.instruction_path, paths.readme_path,
        paths.trajectory_path, paths.gitignore_path,
    ):
        if file.is_symlink() or (file.exists() and not file.is_file()):
            raise ValueError("task contains a linked or special file")
    if not paths.config_path.is_file() or not paths.environment_dir.is_dir():
        raise ValueError("task requires task.toml and an environment directory")
    with paths.config_path.open("rb") as config:
        tomllib.load(config)

    def raise_walk_error(error):
        raise error

    for directory in (paths.environment_dir, paths.tests_dir, paths.solution_dir, paths.steps_dir):
        if directory.is_symlink() or (directory.exists() and not directory.is_dir()):
            raise ValueError("task contains a linked or special directory")
        if not directory.exists():
            continue
        for parent, folders, files in os.walk(directory, onerror=raise_walk_error):
            if any((Path(parent) / name).is_symlink() for name in folders):
                raise ValueError("task contains a linked directory")
            for name in files:
                path = Path(parent) / name
                if path.is_symlink() or not path.is_file():
                    raise ValueError("task contains a linked or special file")


def collect_catalog(root, selection):
    if (
        not isinstance(selection, dict) or set(selection) != {"schema", "tasks"}
        or selection["schema"] != SELECTION_SCHEMA
        or not isinstance(selection["tasks"], list)
        or not 1 <= len(selection["tasks"]) <= 128
    ):
        raise ValueError("provide a Harbor task selection with 1 to 128 entries")

    root = root.resolve(strict=True)
    if not root.is_dir():
        raise ValueError("task root must be a directory")
    ids, names = set(), set()
    tasks = []
    for entry in selection["tasks"]:
        if not isinstance(entry, dict) or set(entry) not in (
            {"id", "path"}, {"id", "path", "task_name"},
        ):
            raise ValueError("every selection entry needs an id and a relative path")
        task_id = entry["id"]
        if not isinstance(task_id, str) or not IDENTIFIER.fullmatch(task_id) or task_id in ids:
            raise ValueError("invalid or duplicate stable task id")
        directory = task_directory(root, entry["path"])
        name = entry.get("task_name", directory.name)
        if not isinstance(name, str) or not IDENTIFIER.fullmatch(name) or name in names:
            raise ValueError("invalid or duplicate Harbor lock task name")
        paths = TaskPaths(directory)
        checked_contents(paths)
        digest, _ = Packager.compute_content_hash(directory)
        tasks.append({"id": task_id, "task_name": name, "task_digest": f"sha256:{digest}"})
        ids.add(task_id)
        names.add(name)
    return {"schema": CATALOG_SCHEMA, "tasks": sorted(tasks, key=lambda task: task["id"])}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("selection", help="Selection JSON path or - for stdin")
    parser.add_argument("--root", type=Path, required=True, help="Root containing the selected tasks")
    args = parser.parse_args()
    try:
        if args.selection == "-":
            raw = sys.stdin.buffer.read(MAX_SELECTION_BYTES + 1)
        else:
            with Path(args.selection).open("rb") as source:
                raw = source.read(MAX_SELECTION_BYTES + 1)
        if len(raw) > MAX_SELECTION_BYTES:
            raise ValueError("selection exceeds the input size limit")
        selection = json.loads(raw, object_pairs_hook=unique_fields)
        catalog = collect_catalog(args.root, selection)
    except (OSError, ValueError) as error:
        parser.exit(2, f"Harbor task catalog: {error}\n")
    print(json.dumps(catalog, indent=2))


if __name__ == "__main__":
    main()
