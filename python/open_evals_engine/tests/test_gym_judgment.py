"""Replay scoped gym evidence through a registered graph judge."""

from __future__ import annotations

import io
import json
import os
import select
import shlex
import subprocess
import unittest
from copy import deepcopy
from contextlib import closing, contextmanager
from hashlib import sha256
from http.client import HTTPConnection
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Thread
from wsgiref.simple_server import WSGIRequestHandler, make_server

from open_evals_engine.artifacts import ArtifactError
from open_evals_engine.calibration.heldout import (
    SOURCE_PLAN_SCHEMA,
    fit_judge_threshold,
    prepare_blind_review,
    prepare_calibration_row,
    qualify_judge_threshold,
)
from open_evals_engine.comparison.release_evidence import (
    check_release_evidence,
    prepare_release_evidence,
)
from open_evals_engine.gym_episode import AgentBinding, GymEpisodeRunner, encode_episode
from open_evals_engine.gym_judgment import (
    gym_calibration_instrument,
    prepare_gym_judge_case,
    verify_gym_judgment,
)
from open_evals_engine.gym_release import compare_gym_release
from open_evals_engine.system_gym import system_gym_agent, system_gym_policy_pin
from open_evals_engine.worker_api import create_app
from test_gym_episode import (
    AGENTS,
    ENVIRONMENTS,
    REWARD_CANDIDATE_ID,
    REWARD_CANDIDATE_PIN,
    TOKEN,
    agent_plan,
    reward_study_plan,
    task_plan,
)
from test_release_evidence import mixed_fixture, replace_pair_source

ROOT = Path(__file__).resolve().parents[3]
CLI = Path(
    os.environ.get(
        "OPEN_EVALS_TEST_SYSTEM_VERIFIER", ROOT / "apps/cli/bin/open-evals.mjs"
    )
)
JUDGE = """
export async function judgeSystemEvidence({judge, rubric, evidence, recordPredicateRefusals}) {
  if (!/^(score|fail|abstain)$/.test(rubric) || evidence.length !== 2 ||
      !evidence.every(item => Number.isInteger(item.value))) {
    throw new Error('Fixture evidence unavailable');
  }
  if (rubric === 'abstain') throw new Error('Fixture judge unavailable');
  if (judge.provider === 'openai-decisions') {
    const { minimumConfidence, ...identity } = judge;
    const decision = recordPredicateRefusals ? {refusedQuestions: ['all_criteria_met']} : {
      passProbability: 0.99, evidenceConfidence: 0.1, selectedEvidenceId: 'after',
    };
    return {...identity, requestId: crypto.randomUUID(), usage: {inputTokens: 5, outputTokens: 1}, decision};
  }
  const fastMove = evidence[1].value - evidence[0].value > 1;
  return {...judge, requestId: crypto.randomUUID(), score: rubric === 'fail' || fastMove ? 30 : 100,
    rationale: 'The task requires single increments.',
    citations: [{evidenceId: 'after', quote: String(evidence[1].value)}]};
}
"""


def episode_request():
    plan = agent_plan()
    plan["task"]["private_fixture_note"] = "private fixture answer"
    record = GymEpisodeRunner(ENVIRONMENTS, agents=AGENTS).run_agent(plan)
    return {
        "record": record,
        "expected_fingerprint": record["fingerprint"],
        "view": {
            "schema": "open-evals-gym-evidence-view-v1",
            "start": 1,
            "end": 2,
            "selectors": [
                {"id": "before", "source": "before", "path": ["value"]},
                {"id": "after", "source": "after", "path": ["value"]},
                {"id": "move", "source": "action", "path": []},
            ],
        },
    }


def worker_call(app, path, value=None, *, authorized=True):
    raw = b"" if value is None else encode_episode(value, max_depth=48, sort_keys=False)
    result = []
    environ = {
        "PATH_INFO": path,
        "REQUEST_METHOD": "GET" if value is None else "POST",
        "CONTENT_TYPE": "application/json",
        "CONTENT_LENGTH": str(len(raw)),
        "wsgi.input": io.BytesIO(raw),
        **({"HTTP_AUTHORIZATION": "Bearer " + TOKEN} if authorized else {}),
    }
    body = b"".join(
        app(environ, lambda status, _headers: result.append(int(status[:3])))
    )
    return result[0], json.loads(body)


@contextmanager
def running_test_server(server):
    with server:
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            yield f"http://127.0.0.1:{server.server_port}"
        finally:
            server.shutdown()
            thread.join(timeout=5)


def run_unavailable_episode(plan):
    @contextmanager
    def open_unavailable():
        def fail(_observation):
            raise RuntimeError("Unavailable fixture policy")

        yield fail

    agent = plan["agent"]
    runner = GymEpisodeRunner(
        ENVIRONMENTS,
        agents={
            agent["id"]: AgentBinding(
                agent["fingerprint"],
                agent["provider"],
                agent["model"],
                open_unavailable,
            )
        },
    )
    return runner.run_agent(plan)


class GymJudgmentTests(unittest.TestCase):
    def test_project_only_explicit_public_scalar_values(self):
        source = episode_request()
        result = prepare_gym_judge_case(source)
        self.assertEqual(result["episode_fingerprint"], source["expected_fingerprint"])
        self.assertEqual(
            result["case"]["input"],
            {
                "turns": [
                    {"step": 1, "evidence": {"before": 8, "after": 9, "move": 1}},
                ]
            },
        )
        self.assertEqual(prepare_gym_judge_case(source), result)
        encoded = json.dumps(result)
        for hidden in (
            "private fixture answer",
            "private_reached",
            "agent_receipt",
            "total_reward",
        ):
            self.assertNotIn(hidden, encoded)
        alternate = deepcopy(source)
        alternate["view"]["start"] = 0
        self.assertNotEqual(
            prepare_gym_judge_case(alternate)["case"]["caseId"],
            result["case"]["caseId"],
        )

    def test_reject_unavailable_or_broad_projection_and_edited_archive(self):
        source = episode_request()
        for selector in (
            {"id": "hidden", "source": "final_state", "path": ["private_reached"]},
            {"id": "root", "source": "after", "path": []},
            {"id": "missing", "source": "before", "path": ["unobserved"]},
            {"id": "invalid", "source": "before", "path": ["\ud800"]},
        ):
            changed = deepcopy(source)
            changed["view"]["selectors"].append(selector)
            with (
                self.subTest(selector=repr(selector)),
                self.assertRaises(ArtifactError),
            ):
                prepare_gym_judge_case(changed)
        changed = deepcopy(source)
        changed["view"]["end"] = 3
        with self.assertRaisesRegex(ArtifactError, "invalid_gym_evidence_view"):
            prepare_gym_judge_case(changed)
        changed = deepcopy(source)
        changed["record"]["steps"][1]["observation"]["value"] = 100
        with self.assertRaisesRegex(ArtifactError, "gym_episode_evidence_mismatch"):
            prepare_gym_judge_case(changed)

    def test_replay_registered_judgment_through_the_engine_worker(self):
        source = episode_request()
        plain = create_app(TOKEN)
        path = "/v1/gym/episodes/judge-case"
        proof_path = "/v1/gym/episodes/judgment/verify"
        self.assertEqual(worker_call(plain, path, source, authorized=False)[0], 401)
        status, prepared = worker_call(plain, path, source)
        self.assertEqual(status, 200)
        self.assertEqual(prepare_gym_judge_case(source), prepared)
        self.assertEqual(worker_call(plain, proof_path, {})[0], 404)

        def system(*args, input=None, exit_code=0):
            child = subprocess.run(
                [CLI, "system", *args],
                input=input,
                capture_output=True,
                check=False,
                timeout=15,
            )
            self.assertEqual(
                child.returncode,
                exit_code,
                child.stderr.decode() or child.stdout.decode()[-900:],
            )
            return json.loads(child.stdout)

        with TemporaryDirectory(prefix="open-evals-gym-judge-") as folder:
            root = Path(folder)
            (root / "judge.mjs").write_text(JUDGE, encoding="utf-8")
            driver = {
                "module": "judge.mjs",
                "sha256": sha256(JUDGE.encode()).hexdigest(),
            }
            judge = {"adapter": "fixture", "provider": "fixture", "model": "grade"}
            plans = []
            for rubric in ("score", "fail", "abstain"):
                plans.append(
                    {
                        "schema": "open-evals-system-plan-v9",
                        "id": "gym-" + rubric,
                        "concurrency": 1,
                        "nodes": [],
                        "outputs": [],
                        "checks": [
                            {
                                "id": "move-quality",
                                "kind": "semantic",
                                "severity": "required",
                                "judge": judge,
                                "rubric": rubric,
                                "minimumScore": 80,
                                "evidence": [
                                    {
                                        "id": column,
                                        "source": {
                                            "kind": "case_input",
                                            "path": ["turns", 0, "evidence", column],
                                        },
                                    }
                                    for column in ("before", "after")
                                ],
                            }
                        ],
                    }
                )
            scorer = plans[0]["checks"][0]
            decisions = {
                "adapter": "decisions-fixture",
                "provider": "openai-decisions",
                "model": "fixture-decision",
                "minimumConfidence": 0.9,
            }
            plans.extend(
                {
                    **plans[0],
                    "id": name,
                    "schema": schema,
                    "checks": [check],
                    "concurrency": 2,
                }
                for name, schema, check in (
                    (
                        "gym-cascade",
                        "open-evals-system-plan-v12",
                        {**scorer, "judge": decisions, "fallbackJudge": judge},
                    ),
                    (
                        "gym-council",
                        "open-evals-system-plan-v9",
                        {
                            **scorer,
                            "council": [
                                {**judge, "id": "first"},
                                {**judge, "id": "second", "model": "second-vote"},
                            ],
                        },
                    ),
                )
            )
            registry = root / "registry.json"
            registry.write_text(
                json.dumps(
                    {
                        "schema": "open-evals-system-registry-v1",
                        "systems": [{"plan": plan, "driver": driver} for plan in plans],
                    }
                ),
                encoding="utf-8",
            )
            bindings = system("list", "--registry", registry)["systems"]
            app = create_app(TOKEN, system_verifier=CLI)
            status, capabilities = worker_call(app, "/v1/capabilities")
            self.assertEqual(status, 200)
            self.assertIn(
                proof_path, {route["path"] for route in capabilities["routes"]}
            )
            proofs = []
            for binding, expected in zip(
                bindings[:3], ("pass", "fail", "incomplete"), strict=True
            ):
                artifact = system(
                    "run",
                    "-",
                    "--registry",
                    registry,
                    input=json.dumps(
                        {
                            "systemId": binding["systemId"],
                            "bindingFingerprint": binding["bindingFingerprint"],
                            **prepared["case"],
                        }
                    ).encode(),
                    exit_code=0 if expected == "pass" else 3,
                )
                request = {
                    "projection": source,
                    "expected_case_fingerprint": prepared["fingerprint"],
                    "artifact": artifact,
                    "expected_artifact_fingerprint": artifact["fingerprint"],
                    "expected_binding_fingerprint": binding["bindingFingerprint"],
                }
                status, receipt = worker_call(app, proof_path, request)
                self.assertEqual(status, 200, receipt)
                self.assertEqual(receipt["decision"], expected)
                self.assertEqual(
                    receipt, verify_gym_judgment(request, system_verifier=CLI)
                )
                proofs.append(request)

            request = proofs[0]
            for binding, selections in zip(
                bindings[3:],
                (
                    [({"kind": "primary"}, None), ({"kind": "fallback"}, 1)],
                    [
                        ({"kind": "member", "memberId": "first"}, 1),
                        ({"kind": "member", "memberId": "second"}, 1),
                        ({"kind": "adjudicator"}, 1),
                    ],
                ),
                strict=True,
            ):
                artifact = system(
                    "run",
                    "-",
                    "--registry",
                    registry,
                    input=json.dumps(
                        {
                            **prepared["case"],
                            "systemId": binding["systemId"],
                            "bindingFingerprint": binding["bindingFingerprint"],
                        }
                    ).encode(),
                )
                if binding["systemId"] == "gym-cascade":
                    judgment = artifact["run"]["judgments"][0]
                    self.assertEqual(
                        judgment["fallback"]["primaryReceipt"]["decision"],
                        {"refusedQuestions": ["all_criteria_met"]},
                    )
                evidence = {
                    "judgment": {
                        **request,
                        "artifact": artifact,
                        "expected_artifact_fingerprint": artifact["fingerprint"],
                        "expected_binding_fingerprint": binding["bindingFingerprint"],
                    },
                    "check_id": "move-quality",
                    "group": "gym-stages",
                }
                path = "/v1/gym/episodes/calibration-case"
                status, final = worker_call(app, path, evidence)
                self.assertEqual(status, 200, final)
                self.assertEqual(final["observation"]["score"], 1)
                instruments = {final["instrument"]["prompt_sha256"]}
                for stage, score in selections:
                    projection = {**evidence, "stage": stage}
                    status, case = worker_call(app, path, projection)
                    self.assertEqual(status, 200, case)
                    self.assertEqual(case["observation"]["score"], score)
                    self.assertEqual(case["source_sha256"], final["source_sha256"])
                    self.assertEqual(
                        prepare_blind_review(case), prepare_blind_review(final)
                    )
                    if stage["kind"] == "fallback":
                        offline = subprocess.run(
                            [
                                CLI,
                                "engine",
                                "gym-calibration-case",
                                "-",
                                "--system-verifier",
                                CLI,
                            ],
                            input=encode_episode(
                                projection, max_depth=48, sort_keys=False
                            ),
                            capture_output=True,
                            check=False,
                            timeout=15,
                        )
                        self.assertEqual(offline.returncode, 0, offline.stderr.decode())
                        self.assertEqual(json.loads(offline.stdout), case)
                    instruments.add(case["instrument"]["prompt_sha256"])
                self.assertEqual(len(instruments), 1 + len(selections))
                for stage in (
                    {"kind": "member", "memberId": "absent"},
                    {"kind": "primary", "model": "wrong"},
                ):
                    self.assertEqual(
                        worker_call(app, path, {**evidence, "stage": stage})[0], 422
                    )

            self.assertEqual(
                worker_call(app, proof_path, request, authorized=False)[0], 401
            )
            self.assertEqual(
                worker_call(
                    app,
                    proof_path,
                    {
                        **request,
                        "expected_binding_fingerprint": bindings[1][
                            "bindingFingerprint"
                        ],
                    },
                )[0],
                422,
            )
            self.assertEqual(
                worker_call(
                    app, proof_path, {**request, "expected_case_fingerprint": "0" * 64}
                )[0],
                422,
            )
            for field in ("score", "input"):
                changed = deepcopy(request)
                if field == "score":
                    changed["artifact"]["run"]["judgments"][0]["receipt"]["score"] = 99
                else:
                    changed["artifact"]["request"]["input"]["turns"][0]["step"] = 0
                self.assertEqual(worker_call(app, proof_path, changed)[0], 422)
            with self.subTest("paired release uses replayed trajectory judgments"):
                self.check_gym_release(system, registry, bindings)
            with self.subTest("study binds judgment policy before episode dispatch"):
                self.check_gym_study(system, registry, bindings[0])
        if output := os.environ.get("OPEN_EVALS_TEST_GYM_JUDGMENT_EVIDENCE"):
            for name, request in zip(
                ("replay", "fail", "unavailable"), proofs, strict=True
            ):
                with (Path(output) / f"{name}.json").open("xb") as archive:
                    archive.write(
                        encode_episode(request, max_depth=48, sort_keys=False) + b"\n"
                    )

    def check_gym_release(self, system, registry, bindings):
        original = agent_plan()
        agents = {
            "baseline": original["agent"],
            "candidate": {
                **original["agent"],
                "id": REWARD_CANDIDATE_ID,
                "fingerprint": REWARD_CANDIDATE_PIN,
            },
        }
        runner = GymEpisodeRunner(ENVIRONMENTS, agents=AGENTS)
        episodes = {
            arm: runner.run_agent({**original, "episode_id": arm, "agent": agent})
            for arm, agent in agents.items()
        }
        self.assertEqual(
            [episode["decision"] for episode in episodes.values()], ["pass", "pass"]
        )
        row = original["row_id"]
        view = {**episode_request()["view"], "start": 0, "end": 1}
        view["selectors"] = view["selectors"][:2]
        sources = {arm: [episode] for arm, episode in episodes.items()}
        app = create_app(TOKEN, gym_registry="test_gym_episode", system_verifier=CLI)
        compare_path = "/v1/gym/releases/compare"
        verify_path = "/v1/gym/releases/verify"

        def comparison(binding, exit_codes):
            plan = {
                "schema": "open-evals-gym-release-plan-v3",
                "baseline_agent": agents["baseline"],
                "candidate_agent": agents["candidate"],
                "absolute_threshold": 100,
                "maximum_regression": 0,
                "judgment_policy": {
                    "binding_fingerprint": binding["bindingFingerprint"],
                    "view": view,
                },
                "reward_policy": {"maximum_case_drop": 0.25, "maximum_mean_drop": 0.25},
                "cases": [{"row_id": row}],
            }
            judgments = {}
            for (arm, episode), exit_code in zip(
                episodes.items(), exit_codes, strict=True
            ):
                projected = prepare_gym_judge_case(
                    {
                        "record": episode,
                        "expected_fingerprint": episode["fingerprint"],
                        "view": view,
                    }
                )
                artifact = system(
                    "run",
                    "-",
                    "--registry",
                    registry,
                    input=json.dumps(
                        {
                            "systemId": binding["systemId"],
                            "bindingFingerprint": binding["bindingFingerprint"],
                            **projected["case"],
                        }
                    ).encode(),
                    exit_code=exit_code,
                )
                judgments[arm] = {row: artifact}
                plan["cases"][0].update(
                    {
                        arm + "_fingerprint": episode["fingerprint"],
                        arm + "_judgment_fingerprint": artifact["fingerprint"],
                    }
                )
            return {"plan": plan, "sources": sources, "judgments": judgments}

        request = comparison(bindings[0], (0, 3))
        status, record = worker_call(app, compare_path, request)
        self.assertEqual(status, 200, record)
        self.assertEqual(record["decision"], "fail")
        self.assertEqual(record["report"]["reasons"], ["candidate_gym_judgment_failed"])
        self.assertEqual(record["report"]["candidate_pass_rate"], 100)
        self.assertEqual(record["report"]["reward"]["mean_delta"], 0.25)
        evidence = {
            "record": record,
            "expected_plan_fingerprint": record["plan_fingerprint"],
            "sources": sources,
            "judgments": request["judgments"],
        }
        self.assertEqual(
            worker_call(app, verify_path, evidence),
            (
                200,
                {
                    "verified": True,
                    "plan_fingerprint": record["plan_fingerprint"],
                    "fingerprint": record["fingerprint"],
                    "decision": "fail",
                },
            ),
        )

        reversed_request = deepcopy(request)
        for key in ("sources", "judgments"):
            reversed_request[key] = dict(
                zip(reversed(agents), request[key].values(), strict=True)
            )
        reversed_plan = reversed_request["plan"]
        reversed_plan["baseline_agent"], reversed_plan["candidate_agent"] = (
            agents["candidate"],
            agents["baseline"],
        )
        pins = reversed_plan["cases"][0]
        for suffix in ("fingerprint", "judgment_fingerprint"):
            a, b = "baseline_" + suffix, "candidate_" + suffix
            pins[a], pins[b] = pins[b], pins[a]
        status, passed = worker_call(app, compare_path, reversed_request)
        self.assertEqual(status, 200, passed)
        self.assertEqual(passed["decision"], "pass")
        with self.subTest("held-out gym qualification binds the view and the graph"):
            self.check_calibrated_release(
                system, registry, bindings[0], reversed_request, app
            )
        unavailable = comparison(bindings[2], (3, 3))
        status, blocked = worker_call(app, compare_path, unavailable)
        self.assertEqual(status, 200, blocked)
        self.assertEqual(blocked["report"]["reasons"], ["gym_judgment_incomplete"])

        for invalid in ("missing", "swap", "view", "binding", "tamper"):
            altered = deepcopy(request)
            if invalid == "missing":
                del altered["judgments"]
            elif invalid == "swap":
                wrong = altered["judgments"]["baseline"][row]
                altered["judgments"]["candidate"][row] = wrong
                altered["plan"]["cases"][0]["candidate_judgment_fingerprint"] = wrong[
                    "fingerprint"
                ]
            elif invalid == "view":
                altered["plan"]["judgment_policy"]["view"]["selectors"].pop()
            elif invalid == "binding":
                altered["plan"]["judgment_policy"]["binding_fingerprint"] = "0" * 64
            else:
                altered["judgments"]["candidate"][row]["run"]["judgments"][0][
                    "receipt"
                ]["score"] = 100
            with self.subTest(invalid=invalid):
                self.assertEqual(worker_call(app, compare_path, altered)[0], 422)
        plain = create_app(TOKEN, gym_registry="test_gym_episode")
        self.assertEqual(worker_call(plain, compare_path, request)[0], 422)
        with self.assertRaisesRegex(
            ArtifactError, "gym_release_system_verifier_required"
        ):
            compare_gym_release(request, runner)

        draft, combined = mixed_fixture()
        target = "another-target"
        draft["comparison_plans"][target] = {
            "kind": "gym",
            "plan_fingerprint": record["plan_fingerprint"],
        }
        combined.update(prepare_release_evidence(draft))
        combined["comparisons"][target] = {
            **evidence,
            "expected_record_fingerprint": record["fingerprint"],
        }
        path = "/v1/release/evidence/check"
        status, release = worker_call(app, path, combined)
        self.assertEqual(status, 200, release)
        self.assertEqual(release["comparisons"][target]["decision"], "fail")
        shared_pin = request["judgments"]["candidate"][row]["fingerprint"]
        combined["calibrations"]["judge-a"] = replace_pair_source(
            combined["calibrations"]["judge-a"], shared_pin
        )
        self.assertEqual(worker_call(app, path, combined)[0], 422)
        with self.assertRaisesRegex(
            ArtifactError, "calibration_release_cohort_overlap"
        ):
            check_release_evidence(
                combined, load_gym_runner=lambda: runner, system_verifier=CLI
            )

    def check_graph_gym_gate(
        self, system, judge_registry, judge, qualified, *, matched
    ):
        from test_system_gym import (
            DRIVER,
            ENVIRONMENTS as graph_environments,
            GRAPH_COUNTER_ID,
            GRAPH_COUNTER_PIN,
            _graph,
        )

        experiment = json.loads(
            (
                ROOT
                / "docs/results/2026/11-25/qualified-structural-graph-ab/replay.json"
            ).read_text()
        )
        arms = ("baseline", "candidate")
        retained = experiment["preparation"]["qualification"]["record"]["study"][
            "sources"
        ]
        graph_plans = (
            [retained[arm][0]["plan"] for arm in arms]
            if matched
            else [_graph(1), _graph(2)]
        )
        graphs = judge_registry.with_name("graphs.json")
        driver = graphs.with_name("counter.mjs")
        content = (
            (
                ROOT / "tests/integration/fixtures/structural-graph-driver.mjs"
            ).read_bytes()
            if matched
            else DRIVER.encode()
        )
        driver.write_bytes(content)
        graphs.write_text(
            json.dumps(
                {
                    "schema": "open-evals-system-registry-v1",
                    "systems": [
                        {
                            "plan": graph,
                            "driver": {
                                "module": driver.name,
                                "sha256": sha256(content).hexdigest(),
                            },
                        }
                        for graph in graph_plans
                    ],
                }
            ),
            encoding="utf-8",
        )
        plan = deepcopy(qualified["plan"])
        case = plan["cases"][0]
        actions, sources, judgments = {}, {}, {}
        template = agent_plan()
        template["gate"]["max_agent_tokens"] = 18
        if matched:
            template["fixture"] = {
                "id": GRAPH_COUNTER_ID,
                "fingerprint": GRAPH_COUNTER_PIN,
            }
            del template["gate"]["max_agent_tokens"]
        bindings = system("list", "--registry", graphs)["systems"]
        for arm, graph, graph_plan in zip(arms, bindings, graph_plans, strict=True):
            policy = {
                "schema": "open-evals-system-gym-policy-v1",
                "system_id": graph["systemId"],
                "binding_fingerprint": graph["bindingFingerprint"],
                "output_id": graph_plan["outputs"][0],
                "transport_fingerprint": "1" * 64,
                "max_calls": 2,
                "history_steps": 1,
            }
            archives = {}
            agent = system_gym_agent(
                policy,
                execute=lambda raw: json.dumps(
                    system(
                        "run",
                        "-",
                        "--registry",
                        graphs,
                        input=raw,
                        exit_code=3 if matched and arm == "baseline" else 0,
                    )
                ).encode(),
                retain=lambda pin, raw: archives.update({pin: json.loads(raw)}),
                system_verifier=CLI,
            )
            identity = {"id": f"graph/{arm}", **system_gym_policy_pin(policy)}
            episode = GymEpisodeRunner(
                graph_environments, agents={identity["id"]: agent}
            ).run_agent({**template, "episode_id": f"graph-{arm}", "agent": identity})
            plan[arm + "_agent"] = identity
            case[arm + "_fingerprint"] = episode["fingerprint"]
            projected = prepare_gym_judge_case(
                {
                    "record": episode,
                    "expected_fingerprint": episode["fingerprint"],
                    "view": plan["judgment_policy"]["view"],
                }
            )["case"]
            judgment = system(
                "run",
                "-",
                "--registry",
                judge_registry,
                input=json.dumps(
                    {
                        **projected,
                        "systemId": judge["systemId"],
                        "bindingFingerprint": judge["bindingFingerprint"],
                    }
                ).encode(),
                exit_code=3 if not matched and arm == "candidate" else 0,
            )
            row = case["row_id"]
            case[arm + "_judgment_fingerprint"] = judgment["fingerprint"]
            sources[arm] = [episode]
            actions[arm] = {row: {"policy": policy, "artifacts": archives}}
            judgments[arm] = {row: judgment}

        evidence = {
            "sources": sources,
            "judgments": judgments,
            "calibration": qualified["calibration"],
        }
        record = compare_gym_release(
            {**evidence, "plan": plan},
            GymEpisodeRunner(graph_environments),
            system_verifier=CLI,
        )
        request = {
            "comparison": {
                **evidence,
                "record": record,
                "expected_plan_fingerprint": record["plan_fingerprint"],
            },
            "actions": actions,
        }

        def verify(value, exit_code):
            result = subprocess.run(
                [
                    os.sys.executable,
                    "-m",
                    "open_evals_engine",
                    "gym-graph-gate-verify",
                    "-",
                    "--gym-registry",
                    "test_system_gym",
                    "--system-verifier",
                    CLI,
                ],
                input=encode_episode(value, max_depth=52, sort_keys=False),
                capture_output=True,
                timeout=30,
                check=False,
            )
            self.assertEqual(result.returncode, exit_code, result.stderr.decode())
            return (
                json.loads(result.stdout) if exit_code == 0 else result.stderr.decode()
            )

        proof = verify(request, 0)
        self.assertEqual(proof["comparison_fingerprint"], record["fingerprint"])
        self.assertEqual(proof["decision"], "pass" if matched else "fail")
        self.assertEqual(
            proof["bindings"],
            {
                arm: {
                    "system_id": graph["systemId"],
                    "binding_fingerprint": graph["bindingFingerprint"],
                }
                for arm, graph in zip(arms, bindings, strict=True)
            },
        )
        if not matched:
            swapped = {
                **request,
                "actions": {**actions, "candidate": actions["baseline"]},
            }
            self.assertIn("system_gym_policy_pin_mismatch", verify(swapped, 2))
            missing = {**request, "actions": {**actions, "candidate": {}}}
            self.assertIn("invalid_gym_fields", verify(missing, 2))
        gated = {
            "schema": "open-evals-gym-gated-graph-continuation-v1",
            "history": [
                {
                    "experiment": experiment,
                    "gym": {
                        "evidenceJson": encode_episode(
                            request, max_depth=52, sort_keys=False
                        ).decode(),
                        "expectedComparisonFingerprint": record["fingerprint"],
                    },
                }
            ],
            "diagnosticCases": [
                {
                    "caseId": f"gym-restart-{i}",
                    "inputFingerprint": sha256(f'{{"row":{i}}}'.encode()).hexdigest(),
                }
                for i in (201, 202)
            ],
            "protectedHoldout": [
                {
                    "caseId": f"gym-reserved-{i}",
                    "inputFingerprint": sha256(f'{{"row":{i}}}'.encode()).hexdigest(),
                }
                for i in (211, 212)
            ],
            "mutableComponents": [],
        }
        result = subprocess.run(
            [
                CLI,
                "system",
                "experiment-graph-continue",
                "-",
                "--gym-registry",
                "test_system_gym",
                "--system-verifier",
                CLI,
            ],
            input=json.dumps(gated).encode(),
            capture_output=True,
            timeout=30,
            check=False,
        )
        self.assertEqual(result.returncode, 0 if matched else 2, result.stderr.decode())
        if matched:
            seed = json.loads(result.stdout)["seed"]
            self.assertEqual(seed["arm"], "candidate")
            self.assertEqual(
                seed["gym"]["verificationFingerprint"], proof["fingerprint"]
            )
            self.assertEqual(
                seed["bindingFingerprint"],
                retained["candidate"][0]["reference"]["bindingFingerprint"],
            )
            if output := os.environ.get("OPEN_EVALS_TEST_GRAPH_GYM_EVIDENCE"):
                for name, data in (
                    (
                        "gym-replay.json",
                        gated["history"][0]["gym"]["evidenceJson"].encode(),
                    ),
                    ("gym-verification.json", encode_episode(proof)),
                    ("continuation.json", result.stdout.rstrip()),
                ):
                    with (Path(output) / name).open("xb") as archive:
                        archive.write(data + b"\n")
        else:
            self.assertEqual(
                result.stderr.decode().strip(),
                "invalid_prompt_experiment_graph-continue",
            )

    def check_calibrated_release(self, system, registry, binding, judged, app):
        runner = GymEpisodeRunner(ENVIRONMENTS)
        policy = judged["plan"]["judgment_policy"]
        check = "move-quality"
        case_path = "/v1/gym/episodes/calibration-case"
        compare_path = "/v1/gym/releases/compare"
        verify_path = "/v1/gym/releases/verify"

        witnesses = {}

        def project(record, group, label, artifact=None, *, stage=None):
            source = {
                "record": record,
                "expected_fingerprint": record["fingerprint"],
                "view": policy["view"],
            }
            projected = prepare_gym_judge_case(source)
            if artifact is None:
                artifact = system(
                    "run",
                    "-",
                    "--registry",
                    registry,
                    exit_code=0 if label == "pass" else 3,
                    input=json.dumps(
                        {
                            **projected["case"],
                            "systemId": binding["systemId"],
                            "bindingFingerprint": binding["bindingFingerprint"],
                        }
                    ).encode(),
                )
            request = {
                "judgment": {
                    "projection": source,
                    "expected_case_fingerprint": projected["fingerprint"],
                    "artifact": artifact,
                    "expected_artifact_fingerprint": artifact["fingerprint"],
                    "expected_binding_fingerprint": binding["bindingFingerprint"],
                },
                "check_id": check,
                "group": group,
                **({"stage": stage} if stage else {}),
            }
            status, case = worker_call(app, case_path, request)
            self.assertEqual(status, 200, case)
            self.assertEqual(case["schema"], "open-evals-gym-calibration-case-v1")
            self.assertEqual(case["observation"]["score"], int(label == "pass"))
            self.assertEqual(case["source_sha256"], artifact["fingerprint"])
            witnesses[case["source_sha256"]] = artifact
            self.assertEqual(
                worker_call(app, case_path, {**request, "check_id": "unknown"})[0], 422
            )
            evidence = prepare_blind_review(case)
            self.assertNotIn("observation", evidence)
            return prepare_calibration_row(
                {
                    "case": case,
                    "reviews": [
                        {
                            "id": f"{case['id']}-{i}",
                            "reviewer": f"test-reviewer-{i}",
                            "role": "primary",
                            "score": 0.95 if label == "pass" else 0.05,
                            "label": label,
                            "critical_failure": False,
                            "evidence_sha256": evidence["evidence_sha256"],
                        }
                        for i in (1, 2)
                    ],
                }
            )

        def fixture_rows(group, seed, *, stage=None):
            result = []
            for move in (1, 2):
                plan = {
                    **task_plan(),
                    "seed": seed,
                    "episode_id": f"{group}-{move}",
                    "task": {"goal": seed + move},
                }
                episode = runner.run_actions({"plan": plan, "actions": [move]})
                result.append(
                    project(
                        episode, group, "pass" if move == 1 else "fail", stage=stage
                    )
                )
            return result

        calibration, holdout = (
            fixture_rows("fit-gym", 10),
            fixture_rows("holdout-gym", 13),
        )
        instrument = calibration[0]["instrument"]

        def qualify(cal_rows, hold_rows, *, threshold=0.5):
            fit = fit_judge_threshold(
                {
                    "schema": SOURCE_PLAN_SCHEMA,
                    "instrument": cal_rows[0]["instrument"],
                    "policy": {
                        "thresholds": [threshold],
                        "minimum_labels_per_class": 1,
                        "minimum_class_coverage": 1,
                        "minimum_reference_coverage": 1,
                        "maximum_false_positive_rate": 0,
                        "maximum_false_negative_rate": 0,
                        "agreement_tolerance": 0.1,
                    },
                    "calibration_rows": cal_rows,
                    "holdout_manifest": [
                        {
                            key: row[key]
                            for key in (
                                "id",
                                "group",
                                "source_sha256",
                                "evidence_sha256",
                            )
                        }
                        for row in hold_rows
                    ],
                }
            )
            return qualify_judge_threshold(
                {
                    "fit": fit,
                    "fit_fingerprint": fit["fingerprint"],
                    "holdout_rows": hold_rows,
                }
            )

        def request(report, check_id=check):
            return {
                **judged,
                "plan": {
                    **judged["plan"],
                    "schema": "open-evals-gym-release-plan-v4",
                    "calibration": {check_id: report["fingerprint"]},
                },
                "calibration": {check_id: report},
            }

        qualifies = qualify(calibration, holdout)
        self.assertEqual(qualifies["decision"], "pass")
        for matched in (True, False):
            with self.subTest("replay the gym as an A/B gate", matched=matched):
                self.check_graph_gym_gate(
                    system, registry, binding, request(qualifies), matched=matched
                )
        qualified = request(qualifies)
        status, record = worker_call(app, compare_path, qualified)
        self.assertEqual(status, 200, record)
        self.assertEqual(record["decision"], "pass")
        self.assertEqual(
            record["report"]["calibration"],
            {check: {"fingerprint": qualifies["fingerprint"], "decision": "pass"}},
        )
        verifies = {
            key: qualified[key] for key in ("sources", "judgments", "calibration")
        }
        verifies.update(
            record=record, expected_plan_fingerprint=record["plan_fingerprint"]
        )
        self.assertEqual(
            worker_call(app, verify_path, verifies),
            (
                200,
                {
                    "verified": True,
                    "fingerprint": record["fingerprint"],
                    "plan_fingerprint": record["plan_fingerprint"],
                    "decision": "pass",
                },
            ),
        )
        incomplete = {
            key: value for key, value in qualified.items() if key != "calibration"
        }
        self.assertEqual(worker_call(app, compare_path, incomplete)[0], 422)
        edited = deepcopy(qualified)
        edited["calibration"][check]["decision"] = "fail"
        self.assertEqual(worker_call(app, compare_path, edited)[0], 422)
        self.assertEqual(
            worker_call(app, compare_path, request(qualifies, "other-check"))[0], 422
        )
        self.assertEqual(
            worker_call(
                app, compare_path, request(qualify(calibration, holdout, threshold=0.6))
            )[0],
            422,
        )

        different_view = deepcopy(policy["view"])
        different_view["selectors"].pop()
        different_instrument = gym_calibration_instrument(
            policy["binding_fingerprint"], different_view, check
        )
        self.assertNotEqual(different_instrument, instrument)
        redirected = [
            [
                {
                    **row,
                    "instrument": different_instrument,
                    "prediction": {**row["prediction"], **different_instrument},
                }
                for row in cohort
            ]
            for cohort in (calibration, holdout)
        ]
        self.assertEqual(
            worker_call(app, compare_path, request(qualify(*redirected)))[0], 422
        )
        before = judged["sources"]["baseline"][0]
        reused = project(
            before,
            "holdout-gym",
            "fail",
            judged["judgments"]["baseline"][before["plan"]["row_id"]],
        )
        self.assertEqual(
            worker_call(
                app, compare_path, request(qualify(calibration, [holdout[0], reused]))
            )[0],
            422,
        )

        false_negative = deepcopy(holdout)
        false_negative[0]["prediction"]["score"] = 0
        fails = qualify(calibration, false_negative)
        self.assertEqual(fails["decision"], "fail")
        failing = request(fails)
        status, blocked = worker_call(app, compare_path, failing)
        self.assertEqual(status, 200, blocked)
        self.assertEqual(blocked["report"]["reasons"], ["gym_calibration_gate_failed"])
        draft, combined = mixed_fixture()
        target = "another-target"
        draft["comparison_plans"][target] = {
            "kind": "gym",
            "plan_fingerprint": record["plan_fingerprint"],
        }
        combined.update(prepare_release_evidence(draft))
        combined["comparisons"][target] = {
            **verifies,
            "expected_record_fingerprint": record["fingerprint"],
        }
        status, aggregate = worker_call(app, "/v1/release/evidence/check", combined)
        self.assertEqual(status, 200, aggregate)
        self.assertEqual(aggregate["decision"], "pass")
        self.check_calibrated_study(
            system,
            registry,
            binding,
            qualified,
            record,
            failing,
            witnesses[calibration[0]["source_sha256"]],
            app,
        )

        primary = {"kind": "primary"}
        component_fit = fixture_rows("stage-fit", 71, stage=primary)
        component_holdout = fixture_rows("stage-holdout", 83, stage=primary)
        component = qualify(component_fit, component_holdout)
        self.assertEqual(component["decision"], "pass")
        component_holdout[0]["prediction"]["score"] = 0
        failed_component = qualify(component_fit, component_holdout)
        self.assertEqual(failed_component["decision"], "fail")

        def staged(report):
            final_pin, stage_pin = qualifies["fingerprint"], report["fingerprint"]
            return {
                **judged,
                "plan": {
                    **judged["plan"],
                    "schema": "open-evals-gym-release-plan-v5",
                    "calibration": [
                        {"check_id": check, "qualification_fingerprint": final_pin},
                        {
                            "check_id": check,
                            "qualification_fingerprint": stage_pin,
                            "stage": primary,
                        },
                    ],
                },
                "calibration": {final_pin: qualifies, stage_pin: report},
            }

        staged_request = staged(component)
        status, staged_record = worker_call(app, compare_path, staged_request)
        self.assertEqual(status, 200, staged_record)
        self.assertEqual(
            staged_record["schema"], "open-evals-gym-release-comparison-v5"
        )
        self.assertEqual(staged_record["decision"], "pass")
        self.assertEqual(
            staged_record["report"]["calibration"][component["fingerprint"]],
            {
                "fingerprint": component["fingerprint"],
                "decision": "pass",
                "check_id": check,
                "stage": primary,
            },
        )
        self.assertEqual(
            worker_call(
                app,
                verify_path,
                {
                    "record": staged_record,
                    "expected_plan_fingerprint": staged_record["plan_fingerprint"],
                    **{
                        key: staged_request[key]
                        for key in ("sources", "judgments", "calibration")
                    },
                },
            )[1]["fingerprint"],
            staged_record["fingerprint"],
        )
        staged_failure = staged(failed_component)
        status, blocked = worker_call(app, compare_path, staged_failure)
        self.assertEqual(status, 200, blocked)
        self.assertEqual(blocked["report"]["reasons"], ["gym_calibration_gate_failed"])
        for defect in (
            "duplicate",
            "no_final",
            "undeclared",
            "wrong_instrument",
            "missing_proof",
        ):
            changed = deepcopy(staged_request)
            pins = changed["plan"]["calibration"]
            if defect == "duplicate":
                pins.append(pins[-1])
            elif defect == "no_final":
                pins[0]["check_id"] = "other"
            elif defect == "undeclared":
                pins[1]["stage"] = {"kind": "fallback"}
            elif defect == "wrong_instrument":
                (
                    pins[0]["qualification_fingerprint"],
                    pins[1]["qualification_fingerprint"],
                ) = (
                    pins[1]["qualification_fingerprint"],
                    pins[0]["qualification_fingerprint"],
                )
            else:
                del changed["calibration"][component["fingerprint"]]
            with self.subTest(defect=defect):
                self.assertEqual(worker_call(app, compare_path, changed)[0], 422)
        self.check_graph_gym_gate(
            system, registry, binding, staged_request, matched=True
        )
        self.check_calibrated_study(
            system,
            registry,
            binding,
            staged_request,
            staged_record,
            staged_failure,
            witnesses[component_fit[0]["source_sha256"]],
            app,
        )

    def check_calibrated_study(
        self, system, registry, binding, release, comparison, failing, witness, app
    ):
        prefix = "/v1/gym/studies/"
        version = release["plan"]["schema"].rsplit("-", 1)[1]
        plan = reward_study_plan()
        plan.update(
            schema=f"open-evals-gym-study-plan-{version}",
            baseline_agent=release["plan"]["baseline_agent"],
            candidate_agent=release["plan"]["candidate_agent"],
            judgment_policy=release["plan"]["judgment_policy"],
            reward_policy=release["plan"]["reward_policy"],
            calibration=release["plan"]["calibration"],
            calibration_witness_fingerprint=witness["fingerprint"],
        )
        plan["cases"] = [plan["cases"][1]]
        evidence = {"calibration": release["calibration"], "binding_witness": witness}

        def schedule(study, **extra):
            status, pin = worker_call(app, prefix + "plan", study)
            self.assertEqual(status, 200, pin)
            return {
                "plan": study,
                "expected_plan_fingerprint": pin["plan_fingerprint"],
                "retained": [],
                **extra,
            }

        opened = schedule(plan, **evidence)
        status, ready = worker_call(app, prefix + "schedule", opened)
        self.assertEqual(status, 200, ready)
        self.assertEqual(ready["judge_cases"], [])
        self.assertEqual(len(ready["pending"]), 2)
        self.assertEqual(
            ready["admission"],
            {
                "witness_fingerprint": witness["fingerprint"],
                "calibration": comparison["report"]["calibration"],
            },
        )

        def engine(command, request):
            offline = subprocess.run(
                [
                    CLI,
                    "engine",
                    f"gym-study-{command}",
                    "-",
                    "--gym-registry",
                    "test_gym_episode",
                    "--system-verifier",
                    CLI,
                ],
                input=encode_episode(request, max_depth=48, sort_keys=False),
                capture_output=True,
                check=False,
                timeout=15,
            )
            self.assertEqual(offline.returncode, 0, offline.stderr.decode())
            return json.loads(offline.stdout)

        self.assertEqual(engine("schedule", opened), ready)
        missing = {key: value for key, value in opened.items() if key != "calibration"}
        bad = schedule(
            {**plan, "calibration": failing["plan"]["calibration"]},
            calibration=failing["calibration"],
            binding_witness=witness,
        )
        other_case = next(iter(release["judgments"]["baseline"].values()))
        unrelated = schedule(
            {**plan, "calibration_witness_fingerprint": other_case["fingerprint"]},
            calibration=evidence["calibration"],
            binding_witness=other_case,
        )
        for rejected in (
            missing,
            bad,
            unrelated,
            {**opened, "binding_witness": other_case},
        ):
            status, result = worker_call(app, prefix + "schedule", rejected)
            self.assertEqual(status, 422, result)
            self.assertNotIn("pending", result)
        if version == "v5":
            self.check_journaled_study(app, opened, bad, registry)
            self.check_split_worker_study(opened, bad, registry)
        no_verifier = create_app(TOKEN, gym_registry="test_gym_episode")
        self.assertEqual(worker_call(no_verifier, prefix + "schedule", opened)[0], 422)

        runner = GymEpisodeRunner(ENVIRONMENTS, agents=AGENTS)
        retained = []
        for job in ready["pending"]:
            episode = runner.run_agent(job["plan"])
            retained.append(
                {"record": episode, "expected_fingerprint": episode["fingerprint"]}
            )
        status, resumed = worker_call(
            app, prefix + "schedule", {**opened, "retained": retained[:1]}
        )
        self.assertEqual(status, 200, resumed)
        self.assertEqual(resumed["pending"], ready["pending"][1:])
        self.assertEqual(resumed["admission"], ready["admission"])
        self.assertEqual(resumed["judge_cases"], [])
        settled = {**opened, "retained": retained[::-1]}
        status, cases = worker_call(app, prefix + "schedule", settled)
        self.assertEqual(status, 200, cases)
        self.assertEqual(cases["pending"], [])
        self.assertEqual(
            [case["arm"] for case in cases["judge_cases"]], ["baseline", "candidate"]
        )
        artifacts, judged = {}, []
        jobs = cases["judge_cases"]
        for index in range(len(jobs)):
            job = jobs[0]
            arm, row = job["arm"], job["row_id"]
            artifact = system(
                "run",
                "-",
                "--registry",
                registry,
                exit_code=3 if arm == "baseline" else 0,
                input=json.dumps(
                    {
                        **job["projection"]["case"],
                        "systemId": binding["systemId"],
                        "bindingFingerprint": cases["binding_fingerprint"],
                    }
                ).encode(),
            )
            artifacts[arm] = {row: artifact}
            judged.append(
                {
                    "arm": arm,
                    "row_id": row,
                    "artifact": artifact,
                    "expected_fingerprint": artifact["fingerprint"],
                }
            )
            jobs = jobs[1:]
            if version == "v5":
                checkpoint = {**settled, "retained_judgments": judged[::-1]}
                status, archived = worker_call(app, prefix + "schedule", checkpoint)
                self.assertEqual(status, 200, archived)
                self.assertEqual(archived["pending"], [])
                self.assertEqual(archived["judge_cases"], jobs)
                self.assertEqual(archived["admission"], cases["admission"])
                self.assertEqual(
                    archived["completed_judgments"],
                    [
                        {
                            "arm": item["arm"],
                            "row_id": item["row_id"],
                            "fingerprint": item["expected_fingerprint"],
                            "decision": "fail" if item["arm"] == "baseline" else "pass",
                        }
                        for item in judged
                    ],
                )
                jobs = archived["judge_cases"]
                if index == 0:
                    self.assertEqual(engine("schedule", checkpoint), archived)
                    self.assertEqual(
                        worker_call(app, prefix + "collect", checkpoint)[0], 422
                    )
        judgment_evidence = {"judgments": artifacts}
        if version == "v5":
            first, second = judged
            edited = deepcopy(first)
            edited["artifact"]["run"]["judgments"][0]["receipt"]["score"] = 99
            for receipts in (
                [first, first],
                [{**first, "expected_fingerprint": "0" * 64}],
                [{**first, "row_id": "unrelated"}],
                [{**second, "arm": first["arm"]}],
                [edited],
            ):
                self.assertEqual(
                    worker_call(
                        app,
                        prefix + "schedule",
                        {**settled, "retained_judgments": receipts},
                    )[0],
                    422,
                )
            self.assertEqual(
                worker_call(
                    app, prefix + "schedule", {**opened, "retained_judgments": [first]}
                )[0],
                422,
            )
            judgment_evidence = {"retained_judgments": judged[::-1]}
        status, record = worker_call(
            app, prefix + "collect", {**settled, **judgment_evidence}
        )
        self.assertEqual(status, 200, record)
        self.assertEqual(record["schema"], f"open-evals-gym-study-record-{version}")
        self.assertEqual(record["decision"], "pass")
        self.assertEqual(record["admission"], ready["admission"])
        self.assertEqual(
            record["comparison"]["report"]["calibration"],
            ready["admission"]["calibration"],
        )
        verify = {
            "record": record,
            "expected_plan_fingerprint": record["plan_fingerprint"],
            **judgment_evidence,
            **evidence,
        }
        if version == "v5":
            self.assertEqual(
                worker_call(
                    app, prefix + "collect", {**settled, "judgments": artifacts}
                ),
                (200, record),
            )
            self.assertEqual(
                engine("verify", verify)["fingerprint"], record["fingerprint"]
            )
        self.assertEqual(
            worker_call(app, prefix + "verify", verify),
            (
                200,
                {
                    "verified": True,
                    "fingerprint": record["fingerprint"],
                    "decision": "pass",
                    "plan_fingerprint": record["plan_fingerprint"],
                },
            ),
        )
        self.assertEqual(
            worker_call(
                app,
                prefix + "verify",
                {**verify, "calibration": failing["calibration"]},
            )[0],
            422,
        )

        draft, combined = mixed_fixture()
        target = "another-target"
        draft["comparison_plans"][target] = {
            "kind": "gym-study",
            "plan_fingerprint": record["plan_fingerprint"],
        }
        combined.update(prepare_release_evidence(draft))
        combined["comparisons"][target] = {
            **verify,
            "expected_record_fingerprint": record["fingerprint"],
        }
        status, aggregate = worker_call(app, "/v1/release/evidence/check", combined)
        self.assertEqual(status, 200, aggregate)
        self.assertEqual(aggregate["decision"], "pass")
        if version == "v5":
            combined["calibrations"]["judge-a"] = replace_pair_source(
                combined["calibrations"]["judge-a"], judged[0]["expected_fingerprint"]
            )
            with self.assertRaisesRegex(
                ArtifactError, "calibration_release_cohort_overlap"
            ):
                check_release_evidence(
                    combined, load_gym_runner=lambda: runner, system_verifier=CLI
                )

        unavailable = run_unavailable_episode(ready["pending"][1]["plan"])
        outage = {
            **opened,
            "retained": [
                retained[0],
                {
                    "record": unavailable,
                    "expected_fingerprint": unavailable["fingerprint"],
                },
            ],
        }
        empty_judgments = (
            {"retained_judgments": []} if version == "v5" else {"judgments": None}
        )
        outage.update(empty_judgments)
        status, stopped = worker_call(app, prefix + "collect", outage)
        self.assertEqual(status, 200, stopped)
        self.assertEqual(stopped["decision"], "inconclusive")
        self.assertEqual(stopped["admission"], ready["admission"])
        status, unavailable_replay = worker_call(
            app, prefix + "verify", {**verify, "record": stopped, **empty_judgments}
        )
        self.assertEqual(status, 200, unavailable_replay)
        self.assertEqual(unavailable_replay["decision"], "inconclusive")

    def check_journaled_study(self, app, opened, unqualified, registry):
        import fcntl

        with TemporaryDirectory(prefix="open-evals-gym-journal-") as folder:
            root = Path(folder)
            journal = root / "study.sqlite"
            calls, saved = root / "calls", root / "received.json"
            verifier = root / "lost-response"
            cli = shlex.quote(str(CLI))
            verifier.write_text(
                '#!/bin/sh\nif [ "$1:$2" = system:run ]; then\n'
                f'    printf "called\\n" >> {shlex.quote(str(calls))}\n'
                f'    {cli} "$@" > {shlex.quote(str(saved))}\n'
                f'    exit 1\nfi\nexec {cli} "$@"\n',
                encoding="utf-8",
            )
            verifier.chmod(0o700)

            def execute(
                request,
                *,
                path=journal,
                system=CLI,
                jobs=128,
                exit_code=0,
                error=None,
                output=None,
            ):
                completed = subprocess.run(
                    [
                        CLI,
                        "engine",
                        "gym-study-execute",
                        "-",
                        "--execute",
                        "--journal",
                        path,
                        "--max-jobs",
                        str(jobs),
                        "--gym-registry",
                        "test_gym_episode",
                        "--gym-agent-registry",
                        "test_gym_episode",
                        "--system-verifier",
                        system,
                        "--system-registry",
                        registry,
                        *(["--out", output] if output is not None else []),
                    ],
                    input=encode_episode(request, max_depth=48, sort_keys=False),
                    capture_output=True,
                    timeout=30,
                    check=False,
                )
                self.assertEqual(
                    completed.returncode, exit_code, completed.stderr.decode()
                )
                if error:
                    self.assertIn(error, completed.stderr.decode())
                    self.assertEqual(completed.stdout, b"")
                    return None
                if output is not None and output.exists():
                    self.assertEqual(completed.stdout, b"")
                    self.assertEqual(output.stat().st_mode & 0o777, 0o600)
                    return json.loads(output.read_bytes())
                return json.loads(completed.stdout)

            execute(
                unqualified,
                path=root / "unqualified.sqlite",
                system=verifier,
                exit_code=2,
                error="gym_study_calibration_not_qualified",
            )
            self.assertFalse(calls.exists())

            output = root / "study-verify.json"
            partial = execute(opened, jobs=3, output=output)
            self.assertFalse(output.exists())
            self.assertEqual(
                partial,
                {
                    "status": "pending",
                    "plan_fingerprint": opened["expected_plan_fingerprint"],
                    "completed_episodes": 2,
                    "completed_judgments": 1,
                },
            )
            with journal.with_suffix(".sqlite.lock").open("r+b") as active:
                fcntl.flock(active, fcntl.LOCK_EX | fcntl.LOCK_NB)
                execute(opened, exit_code=2, error="gym_study_journal_busy")
            execute(
                unqualified, exit_code=2, error="gym_study_journal_plan_pin_mismatch"
            )

            execute(
                opened,
                system=verifier,
                exit_code=2,
                error="gym_study_judgment_dispatch_failed",
            )
            outcome = execute(opened, system=verifier, exit_code=2, output=output)
            self.assertFalse(output.exists())
            row = opened["plan"]["cases"][0]["row_id"]
            self.assertEqual(
                outcome,
                {
                    **partial,
                    "status": "needs_reconciliation",
                    "phase": "judgment",
                    "arm": "candidate",
                    "row_id": row,
                },
            )
            received = json.loads(saved.read_bytes())
            receipt = {
                "arm": "candidate",
                "row_id": row,
                "artifact": received,
                "expected_fingerprint": received["fingerprint"],
            }
            packet = execute(
                {**opened, "retained_judgments": [receipt]},
                system=verifier,
                output=output,
            )
            self.assertEqual(packet["record"]["decision"], "pass")
            reproduced = root / "replayed.json"
            self.assertEqual(
                packet, execute(opened, system=verifier, output=reproduced)
            )
            self.assertEqual(output.read_bytes(), reproduced.read_bytes())
            self.assertEqual(calls.read_text(encoding="utf-8"), "called\n")
            status, verified = worker_call(app, "/v1/gym/studies/verify", packet)
            self.assertEqual(status, 200, verified)
            self.assertEqual(verified["fingerprint"], packet["record"]["fingerprint"])

    def check_split_worker_study(self, opened, unqualified, registry):
        from urllib.parse import urlsplit

        system_token = "synthetic-split-system-worker-token"
        wheel_pin = os.environ.get("OPEN_EVALS_TEST_ENGINE_PIN")
        engine_requests, graph_requests = [], []
        settings = {"redirect": False, "changed_schedule": False}
        app = create_app(
            TOKEN,
            gym_registry="test_gym_episode",
            gym_agent_registry="test_gym_episode",
            system_verifier=CLI,
            distribution_pin=wheel_pin,
        )

        def engine_app(environ, start_response):
            path = environ["PATH_INFO"]
            engine_requests.append(path)
            if path != "/v1/gym/studies/preflight" or not settings["changed_schedule"]:
                return app(environ, start_response)
            response = json.loads(b"".join(app(environ, lambda *args: None)))
            response["pending"][0]["plan"]["seed"] += 1
            raw = encode_episode(response)
            start_response(
                "200 OK",
                [
                    ("Content-Type", "application/json"),
                    ("Content-Length", str(len(raw))),
                ],
            )
            return [raw]

        class QuietEngine(WSGIRequestHandler):
            def log_message(self, *_args):
                pass

        class SystemRelay(BaseHTTPRequestHandler):
            def log_message(self, *_args):
                pass

            def relay(self):
                if settings["redirect"]:
                    self.send_response(302)
                    self.send_header("Location", engine_origin + "/v1/capabilities")
                    self.end_headers()
                    return
                authorization = self.headers.get("Authorization", "")
                body = self.rfile.read(int(self.headers.get("Content-Length", "0")))
                with closing(
                    HTTPConnection("127.0.0.1", system_port, timeout=15)
                ) as connection:
                    connection.request(
                        self.command,
                        self.path,
                        body,
                        {
                            "Authorization": authorization,
                            "Content-Type": "application/json",
                        },
                    )
                    response = connection.getresponse()
                    raw = response.read()
                if self.path == "/v1/system-runs" and response.status == 200:
                    graph_requests.append(json.loads(raw))
                    if len(graph_requests) == 2:
                        self.close_connection = True
                        return
                self.send_response(response.status)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

            do_GET = relay
            do_POST = relay

        with (
            TemporaryDirectory(prefix="open-evals-split-gym-") as folder,
            subprocess.Popen(
                [
                    CLI,
                    "system",
                    "serve",
                    "--registry",
                    registry,
                    "--port",
                    "0",
                    *(["--distribution-pin", wheel_pin] if wheel_pin else []),
                ],
                env={**os.environ, "OPEN_EVALS_SYSTEM_TOKEN": system_token},
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
            ) as system,
        ):
            try:
                self.assertTrue(select.select([system.stdout], [], [], 10)[0])
                address = system.stdout.readline().decode().strip()
                self.assertIn("listening on 127.0.0.1:", address)
                system_port = int(address.rsplit(":", 1)[1])
                with (
                    running_test_server(
                        make_server(
                            "127.0.0.1", 0, engine_app, handler_class=QuietEngine
                        )
                    ) as engine_origin,
                    running_test_server(
                        ThreadingHTTPServer(("127.0.0.1", 0), SystemRelay)
                    ) as system_origin,
                ):
                    environment = {
                        **os.environ,
                        "OPEN_EVALS_ENGINE_ORIGIN": engine_origin,
                        "OPEN_EVALS_ENGINE_TOKEN": TOKEN,
                        "OPEN_EVALS_SYSTEM_ORIGIN": system_origin,
                        "OPEN_EVALS_SYSTEM_TOKEN": system_token,
                    }

                    def execute(
                        request,
                        *,
                        journal="study.sqlite",
                        maximum=128,
                        status=0,
                        error=None,
                        overrides=None,
                    ):
                        completed = subprocess.run(
                            [
                                CLI,
                                "engine",
                                "gym-study-execute",
                                "-",
                                "--workers",
                                "--execute",
                                "--journal",
                                Path(folder) / journal,
                                "--max-jobs",
                                str(maximum),
                            ],
                            input=encode_episode(
                                request, max_depth=48, sort_keys=False
                            ),
                            env={**environment, **(overrides or {})},
                            capture_output=True,
                            timeout=30,
                            check=False,
                        )
                        self.assertEqual(
                            completed.returncode, status, completed.stderr.decode()
                        )
                        if error:
                            self.assertIn(error, completed.stderr.decode())
                            self.assertFalse(completed.stdout)
                        return completed.stdout

                    execute(
                        unqualified,
                        journal="unqualified.sqlite",
                        status=2,
                        error="gym_study_engine_worker_http_422",
                    )
                    execute(
                        opened,
                        journal="unauthorized.sqlite",
                        status=2,
                        error="gym_study_system_worker_http_401",
                        overrides={"OPEN_EVALS_SYSTEM_TOKEN": "x" * 32},
                    )
                    settings["redirect"] = True
                    execute(
                        opened,
                        journal="redirect.sqlite",
                        status=2,
                        error="gym_study_system_worker_http_302",
                    )
                    settings["redirect"] = False
                    settings["changed_schedule"] = True
                    execute(
                        opened,
                        journal="changed.sqlite",
                        status=2,
                        error="gym_study_worker_schedule_mismatch",
                    )
                    settings["changed_schedule"] = False
                    self.assertEqual(engine_requests, ["/v1/gym/studies/preflight"] * 4)
                    self.assertEqual(graph_requests, [])

                    partial = json.loads(execute(opened, maximum=3))
                    self.assertEqual(partial["completed_episodes"], 2)
                    self.assertEqual(partial["completed_judgments"], 1)
                    execute(
                        opened, status=2, error="gym_study_system_worker_unavailable"
                    )
                    interrupted = json.loads(execute(opened, status=2))
                    self.assertEqual(interrupted["status"], "needs_reconciliation")
                    self.assertEqual(
                        (interrupted["phase"], interrupted["arm"]),
                        ("judgment", "candidate"),
                    )
                    self.assertEqual(len(graph_requests), 2)
                    original = graph_requests[1]
                    selector_ids = {
                        selector["id"]
                        for selector in opened["plan"]["judgment_policy"]["view"][
                            "selectors"
                        ]
                    }
                    self.assertEqual(set(original["request"]["input"]), {"turns"})
                    for turn in original["request"]["input"]["turns"]:
                        self.assertEqual(set(turn["evidence"]), selector_ids)
                    receipt = {
                        "arm": interrupted["arm"],
                        "row_id": interrupted["row_id"],
                        "artifact": original,
                        "expected_fingerprint": original["fingerprint"],
                    }
                    raw = execute({**opened, "retained_judgments": [receipt]})
                    packet = json.loads(raw)
                    self.assertEqual(packet["record"]["decision"], "pass")
                    self.assertEqual(execute(opened), raw)
                    self.assertEqual(engine_requests.count("/v1/gym/agent-episodes"), 2)
                    self.assertEqual(len(graph_requests), 2)
                    with closing(
                        HTTPConnection(
                            "127.0.0.1", urlsplit(engine_origin).port, timeout=15
                        )
                    ) as connection:
                        connection.request(
                            "POST",
                            "/v1/gym/studies/verify",
                            raw,
                            {
                                "Authorization": "Bearer " + TOKEN,
                                "Content-Type": "application/json",
                            },
                        )
                        response = connection.getresponse()
                        self.assertEqual(response.status, 200)
                        self.assertEqual(
                            json.loads(response.read())["fingerprint"],
                            packet["record"]["fingerprint"],
                        )
                    if wheel_pin:
                        pin = json.loads(Path(wheel_pin).read_bytes())
                        expected = {
                            "version": pin["version"],
                            "sourceSha256": pin["source_sha256"],
                            "wheelSha256": pin["wheel_sha256"],
                        }
                        for origin, token in (
                            (engine_origin, TOKEN),
                            (system_origin, system_token),
                        ):
                            with closing(
                                HTTPConnection(
                                    "127.0.0.1", urlsplit(origin).port, timeout=15
                                )
                            ) as connection:
                                connection.request(
                                    "GET",
                                    "/v1/capabilities",
                                    headers={"Authorization": "Bearer " + token},
                                )
                                response = connection.getresponse()
                                self.assertEqual(response.status, 200)
                                self.assertEqual(
                                    json.loads(response.read())["distribution"],
                                    expected,
                                )
            finally:
                if system.poll() is None:
                    system.terminate()
                    try:
                        system.wait(timeout=5)
                    except subprocess.TimeoutExpired:
                        system.kill()

    def check_gym_study(self, system, registry, binding):
        plan = reward_study_plan()
        plan["schema"] = "open-evals-gym-study-plan-v3"
        plan["cases"] = [plan["cases"][1]]
        plan["judgment_policy"] = {
            "binding_fingerprint": binding["bindingFingerprint"],
            "view": {**episode_request()["view"], "start": 0, "end": 1},
        }
        app = create_app(TOKEN, gym_registry="test_gym_episode", system_verifier=CLI)
        prefix = "/v1/gym/studies/"
        status, pin = worker_call(app, prefix + "plan", plan)
        self.assertEqual(status, 200, pin)
        request = {
            "plan": plan,
            "expected_plan_fingerprint": pin["plan_fingerprint"],
            "retained": [],
        }
        status, pending = worker_call(app, prefix + "schedule", request)
        self.assertEqual(status, 200, pending)
        self.assertEqual(pending["judge_cases"], [])
        self.assertEqual(
            [item["arm"] for item in pending["pending"]], ["baseline", "candidate"]
        )
        self.assertEqual(pending["binding_fingerprint"], binding["bindingFingerprint"])
        changed = deepcopy(request)
        changed["plan"]["judgment_policy"]["view"]["selectors"].pop()
        self.assertEqual(worker_call(app, prefix + "schedule", changed)[0], 422)
        impossible = deepcopy(plan)
        impossible["judgment_policy"]["view"]["end"] = plan["cases"][0]["max_steps"] + 1
        self.assertEqual(worker_call(app, prefix + "plan", impossible)[0], 422)

        runner = GymEpisodeRunner(ENVIRONMENTS, agents=AGENTS)
        retained = []
        for job in pending["pending"]:
            record = runner.run_agent(job["plan"])
            self.assertEqual(record["decision"], "pass")
            retained.append(
                {"record": record, "expected_fingerprint": record["fingerprint"]}
            )
        status, resumed = worker_call(
            app, prefix + "schedule", {**request, "retained": retained[:1]}
        )
        self.assertEqual(status, 200, resumed)
        self.assertEqual(resumed["pending"], pending["pending"][1:])
        self.assertEqual(resumed["judge_cases"], [])

        settled = {**request, "retained": retained[::-1]}
        status, schedule = worker_call(app, prefix + "schedule", settled)
        self.assertEqual(status, 200, schedule)
        self.assertEqual(schedule["pending"], [])
        self.assertEqual(len(schedule["judge_cases"]), 2)
        artifacts = {}
        for job in schedule["judge_cases"]:
            arm, row = job["arm"], job["row_id"]
            artifacts[arm] = {
                row: system(
                    "run",
                    "-",
                    "--registry",
                    registry,
                    input=json.dumps(
                        {
                            **job["projection"]["case"],
                            "systemId": binding["systemId"],
                            "bindingFingerprint": schedule["binding_fingerprint"],
                        }
                    ).encode(),
                    exit_code=0 if arm == "baseline" else 3,
                )
            }
        self.assertEqual(worker_call(app, prefix + "collect", settled)[0], 422)
        status, record = worker_call(
            app, prefix + "collect", {**settled, "judgments": artifacts}
        )
        self.assertEqual(status, 200, record)
        self.assertEqual(record["schema"], "open-evals-gym-study-record-v3")
        self.assertEqual(record["decision"], "fail")
        self.assertEqual(
            record["comparison"]["report"]["reasons"], ["candidate_gym_judgment_failed"]
        )
        self.assertEqual(record["comparison"]["report"]["candidate_pass_rate"], 100)
        self.assertEqual(record["comparison"]["report"]["reward"]["mean_delta"], 0.25)
        verify = {
            "record": record,
            "expected_plan_fingerprint": pin["plan_fingerprint"],
            "judgments": artifacts,
        }
        self.assertEqual(
            worker_call(app, prefix + "verify", verify),
            (
                200,
                {
                    **pin,
                    "verified": True,
                    "fingerprint": record["fingerprint"],
                    "decision": "fail",
                },
            ),
        )
        swapped = dict(baseline=artifacts["candidate"], candidate=artifacts["baseline"])
        self.assertEqual(
            worker_call(app, prefix + "verify", {**verify, "judgments": swapped})[0],
            422,
        )

        draft, combined = mixed_fixture()
        target = "another-target"
        draft["comparison_plans"][target] = {"kind": "gym-study", **pin}
        combined.update(prepare_release_evidence(draft))
        combined["comparisons"][target] = {
            **verify,
            "expected_record_fingerprint": record["fingerprint"],
        }
        status, mixed = worker_call(app, "/v1/release/evidence/check", combined)
        self.assertEqual(status, 200, mixed)
        self.assertEqual(mixed["impact_decision"], "pass")
        self.assertEqual(mixed["missing_comparisons"], [])
        self.assertEqual(mixed["missing_calibrations"], [])
        self.assertEqual(mixed["comparisons"]["confirmations"]["decision"], "pass")
        self.assertTrue(
            all(item["decision"] == "pass" for item in mixed["calibrations"].values())
        )
        self.assertEqual(mixed["decision"], "fail")
        self.assertEqual(
            mixed["comparisons"][target],
            {
                "kind": "gym-study",
                "decision": "fail",
                "source_fingerprint": record["fingerprint"],
            },
        )
        shared_pin = artifacts["candidate"][plan["cases"][0]["row_id"]]["fingerprint"]
        combined["calibrations"]["judge-a"] = replace_pair_source(
            combined["calibrations"]["judge-a"],
            shared_pin,
        )
        with self.assertRaisesRegex(
            ArtifactError, "calibration_release_cohort_overlap"
        ):
            check_release_evidence(
                combined, load_gym_runner=lambda: runner, system_verifier=CLI
            )

        down = run_unavailable_episode(pending["pending"][1]["plan"])
        interrupted = {
            **request,
            "retained": [
                retained[0],
                {"record": down, "expected_fingerprint": down["fingerprint"]},
            ],
        }
        status, schedule = worker_call(app, prefix + "schedule", interrupted)
        self.assertEqual(status, 200, schedule)
        self.assertEqual(schedule["judge_cases"], [])
        self.assertEqual(
            worker_call(
                app, prefix + "collect", {**interrupted, "judgments": artifacts}
            )[0],
            422,
        )
        status, record = worker_call(
            app, prefix + "collect", {**interrupted, "judgments": None}
        )
        self.assertEqual(status, 200, record)
        self.assertEqual(record["decision"], "inconclusive")
        self.assertEqual(
            record["unavailable_episodes"],
            [{"row_id": plan["cases"][0]["row_id"], "arm": "candidate"}],
        )
        self.assertEqual(
            worker_call(
                app, prefix + "verify", {**verify, "record": record, "judgments": None}
            ),
            (
                200,
                {
                    **pin,
                    "verified": True,
                    "decision": "inconclusive",
                    "fingerprint": record["fingerprint"],
                },
            ),
        )
