"""Package identity checks against temporary wheel and installed-layout fixtures."""

from __future__ import annotations

import base64
import csv
import io
import json
import os
import subprocess
import sys
import tempfile
import unittest
from hashlib import sha256
from pathlib import Path
from zipfile import ZipFile

from open_evals_engine import __version__
from open_evals_engine.artifacts import ArtifactError, encode_artifact
from open_evals_engine.distribution import (
    NAMESPACE,
    SOURCE_LOCK_ENV,
    SOURCE_LOCK_EXIT,
    match_engine_wheel,
    pin_engine_source,
    pin_engine_wheel,
    verify_engine_source,
)

SOURCE = Path(__file__).resolve().parents[1] / "src"
INFO = f"{NAMESPACE}-{__version__}.dist-info"


class DistributionTests(unittest.TestCase):
    def setUp(self) -> None:
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.members = {
            path.relative_to(SOURCE).as_posix(): path.read_bytes()
            for path in (SOURCE / NAMESPACE).rglob("*.py")
        }
        self.members[f"{INFO}/METADATA"] = (
            f"Metadata-Version: 2.4\nName: open-evals-engine\nVersion: {__version__}\n"
            "Requires-Python: >=3.12\n\n"
        ).encode()
        self.members[f"{INFO}/WHEEL"] = (
            b"Wheel-Version: 1.0\nRoot-Is-Purelib: true\nTag: py3-none-any\n\n"
        )
        self.refresh_record()

    def refresh_record(self) -> None:
        record = io.StringIO()
        writer = csv.writer(record)
        for name, payload in sorted(self.members.items()):
            if name == f"{INFO}/RECORD":
                continue
            fingerprint = (
                base64.urlsafe_b64encode(sha256(payload).digest()).decode().rstrip("=")
            )
            writer.writerow([name, f"sha256={fingerprint}", len(payload)])
        writer.writerow([f"{INFO}/RECORD", "", ""])
        self.members[f"{INFO}/RECORD"] = record.getvalue().encode()

    def wheel(self) -> Path:
        path = self.root / f"{NAMESPACE}-{__version__}-py3-none-any.whl"
        with ZipFile(path, "w") as archive:
            for name, payload in self.members.items():
                archive.writestr(name, payload)
        return path

    def fixture(self) -> Path:
        package_root = self.root / "site-packages"
        for name, payload in self.members.items():
            path = package_root / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(payload)
        return package_root

    def attest(
        self,
        root: Path,
        pin: dict,
        *,
        shadow: bool = False,
        require_receipt: bool = False,
    ):
        script = """
import runpy, sys
required, pin, *paths = sys.argv[1:]
sys.path[:0] = paths
sys.argv[1:] = ['distribution-attest', pin]
if required == 'yes':
    sys.argv.append('--require-wheel-receipt')
runpy.run_module('open_evals_engine', run_name='__main__')
"""
        path = self.root / "pin.json"
        path.write_bytes(encode_artifact(pin))
        search = [str(SOURCE), str(root)] if shadow else [str(root)]
        return subprocess.run(
            [
                sys.executable,
                "-I",
                "-S",
                "-B",
                "-c",
                script,
                "yes" if require_receipt else "no",
                str(path),
                *search,
            ],
            check=False,
            capture_output=True,
            timeout=15,
        )

    def test_attestation_checks_loaded_origin_and_installed_bytes(self) -> None:
        pin = pin_engine_wheel(self.wheel())
        installed = self.fixture()
        result = self.attest(installed, pin)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(
            json.loads(result.stdout),
            {
                "verified": True,
                "distribution": "open-evals-engine",
                "version": __version__,
                "source_sha256": pin["source_sha256"],
                "origin": str(installed.resolve() / NAMESPACE),
            },
        )
        shadow = self.attest(installed, pin, shadow=True)
        self.assertEqual(shadow.returncode, 2)
        self.assertEqual(shadow.stderr.strip(), b"engine_import_origin_mismatch")
        drifted = installed / NAMESPACE / "aggregation" / "reporting.py"
        drifted.write_bytes(drifted.read_bytes() + b"\n# drift\n")
        result = self.attest(installed, pin)
        self.assertEqual(result.returncode, 2)
        self.assertEqual(result.stderr.strip(), b"engine_installed_source_mismatch")

    def test_pin_requires_a_complete_matching_wheel_record(self) -> None:
        self.members[f"{NAMESPACE}/aggregation/reporting.py"] += b"\n# drift\n"
        with self.assertRaisesRegex(ArtifactError, "engine_wheel_record_mismatch"):
            pin_engine_wheel(self.wheel())

    def test_wheel_accepts_the_yaml_extra_without_allowing_base_dependencies(self):
        key = f"{INFO}/METADATA"
        header = self.members[key].rstrip(b"\n") + b"\n"
        yaml = b'Provides-Extra: yaml\nRequires-Dist: PyYAML<7,>=6; extra == "yaml"\n'
        self.members[key] = header + yaml + b"\n"
        self.refresh_record()
        self.assertEqual(pin_engine_wheel(self.wheel())["version"], __version__)

        for dependency in (
            b"Requires-Dist: PyYAML<7,>=6\n",
            yaml + b"Requires-Dist: requests\n",
            yaml.replace(b'extra == "yaml"', b'extra != "yaml"'),
            yaml.replace(b'extra == "yaml"', b'extra == "yaml" or python_version >= "3"'),
            yaml.replace(b"<7", b"<8"),
            yaml.replace(b"Provides-Extra: yaml", b"Provides-Extra: other"),
        ):
            with self.subTest(dependency=dependency):
                self.members[key] = header + dependency + b"\n"
                self.refresh_record()
                with self.assertRaisesRegex(ArtifactError, "engine_wheel_contract_mismatch"):
                    pin_engine_wheel(self.wheel())

    def test_source_lock_requires_the_exact_modules_in_the_wheel(self) -> None:
        project = SOURCE.parent
        lock = pin_engine_source(project)
        wheel = self.wheel()
        self.assertEqual(match_engine_wheel(lock, wheel), pin_engine_wheel(wheel))
        self.assertEqual(
            lock["source_sha256"], pin_engine_wheel(wheel)["source_sha256"]
        )
        self.assertIn("pyproject.toml", lock["build_inputs"])
        lock["files"] = dict(lock["files"])
        lock["files"][f"{NAMESPACE}/new_module.py"] = "1" * 64
        with self.assertRaisesRegex(ArtifactError, "invalid_engine_source_lock"):
            match_engine_wheel(lock, wheel)
        lock["source_sha256"] = sha256(encode_artifact(lock["files"])).hexdigest()
        with self.assertRaisesRegex(ArtifactError, "engine_wheel_source_lock_mismatch"):
            match_engine_wheel(lock, wheel)

    def test_source_attestation_covers_build_inputs_and_loaded_code(self) -> None:
        lock = pin_engine_source(SOURCE.parent)
        digest = sha256(encode_artifact(lock)).hexdigest()
        verified = verify_engine_source(lock)
        self.assertEqual(verified["origin"], str((SOURCE / NAMESPACE).resolve()))
        self.assertEqual(verified["source_lock_sha256"], digest)
        self.assertEqual(verify_engine_source(digest), verified)
        wrong_build = {
            **lock,
            "build_inputs": {**lock["build_inputs"], "README.md": "0" * 64},
        }
        with self.assertRaisesRegex(ArtifactError, "engine_source_lock_mismatch"):
            verify_engine_source(wrong_build)

    def test_runtime_source_guard_rejects_a_mismatch_before_reading_input(self) -> None:
        command = [
            sys.executable,
            "-P",
            "-B",
            "-m",
            NAMESPACE,
            "run",
            str(self.root / "missing.json"),
        ]
        env = {**os.environ, "PYTHONPATH": str(SOURCE), SOURCE_LOCK_ENV: "0" * 64}
        result = subprocess.run(command, env=env, capture_output=True, timeout=15)
        self.assertEqual(result.returncode, SOURCE_LOCK_EXIT)
        self.assertEqual(result.stderr.strip(), b"engine_runtime_source_lock_mismatch")

    def test_strict_attestation_checks_wheel_receipt_and_loaded_bytes(self) -> None:
        pin = pin_engine_wheel(self.wheel())
        installed = self.fixture()
        receipt = installed / INFO / "direct_url.json"
        result = self.attest(installed, pin, require_receipt=True)
        self.assertEqual(result.returncode, 2)
        self.assertEqual(
            result.stderr.strip(), b"engine_installed_wheel_receipt_missing"
        )
        wheel_hash = pin["wheel_sha256"]
        wrong = "0" * 64
        wheel_url = "file:///staging%20area/open_evals_engine-0.1.0-py3-none-any.whl"
        modern = {"hashes": {"sha256": wheel_hash}}
        legacy = {"hash": "sha256=" + wheel_hash}
        for archive in (modern, legacy, {**modern, **legacy}):
            with self.subTest(archive=archive):
                receipt.write_bytes(
                    encode_artifact({"url": wheel_url, "archive_info": archive})
                )
                result = self.attest(installed, pin, require_receipt=True)
                self.assertEqual(result.returncode, 0, result.stderr)
                verified = json.loads(result.stdout)
                self.assertEqual(verified["wheel_sha256"], wheel_hash)
                self.assertEqual(verified["source_sha256"], pin["source_sha256"])
                self.assertNotIn("url", verified)
        for payload, error in (
            (
                {"url": wheel_url, "archive_info": {"hashes": {"sha256": wrong}}},
                b"engine_installed_wheel_mismatch",
            ),
            (
                {
                    "url": wheel_url,
                    "archive_info": {**modern, "hash": "sha256=" + wrong},
                },
                b"engine_installed_wheel_receipt_invalid",
            ),
            (
                {
                    "url": "https://artifacts.example/engine.tar.gz",
                    "archive_info": modern,
                },
                b"engine_installed_wheel_receipt_invalid",
            ),
            (
                {"url": "file:///source", "dir_info": {"editable": True}},
                b"engine_installed_wheel_receipt_invalid",
            ),
            (
                {"url": wheel_url, "archive_info": {}},
                b"engine_installed_wheel_receipt_invalid",
            ),
        ):
            with self.subTest(payload=payload):
                receipt.write_bytes(encode_artifact(payload))
                result = self.attest(installed, pin, require_receipt=True)
                self.assertEqual(result.returncode, 2)
                self.assertEqual(result.stderr.strip(), error)
                self.assertEqual(result.stdout, b"")
        receipt.write_bytes(b'{"url":"one","url":"two"}')
        result = self.attest(installed, pin, require_receipt=True)
        self.assertEqual(
            result.stderr.strip(), b"engine_installed_wheel_receipt_invalid"
        )
        receipt.write_bytes(encode_artifact({"url": wheel_url, "archive_info": modern}))
        module = installed / NAMESPACE / "batching.py"
        module.write_bytes(module.read_bytes() + b"\n# drift\n")
        result = self.attest(installed, pin, require_receipt=True)
        self.assertEqual(result.returncode, 2)
        self.assertEqual(result.stderr.strip(), b"engine_installed_source_mismatch")

    def test_worker_validates_the_subprocess_install_and_reports_its_wheel(
        self,
    ) -> None:
        pin = pin_engine_wheel(self.wheel())
        installed = self.fixture()
        pin_path = self.root / "pin.json"
        pin_path.write_bytes(encode_artifact(pin))
        receipt = installed / INFO / "direct_url.json"
        receipt.write_bytes(
            encode_artifact(
                {
                    "url": "file:///private/engine-0.1.0-py3-none-any.whl",
                    "archive_info": {"hashes": {"sha256": pin["wheel_sha256"]}},
                }
            )
        )
        script = """
import json, sys
sys.path.insert(0, sys.argv[1])
from open_evals_engine.worker_api import create_app
token = "worker-distribution-fixture-not-a-credential"
app = create_app(token, distribution_pin=sys.argv[2])
request = {"REQUEST_METHOD": "GET", "PATH_INFO": "/v1/capabilities"}
statuses = []
def status(code, headers):
    statuses.append(code)
app(request, status)
request["HTTP_AUTHORIZATION"] = "Bearer " + token
body = b"".join(app(request, status))
print(json.dumps({"statuses": statuses, "inventory": json.loads(body)}))
"""
        base_environment = {"PATH": os.defpath, "PYTHONPATH": str(installed)}

        def launch(search):
            return subprocess.run(
                [
                    sys.executable,
                    "-P",
                    "-B",
                    "-c",
                    script,
                    str(installed),
                    str(pin_path),
                ],
                env={**base_environment, "PYTHONPATH": search},
                capture_output=True,
                check=False,
                timeout=15,
            )

        ready = launch(str(installed))
        self.assertEqual(ready.returncode, 0, ready.stderr)
        report = json.loads(ready.stdout)
        self.assertEqual(report["statuses"], ["401 Unauthorized", "200 OK"])
        inventory = report["inventory"]
        self.assertEqual(inventory["schema"], "open-evals-worker-capabilities-v2")
        self.assertEqual(
            inventory["distribution"],
            {
                "version": __version__,
                "sourceSha256": pin["source_sha256"],
                "wheelSha256": pin["wheel_sha256"],
            },
        )
        self.assertNotIn(b"file://", ready.stdout)
        self.assertNotIn(str(installed).encode(), ready.stdout)

        shadow = launch(os.pathsep.join((str(SOURCE), str(installed))))
        self.assertNotEqual(shadow.returncode, 0)
        self.assertIn(b"engine_worker_distribution_attestation_mismatch", shadow.stderr)
        self.assertEqual(shadow.stdout, b"")

        receipt.unlink()
        rejected = launch(str(installed))
        self.assertNotEqual(rejected.returncode, 0)
        self.assertIn(b"engine_installed_wheel_receipt_missing", rejected.stderr)
        self.assertEqual(rejected.stdout, b"")
