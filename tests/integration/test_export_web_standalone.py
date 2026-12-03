import hashlib
import json
import subprocess
import sys
import tarfile
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory

EXPORTER = Path(__file__).resolve().parents[2] / "scripts/export-web-standalone.py"


class StandaloneExportTest(unittest.TestCase):
    def setUp(self):
        stage = TemporaryDirectory()
        self.addCleanup(stage.cleanup)
        self.root = Path(stage.name)
        self.web = self.root / "source/apps/web"
        self.build = self.web / ".next"
        self.bundle = self.build / "standalone"
        self.app = self.bundle / "apps/web"
        for path, content in (
            (self.build / "BUILD_ID", "build-a"),
            (self.app / ".next/BUILD_ID", "build-a"),
            (self.app / "server.js", "require('example')"),
            (
                self.bundle / "node_modules/.store/example/index.js",
                "module.exports = 1",
            ),
            (self.build / "static/chunks/example.js", "window.example = 1"),
            (
                self.build / "static/build-a/_buildManifest.js",
                "self.__BUILD_MANIFEST = {}",
            ),
            (self.web / "public/test.txt", "a public asset"),
        ):
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(content)
        (self.bundle / "node_modules/example").symlink_to(".store/example")
        self.out = self.root / "web.tar.gz"

    def run_export(self, out=None):
        return subprocess.run(
            [
                sys.executable,
                "-I",
                "-B",
                EXPORTER,
                "--web-dir",
                self.web,
                "--out",
                out or self.out,
            ],
            capture_output=True,
            text=True,
            timeout=30,
        )

    def test_round_trip_includes_the_server_assets_and_internal_package_link(self):
        run = self.run_export()
        self.assertEqual(run.returncode, 0, run.stderr)
        receipt = json.loads(run.stdout)
        raw = self.out.read_bytes()
        self.assertEqual(receipt["sha256"], hashlib.sha256(raw).hexdigest())
        self.assertEqual(receipt["bytes"], len(raw))
        self.assertEqual(receipt["buildId"], "build-a")
        self.assertEqual(self.out.stat().st_mode & 0o777, 0o600)
        with tarfile.open(self.out) as archive:
            target = self.root / "unpacked"
            archive.extractall(target, filter="data")
        self.assertEqual(
            (target / receipt["entryPoint"]).read_text(), "require('example')"
        )
        self.assertEqual(
            (target / "node_modules/example/index.js").read_text(), "module.exports = 1"
        )
        self.assertTrue((target / "apps/web/.next/static/chunks/example.js").is_file())
        self.assertEqual(
            (target / "apps/web/public/test.txt").read_text(), "a public asset"
        )
        second = self.root / "second.tar.gz"
        self.assertEqual(self.run_export(second).returncode, 0)
        self.assertEqual(second.read_bytes(), raw)
        self.assertEqual(self.run_export().returncode, 2)
        self.assertEqual(self.out.read_bytes(), raw)
        self.assertFalse((self.app / "public").exists())
        self.assertFalse((self.app / ".next/static").exists())

    def test_rejects_mixed_builds_outside_links_and_dotenv_before_publishing(self):
        build_id = self.app / ".next/BUILD_ID"
        link = self.bundle / "not-bundled.conf"
        dotenv = self.app / ".env.production"
        build_id.write_text("build-b")
        self.assertIn("same build", self.run_export().stderr)
        build_id.write_text("build-a")
        manifest = self.build / "static/build-a/_buildManifest.js"
        manifest.rename(manifest.with_name("stale.js"))
        self.assertIn("must contain", self.run_export().stderr)
        manifest.with_name("stale.js").rename(manifest)
        outside = self.root / "local-config"
        outside.write_text("fixture")
        link.symlink_to(outside)
        self.assertIn("leaves its exported directory", self.run_export().stderr)
        link.unlink()
        dotenv.write_text("FIXTURE=value")
        self.assertIn(
            "Runtime configuration cannot be exported", self.run_export().stderr
        )
        self.assertFalse(self.out.exists())
        self.assertEqual(
            sorted(path.name for path in self.root.iterdir()),
            ["local-config", "source"],
        )

    def test_rejects_a_dangling_output_link(self):
        target = self.root / "missing.tar.gz"
        self.out.symlink_to(target)
        self.assertEqual(self.run_export().returncode, 2)
        self.assertTrue(self.out.is_symlink())
        self.assertFalse(target.exists())


if __name__ == "__main__":
    unittest.main()
