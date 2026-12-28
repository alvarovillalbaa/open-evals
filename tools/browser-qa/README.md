# Browser QA

From the repository root, use Node 22 or later. This runner keeps its own
npm lockfile outside the pnpm workspace. Install the matching browser locally
or set `QA_CHROME_PATH` to an approved Chromium executable.

```sh
(cd tools/browser-qa && npm ci && npx playwright install chromium)
pnpm test:browser-qa
QA_ALLOWED_ORIGINS=http://127.0.0.1:8080 pnpm evals:browser
```

Open `http://127.0.0.1:4173`. Replace the example origin with the authorized
local or staging fixture. Use isolated synthetic data and keep the sandbox
enabled. No production writes or credential entry. Configure a private
`OPENAI_API_KEY` only for approved model discovery. It sends snapshots
and interaction context to the configured model. `QA_DISCOVERY_MODEL`
can override the default.

- **Replay only** runs stored trajectories for the selected URL without a
  discovery model. It still interacts with the application.
- **Discovery** proposes up to three paths. Review each draft and use
  **Refine**, **Store** or **Discard**. Store replays the edited steps in a
  clean context. End each new path with a visible outcome assertion.
- **Stop run** cancels the active run. Check the target state before any
  retry because an earlier interaction may already have taken effect.

Example steps for the JSON editor on a local fixture with these controls:

```json
[
  {"action":"fill","role":"searchbox","name":"Search","value":"Cobalt"},
  {"action":"press","role":"searchbox","name":"Search","key":"Enter"},
  {"action":"assert-text","text":"Cobalt collection"}
]
```

Use a named `within` container for repeated controls. A scoped target must be
unique. Path checks cover the whole page. Keep ignored `data/suite.json`
private. See [migration](../../docs/local-evals.md) and the
[pinned source guide](https://github.com/alvarovillalbaa/computer-use-qa/tree/611a0c303ec7eeeffadb9a22c89500165282fa6a/README.md).
