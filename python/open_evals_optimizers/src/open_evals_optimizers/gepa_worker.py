"""Run GEPA using the registered worker's metric and proposal callbacks over stdio."""

import json
import sys
from importlib.metadata import version
from typing import Any

from .engines import OptimizerTask, run_gepa_official


def exchange(message: dict[str, Any]) -> dict[str, Any]:
    print(json.dumps(message, ensure_ascii=True), flush=True)
    reply = sys.stdin.readline()
    if not reply:
        raise RuntimeError("GEPA worker callback closed")
    return json.loads(reply)


def main() -> None:
    config = json.loads(sys.stdin.readline())
    installed = version("gepa")
    if installed != config["engineVersion"]:
        raise RuntimeError("GEPA engine version differs from the registered plan")

    def evaluate(text: str, example: dict[str, Any]) -> tuple[float, str]:
        row_id = example["id"]
        reply = exchange({"op": "score", "text": text, "rowId": row_id})
        return reply["score"], row_id

    def propose(text: str, feedback: list[dict[str, float | str]]) -> str:
        return exchange({"op": "propose", "text": text, "rowIds": [row["feedback"] for row in feedback]})["text"]

    task = OptimizerTask(
        prompt=config["baseline"],
        mutable_component_ids=[config["componentId"]],
        train_examples=[{"id": row_id} for row_id in config["trainIds"]],
        validation_examples=[{"id": row_id} for row_id in config["validationIds"]],
        max_metric_calls=config["maxMetricCalls"],
        seed=config["seed"],
    )
    result = run_gepa_official(task, evaluate=evaluate, propose=propose, max_proposals=config["maxProposals"])["result"]
    print(json.dumps({"op": "complete", "text": result["prompt"]}, ensure_ascii=True), flush=True)


if __name__ == "__main__":
    main()
