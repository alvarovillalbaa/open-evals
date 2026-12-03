"""Use indexed edits and scalar validation scores over stdio."""

import json
import sys
from collections.abc import Callable
from importlib.metadata import version
from typing import Protocol


class Search(Protocol):
    def __call__(
        self, *, edit_count: int, trials: int, seed: int,
        evaluate: Callable[[list[int]], float],
    ) -> list[int]: ...


def run_edit_worker(package: str, search: Search) -> None:
    config = json.loads(sys.stdin.readline())
    if version(package) != config["engineVersion"]:
        raise RuntimeError(f"{package} version differs from the registered plan")

    def evaluate(edits: list[int]) -> float:
        print(json.dumps({"op": "score", "edits": edits}), flush=True)
        reply = sys.stdin.readline()
        if not reply:
            raise RuntimeError("Edit-search validation callback closed")
        return json.loads(reply)["score"]

    winner = search(
        edit_count=config["editCount"],
        trials=config["trials"],
        seed=config["seed"],
        evaluate=evaluate,
    )
    print(json.dumps({"op": "complete", "edits": winner}), flush=True)
