# Five evaluation workflows

Try the [offline scorecard](index.html) first. It illustrates the decision behind the first three workflows with invented support replies. For saved runs, traces and campaigns use the local app described in the [README](../../README.md).

## 1. Turn a support regression into a test set

In **Evals**, create a [custom dataset](../custom-datasets.md) with one synthetic request per row. Use a unique, stable `rowKey` such as `missing-ticket-01`, the request as `input` and an explicit `reviewStatus`. Review the rows and keep the resulting version ID. Reuse the same row keys to compare future outputs without relying on row order.

## 2. Require a case identifier in every reply

Create a [custom eval](../custom-evals.md) with a deterministic contains check for `Case ID:`. Mark the requirement critical and associate it with the support rows. Try one reply with the label and one without it. This check can detect a missing label. To test that the number belongs to the right customer, compare against an expected identifier in a separate check.

## 3. Decide whether an edited template is ready

Go to `/evals/run`, select the dataset and eval versions, and [provide saved replies](../provided-output-runs.md) by row. Leave one blank to see how missing output behaves. Inspect the pinned preview and run deterministic checks. Keep the result ID, correct the source template and start a fresh run. The offline example shows why a 75% pass rate can still leave one critical failure.

## 4. Investigate an incident from a stored trace

Use [trace ingestion](../trace-ingestion.md) with a small, sanitized trace that includes an observable input and final reply. Remove personal data, secrets and private reasoning. Inspect the resulting record and verify that the final output belongs to the intended request. Reproduce the failure using that output before attributing it to a model change.

## 5. Prepare a bounded improvement request

In **Improve**, follow the [campaign request guide](../campaign-requests.md). Choose a baseline, identify one mutable component such as the response template and define the evaluation constraints. Preview the request and save it pending review. Give the reviewer the baseline ID and the critical failures to check. Execution and promotion require their own authorization.
