"""Exercise CLI server admission using a real paused gym subprocess."""

from __future__ import annotations

import json
import os
import subprocess
import sys
import time
import unittest
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from http.client import HTTPConnection
from io import BytesIO
from pathlib import Path
from queue import Empty, Queue
from tempfile import TemporaryDirectory
from threading import Thread
from unittest.mock import patch

from open_evals_engine.artifacts import encode_artifact
from open_evals_engine.worker_api import create_app
from test_gym_episode import agent_plan

PACKAGE = Path(__file__).resolve().parents[1]
TOKEN = "capacity-fixture-token-not-a-real-credential"


class WorkerRequestDeadlineTests(unittest.TestCase):
    def test_default_and_configured_deadlines_reach_the_child_process(self):
        for configured, expected in ((None, 15), (60, 60)):
            with self.subTest(configured=configured):
                app = create_app(TOKEN, request_timeout_seconds=configured)
                with patch("open_evals_engine.worker_api.subprocess.run") as child:
                    child.side_effect = subprocess.TimeoutExpired("engine", expected)
                    status = []
                    body = b"".join(app({
                        "PATH_INFO": "/v1/runs", "REQUEST_METHOD": "POST",
                        "HTTP_AUTHORIZATION": "Bearer " + TOKEN,
                        "CONTENT_TYPE": "application/json", "CONTENT_LENGTH": "2",
                        "wsgi.input": BytesIO(b"{}"),
                    }, lambda code, _: status.append(code)))
                    self.assertEqual(status, ["504 Gateway Timeout"])
                    self.assertEqual(json.loads(body), {"error": "engine_worker_timed_out"})
                    self.assertEqual(child.call_args.kwargs["timeout"], expected)

    def test_invalid_engine_request_deadlines_fail_before_listening(self):
        for value in (True, 0, 121, 30.1, "60"):
            with self.subTest(value=value), self.assertRaisesRegex(ValueError, "1–120"):
                create_app(TOKEN, request_timeout_seconds=value)


@contextmanager
def server(directory: Path, *, jobs: int, timeout: int):
    marker = directory / "started"
    release = directory / "release"
    (directory / "slow_capacity_agent.py").write_text(
        f"""
import os
import time
from contextlib import contextmanager
from pathlib import Path
from test_gym_episode import AGENT_ID, AGENT_PIN, agent_decision
from open_evals_engine.gym_episode import AgentBinding

@contextmanager
def open_agent():
    def choose(observation):
        Path({str(marker)!r}).write_text(str(os.getpid()))
        while not Path({str(release)!r}).exists():
            time.sleep(0.02)
        return agent_decision(observation)
    yield choose

AGENTS = {{AGENT_ID: AgentBinding(AGENT_PIN, "fixture", "counter", open_agent)}}
"""
    )
    env = {
        "PATH": os.defpath,
        "PYTHONPATH": os.pathsep.join(
            map(str, (PACKAGE / "src", PACKAGE / "tests", directory))
        ),
        "OPEN_EVALS_ENGINE_TOKEN": TOKEN,
    }
    with subprocess.Popen(
        [
            sys.executable,
            "-P",
            "-B",
            "-m",
            "open_evals_engine",
            "serve",
            "--port",
            "0",
            "--gym-registry",
            "test_gym_episode",
            "--gym-agent-registry",
            "slow_capacity_agent",
            "--gym-agent-timeout",
            str(timeout),
            "--max-jobs",
            str(jobs),
        ],
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
    ) as child:
        try:
            ready: Queue[bytes] = Queue()
            Thread(
                target=lambda: ready.put(child.stdout.readline()), daemon=True
            ).start()
            try:
                line = ready.get(timeout=10)
            except Empty as exc:
                raise TimeoutError(
                    "The local engine did not announce its port"
                ) from exc
            prefix = b"Open Evals Engine listening on 127.0.0.1:"
            assert line.startswith(prefix), line
            yield int(line.removeprefix(prefix)), marker, release
        finally:
            release.touch()
            if child.poll() is None:
                child.terminate()
                try:
                    child.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    child.kill()


def request(port: int, path: str, value=None, *, deadline: float = 5.0):
    connection = HTTPConnection("127.0.0.1", port, timeout=deadline)
    headers = {"Authorization": "Bearer " + TOKEN, "Content-Type": "application/json"}
    try:
        connection.request(
            "GET" if value is None else "POST",
            path,
            body=None if value is None else encode_artifact(value),
            headers=headers,
        )
        result = connection.getresponse()
        return result.status, json.loads(result.read())
    finally:
        connection.close()


class CapacityTests(unittest.TestCase):
    def test_long_gym_preserves_capabilities_and_rejects_excess_jobs(self):
        plan = json.loads((PACKAGE / "examples/deterministic-plan.json").read_text())
        with TemporaryDirectory(prefix="worker-capacity-") as folder:
            for jobs in (1, 2):
                with self.subTest(jobs=jobs):
                    directory = Path(folder) / str(jobs)
                    directory.mkdir()
                    with server(directory, jobs=jobs, timeout=20) as (
                        port,
                        started,
                        release,
                    ):
                        with ThreadPoolExecutor(max_workers=1) as pool:
                            episode = pool.submit(
                                request,
                                port,
                                "/v1/gym/agent-episodes",
                                agent_plan(),
                                deadline=22,
                            )
                            try:
                                expires = time.monotonic() + 8
                                while (
                                    not started.exists()
                                    and not episode.done()
                                    and time.monotonic() < expires
                                ):
                                    time.sleep(0.02)
                                self.assertTrue(started.exists())
                                status, inventory = request(port, "/v1/capabilities")
                                self.assertEqual(status, 200)
                                self.assertEqual(inventory["kind"], "engine")
                                self.assertFalse(episode.done())
                                outcome, payload = request(port, "/v1/runs", plan)
                                if jobs == 1:
                                    self.assertEqual(
                                        (outcome, payload),
                                        (503, {"error": "engine_worker_busy"}),
                                    )
                                else:
                                    self.assertEqual(outcome, 200)
                                    self.assertEqual(payload["decision"], "pass")
                                self.assertFalse(episode.done())
                            finally:
                                release.touch()
                            status, result = episode.result(timeout=10)
                            self.assertEqual(status, 200)
                            self.assertEqual(result["decision"], "pass")
                        self.assertEqual(request(port, "/v1/runs", plan)[0], 200)

    def test_gym_timeout_frees_the_slot_after_child_exit(self):
        plan = json.loads((PACKAGE / "examples/deterministic-plan.json").read_text())
        with TemporaryDirectory(prefix="worker-timeout-") as folder:
            with server(Path(folder), jobs=1, timeout=3) as (port, marker, _):
                self.assertEqual(
                    request(port, "/v1/gym/agent-episodes", agent_plan(), deadline=8),
                    (504, {"error": "engine_worker_timed_out"}),
                )
                self.assertTrue(marker.exists())
                pid = int(marker.read_text())
                if os.name == "posix":
                    with self.assertRaises(ProcessLookupError):
                        os.kill(pid, 0)
                self.assertEqual(request(port, "/v1/runs", plan)[0], 200)
