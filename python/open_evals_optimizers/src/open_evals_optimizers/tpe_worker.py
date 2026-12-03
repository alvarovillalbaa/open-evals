"""Use the indexed edit search protocol with the pinned Optuna engine."""

from .edit_worker import run_edit_worker
from .engines import run_tpe_official


def main() -> None:
    run_edit_worker("optuna", run_tpe_official)


if __name__ == "__main__":
    main()
