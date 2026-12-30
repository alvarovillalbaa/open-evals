import json
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory

from open_evals_engine.calibration.local_preview import resolve_local_promptfoo_entry
from open_evals_engine.calibration.source_aliases import (
    read_archive_source_aliases,
    read_preview_source_aliases,
)


class CalibrationSourceAliasTests(unittest.TestCase):
    def test_host_run_format_and_exact_sealed_aliases_are_independent(self):
        sources = {
            "evaluator": "quality",
            "rows": {"private-row": "case-a"},
            "runs": {"slot-a": "native-run/one", "slot-b": "native-run/two"},
        }
        protocol = {
            "rows": {"case-a": "fixture"},
            "runs": [{"baseline": "slot-a", "candidate": "slot-b"}],
        }

        def is_run_id(run):
            return run in {"native-run/one", "native-run/two"}

        preview = read_preview_source_aliases(
            sources, slot="slot-a", is_run_id=is_run_id
        )
        archived = read_archive_source_aliases(
            sources, protocol=protocol, is_run_id=is_run_id
        )
        self.assertEqual(preview, archived)

        duplicate = {
            **sources,
            "runs": dict.fromkeys(sources["runs"], "native-run/one"),
        }
        with self.assertRaisesRegex(ValueError, "private calibration source aliases"):
            read_preview_source_aliases(duplicate, slot="slot-a", is_run_id=is_run_id)
        wrong_cohort = {**sources, "rows": {"private-row": "case-b"}}
        with self.assertRaisesRegex(ValueError, "exact reserved rows and runs"):
            read_archive_source_aliases(
                wrong_cohort, protocol=protocol, is_run_id=is_run_id
            )

    def test_pinned_entry_must_exist_inside_the_installed_package(self):
        with TemporaryDirectory() as directory:
            root = Path(directory).resolve()
            package = root / "promptfoo"
            package.mkdir()
            manifest = package / "package.json"
            binary = package / "runner.js"
            binary.touch()
            metadata = {"version": "0.124.0", "bin": {"promptfoo": "runner.js"}}
            manifest.write_text(json.dumps(metadata))
            self.assertEqual(resolve_local_promptfoo_entry(package, "0.124.0"), binary)
            with self.assertRaisesRegex(ValueError, "pinned installed Promptfoo"):
                resolve_local_promptfoo_entry(package, "0.121.17")
            (root / "outside.js").touch()
            metadata["bin"]["promptfoo"] = "../outside.js"
            manifest.write_text(json.dumps(metadata))
            with self.assertRaisesRegex(ValueError, "pinned installed Promptfoo"):
                resolve_local_promptfoo_entry(package, "0.124.0")
