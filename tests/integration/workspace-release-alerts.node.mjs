import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createRequire, registerHooks } from "node:module";
import { delimiter } from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const repo = new URL("../../", import.meta.url);
const url = path => new URL(path, repo).href;
const cwd = fileURLToPath(repo);
const require = createRequire(process.env.OPEN_EVALS_TEST_TYPESCRIPT_PATH ?? new URL("apps/web/package.json", repo));
const ts = require(process.env.OPEN_EVALS_TEST_TYPESCRIPT_PATH ?? "typescript");
const { renderToStaticMarkup } = require("react-dom/server");
const { Children } = require("react");
const data = code => `data:text/javascript,${encodeURIComponent(code)}`;
const authFile = "apps/web/lib/auth.ts";
const route = "apps/web/app/(product)/evals/release-alerts/page.tsx";
const state = globalThis.workspaceReleaseAlertTest = {};
const imports = {
  "@open-evals/core": data(["auth", "hash", "strict-json", "workspace-engine-run"]
    .map(name => `export * from '${url(`packages/core/src/${name}.ts`)}';`).join("\n")),
  "@open-evals/adapters": url("packages/adapters/src/engine-worker.ts"),
  "@/lib/release-alerts": url("apps/web/lib/release-alerts.ts"),
  "@/lib/loaders": data(`export const loadEvals = () => ({
    status: "ready", data: { datasets: [], scenarios: [], evalSets: [], benchmarks: [] },
  });`),
  "@/lib/supabase/server": data("export const getSupabaseServerClient = () => null, hasSupabaseConfig = () => false;"),
  "@open-evals/db": data(`export const ensureWorkspaceForHostedUser = () => { throw new Error("unexpected Supabase call"); };
    export const isDatabaseUnavailable = () => false;
    export const findApiKeyByHash = () => ({ id: "fixture", workspaceId: "ws-alerts", scopes: ["admin"] });`),
  "next/headers": data(`export const headers = () => new Headers(globalThis.workspaceReleaseAlertTest.headers);
    export const cookies = () => ({ get: () => globalThis.workspaceReleaseAlertTest.cookie });`),
  "next/link": data(`import { createElement } from "${pathToFileURL(require.resolve("react"))}";
    export default props => createElement("a", props);`),
  "lucide-react": data(`const Icon = () => null;
    export const AlertTriangle = Icon, ArrowRight = Icon, Code2 = Icon, Database = Icon, Inbox = Icon, LogIn = Icon, Layers3 = Icon, ListChecks = Icon;`),
};
const packages = new Map(["react/jsx-runtime", "react-dom", "next/navigation"]
  .map(name => [name, pathToFileURL(require.resolve(name)).href]));
const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (Object.hasOwn(imports, specifier)) return next(imports[specifier], context);
    if (specifier.startsWith(repo.href) && /\.tsx?$/.test(specifier)) {
      return { url: specifier, shortCircuit: true };
    }
    if (packages.has(specifier)) return next(packages.get(specifier), context);
    if (context.parentURL?.startsWith(repo.href) && /^\.\.?\//.test(specifier) && !/\.[mt]?[jt]sx?$/.test(specifier)) {
      const extension = /\/(components|acknowledge-button)$/.test(specifier) ? ".tsx" : ".ts";
      return { url: new URL(specifier + extension, context.parentURL).href, shortCircuit: true };
    }
    return next(specifier, context);
  },
  load(file, context, next) {
    if (!file.startsWith(repo.href) || !/\.tsx?$/.test(file)) return next(file, context);
    const name = fileURLToPath(file).slice(cwd.length);
    let source;
    try {
      source = readFileSync(new URL(file), "utf8");
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      const options = { cwd, encoding: "utf8", maxBuffer: 256 * 1024 };
      assert.equal(execFileSync("git", ["ls-files", "-t", "--", name], options).trimEnd(), "S " + name);
      source = execFileSync("git", ["show", ":" + name], options);
    }
    return { format: "module", shortCircuit: true, source: ts.transpileModule(source, {
      fileName: name, compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
    }).outputText };
  },
});

const { createSessionCookie } = await import(url(authFile));
const { default: renderPage } = await import(url(route));
const { default: renderEvals } = await import(url("apps/web/app/(product)/evals/page.tsx"));
const { getReleaseAlertBinding } = await import(imports["@/lib/release-alerts"]);
hooks.deregister();

function find(element, type) {
  if (element?.type === type) return element;
  for (const child of Children.toArray(element?.props?.children)) {
    const found = find(child, type);
    if (found) return found;
  }
}

test("release alert page and action bind workspace authority to the real worker", { timeout: 25000 }, async t => {
  const paths = ["python/open_evals_engine/src", "python/open_evals_engine/tests"].map(path => fileURLToPath(url(path)));
  const worker = spawn(process.env.OPEN_EVALS_PYTHON ?? "python3.12", ["-c", `
import json
import select
import sys
from test_release_terminal_api import TerminalReleaseWorkerTests, TOKEN, create_app, make_local_server
from test_release_suite_window import fixture as scheduled_window, CLOSE
from open_evals_engine.comparison.release_terminal import seal_terminal_release, commit_terminal_release

fixture = TerminalReleaseWorkerTests()
fixture.setUp()
try:
    window, _, _, evidence = scheduled_window()
    archive = seal_terminal_release({
        **fixture.request, "release_id": window["release_id"],
        "observed_at_ms": CLOSE, "evidence": evidence,
    })
    commit_terminal_release(archive, expected_fingerprint=archive["fingerprint"], root=fixture.outbox, policy=fixture.policy)
    app = create_app(TOKEN, alert_outbox=fixture.outbox, alert_policy=fixture.policy_file, alert_operator_id="reviewer-ui")
    with make_local_server(0, app, 2) as server:
        print(json.dumps({"origin": f"http://127.0.0.1:{server.server_port}", "token": TOKEN,
                          "scope": fixture.policy["scope"], "policyFingerprint": fixture.request["policy_fingerprint"]}), flush=True)
        server.timeout = 0.1
        while not select.select([sys.stdin], [], [], 0)[0]:
            server.handle_request()
finally:
    fixture.doCleanups()
`], { cwd, env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1", PYTHONPATH: paths.join(delimiter) } });
  const closed = once(worker, "close");
  t.after(async () => {
    worker.stdin.end();
    await closed;
  });
  let stderr = "";
  worker.stderr.on("data", chunk => { stderr += chunk; });
  const [line] = await Promise.race([
    once(createInterface({ input: worker.stdout }), "line", { signal: AbortSignal.timeout(10000) }),
    closed.then(() => { throw new Error(stderr || "Worker exited before listening"); }),
  ]);
  const { origin, token, scope, policyFingerprint } = JSON.parse(line);
  const config = { workspaceId: "ws-alerts", operatorId: "reviewer-ui", scope, policyFingerprint };
  const env = {
    AUTH_MODE: "hosted", AUTH_SECRET: "signed-release-alert-session-fixture", API_KEY_PEPPER: "fixture-pepper",
    NODE_ENV: "production", OPEN_EVALS_ENGINE_ORIGIN: origin, OPEN_EVALS_ENGINE_TOKEN: token,
    OPEN_EVALS_RELEASE_ALERT_BINDING: JSON.stringify(config),
  };
  for (const [key, value] of Object.entries(env)) setEnv(t, key, value);
  const signIn = (fields = {}) => {
    state.headers = {};
    state.cookie = { value: createSessionCookie({ userId: config.operatorId, workspaceId: config.workspaceId, role: "admin", ...fields }) };
  };
  const page = (query = {}) => renderPage({ searchParams: Promise.resolve(query) });
  const html = async query => renderToStaticMarkup(await page(query));
  const denied = error => error.digest === "NEXT_HTTP_ERROR_FALLBACK;404";
  signIn({ workspaceId: "ws-other" });
  await assert.rejects(page(), denied);
  assert.doesNotMatch(renderToStaticMarkup(await renderEvals()), /href="\/evals\/release-alerts"/);
  signIn({ role: "editor" });
  await assert.rejects(page(), denied);
  signIn({ userId: "other-admin" });
  assert.equal(await getReleaseAlertBinding(), null);
  state.headers = { Authorization: "Bearer fixture-api-key" };
  await assert.rejects(page(), denied);
  process.env.AUTH_MODE = "local";
  assert.equal(await getReleaseAlertBinding(), null);
  process.env.AUTH_MODE = "hosted";
  signIn();
  assert.match(renderToStaticMarkup(await renderEvals()), /href="\/evals\/release-alerts"/);

  assert.match(await html({ after: "9007199254740992" }), /page cursor is invalid/);
  process.env.OPEN_EVALS_RELEASE_ALERT_BINDING = JSON.stringify({ ...config, scope: "wrong-policy-scope" });
  assert.match(await html(), /Release alerts are unavailable/);
  process.env.OPEN_EVALS_RELEASE_ALERT_BINDING = env.OPEN_EVALS_RELEASE_ALERT_BINDING;
  const pending = await page();
  const markup = renderToStaticMarkup(pending);
  assert.match(markup, /suite-window:[a-f0-9]{64}/);
  assert.match(markup, /Scheduled suite missed its deadline/);
  assert.match(markup, /Needs acknowledgment/);
  assert.match(markup, /Evidence references/);
  assert.ok(!markup.includes(token));
  const entry = Children.toArray(find(pending, "ol").props.children)[0];
  const form = find(entry.type(entry.props), "form");
  const body = new FormData();
  for (const field of Children.toArray(form.props.children).filter(child => child.type === "input")) {
    body.set(field.props.name, String(field.props.value));
  }
  signIn({ role: "viewer" });
  await assert.rejects(form.props.action(body), denied);
  signIn({ userId: "other-admin" });
  process.env.OPEN_EVALS_RELEASE_ALERT_BINDING = JSON.stringify({ ...config, operatorId: "other-admin" });
  await assert.rejects(form.props.action(body), error => error.digest.includes("?ack=unconfirmed"));
  const unconfirmed = await html({ ack: "unconfirmed" });
  assert.match(unconfirmed, /could not be confirmed/);
  assert.match(unconfirmed, /Needs acknowledgment/);
  signIn();
  process.env.OPEN_EVALS_RELEASE_ALERT_BINDING = env.OPEN_EVALS_RELEASE_ALERT_BINDING;
  await assert.rejects(form.props.action(body), error => error.digest === "NEXT_REDIRECT;push;/evals/release-alerts;307;"
    || error.digest === "NEXT_REDIRECT;replace;/evals/release-alerts;307;");
  const acknowledged = await html();
  assert.match(acknowledged, /Acknowledged by reviewer-ui/);
  assert.doesNotMatch(acknowledged, /name="idempotencyKey"/);
  const lastPage = await html({ after: "1" });
  assert.match(lastPage, /No routed alerts on this page/);
  assert.match(lastPage, /href="\/evals\/release-alerts"[^>]*>First page<\/a>/);

  // An outbox page can contain only cooldown-suppressed observations.
  const fetchOriginal = globalThis.fetch;
  t.mock.method(globalThis, "fetch", async (url, options) => {
    const page = await fetchOriginal(url, options).then(response => response.json());
    return Response.json({ ...page, alerts: [], next_sequence: 16, has_more: true });
  });
  const sparsePage = await html();
  assert.match(sparsePage, /No routed alerts on this page/);
  assert.match(sparsePage, /href="\/evals\/release-alerts\?after=16"/);
});

function setEnv(t, key, value) {
  const previous = process.env[key];
  process.env[key] = value;
  t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
}
