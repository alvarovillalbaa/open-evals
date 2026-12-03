"""Export explicitly reviewed pairs for direct preference optimization."""

from typing import Any

from open_evals_engine.artifacts import RECORD_BYTES
from open_evals_engine.training_data import prepare_training_data, verify_training_data

REQUEST_SCHEMA = "open-evals-dpo-data-request-v1"
RECORD_SCHEMA = "open-evals-dpo-data-v1"
_RECORD_LIMIT = RECORD_BYTES - 1024


def prepare_dpo_data(value: Any) -> dict[str, Any]:
    return prepare_training_data(value, method="dpo", record_limit=_RECORD_LIMIT)


def verify_dpo_data(value: Any) -> dict[str, Any]:
    return verify_training_data(value, method="dpo", prepare=prepare_dpo_data)
