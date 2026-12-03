"""Use the indexed edit search protocol with the pinned SMAC engine."""

from .edit_worker import run_edit_worker
from .engines import run_smac_official


if __name__ == "__main__":
    run_edit_worker("smac", run_smac_official)
