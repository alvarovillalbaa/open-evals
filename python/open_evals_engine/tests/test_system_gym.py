"""Exercise a replayed multi-node graph as a registered gym policy."""

import json
import subprocess
import unittest
from contextlib import contextmanager
from copy import deepcopy
from hashlib import sha256
from pathlib import Path
from tempfile import TemporaryDirectory

from open_evals_engine.gym_episode import EnvironmentBinding, GymEpisodeRunner
from open_evals_engine.system_gym import system_gym_agent, system_gym_policy_pin
from open_evals_engine.worker_api import create_app
from test_gym_episode import ENVIRONMENTS as COUNTER_ENVIRONMENTS
from test_gym_episode import TOKEN, Counter, agent_plan
from test_gym_judgment import CLI, worker_call

GRAPH_COUNTER_ID = "fixture/graph-counter"
GRAPH_COUNTER_PIN = sha256(b"open-evals-test-graph-counter-v1").hexdigest()


class GraphCounter(Counter):
    def step(self, action):
        if action != {"label": "right", "guard": True}:
            raise ValueError("Expected a guarded move")
        return super().step(1)


@contextmanager
def open_graph_counter(task):
    yield GraphCounter(task)


ENVIRONMENTS = {
    **COUNTER_ENVIRONMENTS,
    GRAPH_COUNTER_ID: EnvironmentBinding(GRAPH_COUNTER_PIN, open_graph_counter),
}

DRIVER = """
export async function runSystemNode({node, evidence}) {
  let output;
  if (node.id === 'choose') {
    output = Math.min(...evidence.dependencies.map(item => item.output));
  } else {
    const {observation, step, history, previous_reward} = evidence.input;
    if (Object.keys(evidence.input).length !== 4 || history.length !== Math.min(step, 1) ||
        (step > 0 && (history[0].observation.value + history[0].action !== observation.value ||
        history[0].reward !== previous_reward))) throw new Error('Unexpected public history');
    output = node.id === 'distance' ? 9 - observation.value : Number(node.instructions);
  }
  return {adapter: node.adapter, provider: node.provider, model: node.model,
    requestId: crypto.randomUUID(), output, usage: {inputTokens: 2, outputTokens: 1}};
}
"""


def _graph(stride):
    nodes = []
    for identity, kind, instructions, dependencies in (
        ("distance", "llm", "Read public counter", []),
        ("policy", "agent", str(stride), []),
        ("choose", "agent", "Apply the bounded move", ["distance", "policy"]),
    ):
        nodes.append(
            {
                "id": identity,
                "kind": kind,
                "adapter": "fixture",
                "provider": "fixture",
                "model": "counter",
                "instructions": instructions,
                "dependsOn": dependencies,
                "reads": dependencies,
                "receiveInput": not dependencies,
                "output": {"type": "number"},
            }
        )
    return {
        "schema": "open-evals-system-plan-v2",
        "id": "counter-graph",
        "nodes": nodes,
        "outputs": ["choose"],
        "concurrency": 2,
        "checks": [
            {
                "id": "parallel",
                "kind": "parallel_overlap",
                "severity": "required",
                "nodes": ["distance", "policy"],
            },
        ],
    }


class SystemGymTests(unittest.TestCase):
    def test_dispatches_and_replays_only_the_pinned_graph_and_observed_input(self):
        with TemporaryDirectory(prefix="open-evals-system-gym-") as directory:
            root = Path(directory)
            (root / "driver.mjs").write_text(DRIVER, encoding="utf-8")
            registry = root / "registry.json"
            registry.write_text(
                json.dumps(
                    {
                        "schema": "open-evals-system-registry-v1",
                        "systems": [
                            {
                                "plan": _graph(stride),
                                "driver": {
                                    "module": "driver.mjs",
                                    "sha256": sha256(DRIVER.encode()).hexdigest(),
                                },
                            }
                            for stride in (1, 2)
                        ],
                    }
                ),
                encoding="utf-8",
            )

            def system(*args, data=None):
                result = subprocess.run(
                    [CLI, "system", *args, "--registry", registry],
                    input=data,
                    capture_output=True,
                    check=False,
                    timeout=15,
                )
                self.assertEqual(result.returncode, 0, result.stderr.decode())
                return result.stdout

            baseline, candidate = json.loads(system("list"))["systems"]
            policy = {
                "schema": "open-evals-system-gym-policy-v1",
                "system_id": baseline["systemId"],
                "binding_fingerprint": baseline["bindingFingerprint"],
                "output_id": "choose",
                "transport_fingerprint": "1" * 64,
                "max_calls": 2,
                "history_steps": 1,
            }
            archives = {}

            def retain(pin, raw):
                archives[pin] = json.loads(raw)

            def execute(payload):
                self.assertNotIn(b"private_fixture", payload)
                return system("run", "-", data=payload)

            binding = system_gym_agent(
                policy, execute=execute, retain=retain, system_verifier=CLI
            )
            plan = agent_plan()
            plan["task"]["private_fixture"] = "private text"
            plan["agent"] = {"id": "fixture/graph", **system_gym_policy_pin(policy)}
            plan["gate"]["max_agent_tokens"] = 18
            runner = GymEpisodeRunner(ENVIRONMENTS, agents={"fixture/graph": binding})
            record = runner.run_agent(plan)
            self.assertEqual(record["decision"], "pass")
            self.assertEqual(record["total_agent_tokens"], 18)
            self.assertEqual([step["action"] for step in record["steps"]], [1, 1])
            self.assertTrue(GymEpisodeRunner(ENVIRONMENTS).verify(record)["verified"])
            pins = [
                step["agent_receipt"]["request_id"].split("/")[1]
                for step in record["steps"]
            ]
            self.assertEqual(list(archives), pins)
            self.assertEqual(
                archives[pins[1]]["request"]["input"]["history"],
                [
                    {
                        "step": 0,
                        "observation": {"value": 7},
                        "action": 1,
                        "reward": -0.25,
                    }
                ],
            )

            app = create_app(TOKEN, system_verifier=CLI)
            path = "/v1/gym/episodes/system-policy/verify"
            verify = {
                "policy": policy,
                "record": record,
                "expected_fingerprint": record["fingerprint"],
                "artifacts": archives,
            }
            self.assertEqual(
                worker_call(app, "/v1/gym/system-policies/pin", policy),
                (200, system_gym_policy_pin(policy)),
            )
            self.assertEqual(worker_call(app, path, verify, authorized=False)[0], 401)
            status, evidence = worker_call(app, path, verify)
            self.assertEqual(status, 200, evidence)
            self.assertEqual(evidence["action_artifact_fingerprints"], pins)
            self.assertEqual(
                evidence["binding_fingerprint"], baseline["bindingFingerprint"]
            )
            self.assertEqual(evidence["episode_decision"], "pass")
            self.assertEqual(
                worker_call(app, path, {**verify, "artifacts": {}})[0], 422
            )
            self.assertEqual(
                worker_call(
                    app,
                    path,
                    {
                        **verify,
                        "policy": {
                            **policy,
                            "binding_fingerprint": candidate["bindingFingerprint"],
                        },
                    },
                )[0],
                422,
            )
            swapped = dict(zip(pins, reversed(archives.values()), strict=True))
            self.assertEqual(
                worker_call(app, path, {**verify, "artifacts": swapped})[0], 422
            )
            tampered = deepcopy(verify)
            tampered["artifacts"][pins[0]]["run"]["outputs"][0]["output"] = 2
            self.assertEqual(worker_call(app, path, tampered)[0], 422)

            candidate_archives = {}
            candidate_policy = {
                **policy,
                "binding_fingerprint": candidate["bindingFingerprint"],
            }
            variant = system_gym_agent(
                candidate_policy,
                execute=execute,
                system_verifier=CLI,
                retain=lambda pin, raw: candidate_archives.update(
                    {pin: json.loads(raw)}
                ),
            )
            candidate_plan = {
                **plan,
                "episode_id": "variant-episode",
                "agent": {
                    "id": "fixture/graph-variant",
                    **system_gym_policy_pin(candidate_policy),
                },
            }
            variant_record = GymEpisodeRunner(
                ENVIRONMENTS, agents={"fixture/graph-variant": variant}
            ).run_agent(candidate_plan)
            self.assertEqual([step["action"] for step in variant_record["steps"]], [2])
            status, verified_variant = worker_call(
                app,
                path,
                {
                    "policy": candidate_policy,
                    "record": variant_record,
                    "artifacts": candidate_archives,
                    "expected_fingerprint": variant_record["fingerprint"],
                },
            )
            self.assertEqual(status, 200, verified_variant)
            self.assertEqual(
                verified_variant["binding_fingerprint"], candidate["bindingFingerprint"]
            )
            release_plan = {
                "schema": "open-evals-gym-release-plan-v1",
                "baseline_agent": plan["agent"],
                "candidate_agent": candidate_plan["agent"],
                "absolute_threshold": 100,
                "maximum_regression": 0,
                "cases": [
                    {
                        "row_id": plan["row_id"],
                        "baseline_fingerprint": record["fingerprint"],
                        "candidate_fingerprint": variant_record["fingerprint"],
                    }
                ],
            }
            comparing = create_app(TOKEN, gym_registry="test_gym_episode")
            status, report = worker_call(
                comparing,
                "/v1/gym/releases/compare",
                {
                    "plan": release_plan,
                    "sources": {"baseline": [record], "candidate": [variant_record]},
                },
            )
            self.assertEqual(status, 200, report)
            self.assertEqual(report["decision"], "pass")
            self.assertEqual(
                report["report"]["cases"][0]["candidate"]["total_agent_tokens"], 9
            )

            def execute_other_binding(payload):
                request = json.loads(payload)
                request["bindingFingerprint"] = candidate["bindingFingerprint"]
                return system("run", "-", data=json.dumps(request).encode())

            def reject_storage(_pin, _raw):
                raise OSError("Fixture archive unavailable")

            for transport, archive in (
                (execute_other_binding, retain),
                (execute, reject_storage),
            ):
                with self.subTest(transport=transport.__name__):
                    mismatch = system_gym_agent(
                        policy,
                        execute=transport,
                        retain=archive,
                        system_verifier=CLI,
                    )
                    stopped = GymEpisodeRunner(
                        ENVIRONMENTS, agents={"fixture/graph": mismatch}
                    ).run_agent(plan)
                    self.assertEqual(stopped["decision"], "infrastructure_error")
                    self.assertEqual(stopped["steps"], [])
            self.assertEqual(list(archives), pins)
