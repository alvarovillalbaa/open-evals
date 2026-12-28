# Phone QA

Use Node 22 or later. The npm lockfile belongs to this runner. From the
repository root, install its dependencies and run the offline fixtures.

```sh
(cd tools/phone-qa && npm ci)
pnpm test:phone-qa
```

Read [cutover and call holds](../../docs/local-evals.md) before switching
checkouts. For an approved live trial, configure the following in a private
process environment.

- `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN` and an owned `TWILIO_FROM_NUMBER`.
- `TWILIO_RELAY_URL` for a TLS WebSocket that forwards **only** `/relay`.
  Enable Conversation Relay. Keep the local UI and HTTP API private.
- `QA_ALLOWED_NUMBERS` as comma-separated E.164 destinations under test.
- `OPENAI_API_KEY` when discovery is approved.

Run `pnpm evals:phone` and open `http://127.0.0.1:4174`. Check the destination,
participant consent and call budget before confirming any run. Both discovery
and replay make real, potentially billable calls. Replay uses stored turns
without a Realtime model session.

Select stored paths for that number and zero to three discoveries. A scored
turn checks required, alternative or disallowed phrases. An unscored opening
observation supplies context only. Review drafts and edit turns before
storage. Store validates the turns locally. Starting a replay dispatches them.

If the job stops with an unresolved provider status, preserve the private
`data/call-hold.json`, stop all runners and reconcile the call with Twilio
before any further dispatch. Never discard the hold to get past a blocked
run. The [pinned operator guide](https://github.com/alvarovillalbaa/realtime-qa/tree/e081341eaf80ba35f706c973457d6678be4f6aac/README.md)
describes the recovery procedure and scoring examples.
