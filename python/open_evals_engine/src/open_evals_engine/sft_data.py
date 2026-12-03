"""Export reviewed single-turn examples for supervised fine-tuning."""

from typing import Any

from open_evals_engine.artifacts import RECORD_BYTES
from open_evals_engine.training_data import PREPARE_BYTES as PREPARE_BYTES
from open_evals_engine.training_data import VERIFY_BYTES as VERIFY_BYTES
from open_evals_engine.training_data import prepare_training_data, verify_training_data

REQUEST_SCHEMA = "open-evals-sft-data-request-v1"
RECORD_SCHEMA = "open-evals-sft-data-v1"
_RECORD_LIMIT = RECORD_BYTES - 1024


def prepare_sft_data(value: Any) -> dict[str, Any]:
    return prepare_training_data(value, method="sft", record_limit=_RECORD_LIMIT)


def verify_sft_data(value: Any) -> dict[str, Any]:
    return verify_training_data(value, method="sft", prepare=prepare_sft_data)
