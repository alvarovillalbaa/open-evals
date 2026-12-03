import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";

export async function verifyWorkspaceFixtureCampaign({ exportFile, workspaceCohorts, runCli, saveJson, startWorker, worker }) {
  const probe = JSON.parse(await readFile(join(worker, "apps/cli/examples/optimizer-probe/registry.json"), "utf8"));
  const common = { workspaceCohorts, expectedWorkspaceFixtureFingerprint: workspaceCohorts.fingerprint };
  const registrations = probe.campaigns.map(({ campaignId, driver, plan: { datasets: _, ...plan } }) => {
    const input = { ...common, campaignId, driverSha256: driver.sha256, plan };
    const bound = runCli(["system", "improvement-fixture-bind", "-"], input);
    assert.equal(bound.plan.workspaceFixtureFingerprint, workspaceCohorts.fingerprint);
    assert.deepEqual(bound.plan.datasets, workspaceCohorts.cohorts.planFields.datasets);
    return { input, bound, entry: { campaignId, plan: bound.plan, driver, workspaceFixtures: { file: exportFile } } };
  });
  const [control, beam] = registrations;
  const request = ({ reference: { campaignId, bindingFingerprint } }) => ({ campaignId, bindingFingerprint });
  const registryFile = (name, campaigns) => saveJson(name, { schema: "open-evals-improvement-registry-v1", campaigns });
  const improve = registry => ["system", "improve", "-", "--improvement-registry", registry];
  const registry = await registryFile("fixture-registry.json", registrations.map(({ entry }) => entry));
  const artifact = runCli(improve(registry), request(beam.bound));
  assert.equal(artifact.result.improved, true);
  assert.equal(artifact.plan.workspaceFixtureFingerprint, workspaceCohorts.fingerprint);
  const verification = { ...common, artifact, expectedArtifactFingerprint: artifact.fingerprint };
  const checked = runCli(["system", "improvement-fixture-verify", "-"], verification);
  assert.equal(checked.verified, true);
  assert.equal(checked.workspaceFixtureFingerprint, workspaceCohorts.fingerprint);
  assert.equal(checked.bindingFingerprint, beam.bound.reference.bindingFingerprint);

  const edited = structuredClone(common);
  edited.workspaceCohorts.sources[0].recordFingerprint = "0".repeat(64);
  const rejects = (args, input, code) => assert.throws(() => runCli(args, input),
    error => error.status !== 0 && code.test(error.stderr));
  rejects(["system", "improvement-fixture-bind", "-"], { ...beam.input, ...edited }, /invalid_improvement_workspace_fixtures/);
  rejects(["system", "improvement-fixture-verify", "-"], { ...verification, ...edited }, /invalid_improvement_workspace_fixtures/);
  rejects(["system", "improvement-fixture-verify", "-"], { ...verification, expectedArtifactFingerprint: "f".repeat(64) },
    /invalid_improvement_workspace_fixtures/);
  const { workspaceFixtures: absent, ...missing } = beam.entry;
  const missingRegistry = await registryFile("missing-fixture-registry.json", [missing]);
  rejects(improve(missingRegistry), request(beam.bound), /workspace fixture export file/);
  const changed = structuredClone(beam.entry);
  changed.plan.datasets.holdout[0].expected.value = 4;
  const changedRegistry = await registryFile("changed-fixture-registry.json", [changed]);
  rejects(improve(changedRegistry), request(beam.bound), /Workspace fixture evidence differs from the plan/);

  const { stableHash } = await import(pathToFileURL(join(worker, "packages/core/src/hash.ts")));
  const { fingerprint: _, ...otherOrigin } = structuredClone(workspaceCohorts);
  otherOrigin.sources[0].recordFingerprint = "e".repeat(64);
  otherOrigin.fingerprint = stableHash(otherOrigin, 64);
  const otherFile = await saveJson("other-export.json", otherOrigin);
  const other = runCli(["system", "improvement-fixture-bind", "-"], {
    ...beam.input, workspaceCohorts: otherOrigin, expectedWorkspaceFixtureFingerprint: otherOrigin.fingerprint,
  });
  const otherRegistry = await registryFile("other-fixture-registry.json", [
    control.entry, { ...beam.entry, plan: other.plan, workspaceFixtures: { file: otherFile } },
  ]);
  const study = treatment => ({
    schema: "open-evals-improvement-study-plan-v1",
    control: request(control.bound), treatment: request(treatment),
    maximumInvocations: 128, maximumBudgetMicrousd: 128,
  });
  const studyInput = plan => ({
    plan, expectedStudyFingerprint: runCli(["system", "improvement-study-plan", "-"], plan).studyFingerprint,
  });
  const select = file => ["system", "improvement-study-select", "-", "--improvement-registry", file];
  assert.ok(runCli(select(registry), studyInput(study(beam.bound))).fingerprint);
  rejects(select(otherRegistry), studyInput(study(other)), /incompatible_improvement_study_bindings/);

  const token = randomBytes(32).toString("hex");
  const server = startWorker(["system", "serve", "--improvement-registry", registry, "--port", "0"], { OPEN_EVALS_SYSTEM_TOKEN: token });
  const stopped = once(server, "close");
  const output = createInterface({ input: server.stdout });
  try {
    const [line] = await Promise.race([
      once(output, "line", { signal: AbortSignal.timeout(8000) }),
      stopped.then(() => assert.fail("System worker exited before listening")),
    ]);
    assert.match(line, /127\.0\.0\.1:\d+$/);
    const origin = "http://" + line.split(" ").at(-1);
    const post = async (path, value, authorization = token) => {
      const reply = await fetch(origin + "/v1/prompt-improvement/" + path, {
        method: "POST", body: JSON.stringify(value), signal: AbortSignal.timeout(8000),
        headers: { "content-type": "application/json", ...(authorization && { authorization: "Bearer " + authorization }) },
      });
      return { status: reply.status, body: await reply.json() };
    };
    assert.equal((await post("workspace-fixtures/bind", beam.input, "")).status, 401);
    assert.deepEqual(await post("workspace-fixtures/bind", beam.input), { status: 200, body: beam.bound });
    const run = await post("runs", request(beam.bound));
    assert.equal(run.status, 200);
    assert.deepEqual(run.body.plan, artifact.plan);
    assert.deepEqual(run.body.reference, artifact.reference);
    const callPayloads = ({ calls }) => calls.map(({ callSha256, text }) => [callSha256, text]).sort();
    assert.deepEqual(callPayloads(run.body), callPayloads(artifact));
    assert.equal(run.body.result.improved, true);
    assert.deepEqual(await post("workspace-fixtures/verify", verification), { status: 200, body: checked });
    const apiChecked = await post("workspace-fixtures/verify", {
      ...common, artifact: run.body, expectedArtifactFingerprint: run.body.fingerprint,
    });
    assert.deepEqual(apiChecked, { status: 200, body: { ...checked, fingerprint: run.body.fingerprint } });
    assert.equal((await post("workspace-fixtures/verify", { ...verification, ...edited })).status, 422);
  } finally {
    output.close();
    server.kill();
    await stopped;
  }
  return [
    "registered campaign and offline replay retained the exact workspace export",
    "changed export, missing proof, modified holdout and bad artifact pin rejected",
    "paired study required identical workspace evidence across arms",
    "authenticated worker matched CLI plan, calls and offline replay",
  ];
}
