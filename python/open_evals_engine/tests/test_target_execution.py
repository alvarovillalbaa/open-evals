import unittest
from dataclasses import dataclass, field
from unittest.mock import Mock

from open_evals_engine.contracts import EvalCase
from open_evals_engine.contracts.target_kinds import EvalTargetKind
from open_evals_engine.external_target import (
    external_target_output,
    external_target_payload,
    post_target_with_retry,
)
from open_evals_engine.target_execution import (
    EvalTargetCancelled,
    frontend_operation_evidence,
    materialize_target_outputs,
    target_usage,
)


class HttpFailure(Exception):
    def __init__(self, message, response):
        super().__init__(message)
        self.response = response


@dataclass
class Response:
    status_code: int
    headers: dict[str, str] = field(default_factory=dict)

    def raise_for_status(self):
        if self.status_code >= 400:
            raise HttpFailure("HTTP failure", self)


class TargetExecutionTests(unittest.TestCase):
    def test_historical_cases_keep_original_outputs_and_skip_dispatch(self):
        case = EvalCase(input="request", output={}, metadata={"row_id": "known"})
        for kind in (EvalTargetKind.HISTORICAL_OUTPUT, EvalTargetKind.PROVIDED_OUTPUT):
            with self.subTest(kind=kind):
                self.assertIs(
                    materialize_target_outputs([case], target_kind=kind)[0], case
                )
                with self.assertRaisesRegex(
                    ValueError, "requires a non-empty output for row_id=missing"
                ):
                    materialize_target_outputs(
                        [EvalCase(input="request", metadata={"id": "missing"})],
                        target_kind=kind,
                        invoke=lambda _: self.fail(
                            "Historical evidence must not dispatch"
                        ),
                    )

    def test_live_adapters_record_usage_latency_and_the_correct_trace(self):
        returned_trace = [{"name": "lookup"}]
        case_trace = [{"name": "original"}]
        first = EvalCase(input="request", metadata={"row_id": "first"})
        second = EvalCase(
            input="request", trace=case_trace, metadata={"row_id": "second"}
        )
        saved = EvalCase(input="request", output="saved", metadata={"row_id": "saved"})
        ticks = iter((1, 1.25, 2, 2.5))
        calls = []

        def invoke(case):
            calls.append(case.row_id)
            return {
                "output_text": "answer",
                "usage": {"input_tokens": 7, "output_tokens": 5, "cost": "0.002"},
                "trace": returned_trace,
                "fallback_used": True,
            }

        projected, untouched, retained = materialize_target_outputs(
            (first, saved, second),
            target_kind=EvalTargetKind.INVOKE_PLATFORM_TARGET,
            invoke=invoke,
            clock=lambda: next(ticks),
        )
        self.assertEqual(calls, ["first", "second"])
        self.assertIs(untouched, saved)
        self.assertIs(projected.trace, returned_trace)
        self.assertIs(retained.trace, case_trace)
        self.assertIsNone(first.output)
        self.assertEqual(
            projected.metadata,
            {
                "row_id": "first",
                "target_kind": "invoke_platform_target",
                "eval_no_persistence": True,
                "eval_target_latency_ms": 250,
                "eval_target_usage": {
                    "available": True,
                    "tokens": 12,
                    "cost_usd": 0.002,
                },
                "eval_target_fallback_used": True,
            },
        )
        self.assertEqual(retained.metadata["eval_target_latency_ms"], 500)

    def test_cancellation_stops_before_another_invocation(self):
        cases = [
            EvalCase(input="request", metadata={"row_id": key})
            for key in ("one", "two")
        ]
        calls = []

        def invoke(case):
            calls.append(case.row_id)
            return "answer"

        with self.assertRaisesRegex(EvalTargetCancelled, "execution was cancelled"):
            materialize_target_outputs(
                cases,
                target_kind="invoke_internal_api",
                invoke=invoke,
                should_cancel=lambda: bool(calls),
            )
        self.assertEqual(calls, ["one"])

    def test_live_empty_reply_or_missing_adapter_is_rejected(self):
        case = EvalCase(input="request", metadata={"row_id": "one"})
        with self.assertRaisesRegex(ValueError, "requires an invocation adapter"):
            materialize_target_outputs([case], target_kind="invoke_external_target")
        with self.assertRaisesRegex(ValueError, "produced empty output for row_id=one"):
            materialize_target_outputs(
                [case], target_kind="invoke_external_target", invoke=lambda _: ""
            )

    def test_usage_with_tokens_but_without_cost_stays_unavailable(self):
        self.assertEqual(target_usage(None), {"available": False})
        self.assertEqual(
            target_usage({"usage": {"total_tokens": 5}}),
            {"available": False, "tokens": 5, "cost_usd": None},
        )
        self.assertEqual(
            target_usage({"usage": {"total_tokens": 1, "cost_usd": 0}}),
            {"available": True, "tokens": 1, "cost_usd": 0.0},
        )

    def test_structural_graders_see_raw_text_for_a_broken_json_contract(self):
        envelope = frontend_operation_evidence(
            result={"answer": "Unparseable reply"},
            metadata={
                "structured_output": "text_fallback",
                "routing": {"selected_model": "wanted"},
            },
            model="fallback",
            provider="fixture",
            usage={"total_tokens": 4},
        )
        self.assertEqual(envelope["output_json"], "Unparseable reply")
        self.assertEqual(envelope["output_text"], '{"answer": "Unparseable reply"}')
        self.assertTrue(envelope["fallback_used"])
        self.assertEqual(envelope["usage"], {"total_tokens": 4})
        native = frontend_operation_evidence(
            result={"answer": "structured"},
            metadata={"structured_output": "native"},
            model="native",
            provider="fixture",
            usage=None,
        )
        self.assertEqual(native["output_json"], {"answer": "structured"})
        self.assertFalse(native["fallback_used"])

    def test_external_payload_keeps_persistence_flags_and_case_context(self):
        case = EvalCase(
            input="¿Está confirmado?",
            context={"site": "Madrid"},
            history=[{"role": "user", "content": "El vuelo"}],
            metadata={"operation": "lookup", "target_slug": "must-be-replaced"},
        )
        plain = external_target_payload(
            case, target_slug="confirm", no_persistence=True
        )
        self.assertEqual(plain["input"], case.input)
        self.assertEqual(plain["context"], case.context)
        self.assertEqual(plain["history"], case.history)
        self.assertEqual(
            plain["metadata"],
            {
                "operation": "lookup",
                "target_slug": "confirm",
                "eval_no_persistence": True,
                "storage_tier": "eval_artifact_only",
            },
        )
        frontend = external_target_payload(
            case, target_slug="confirm", no_persistence=False, frontend_operations=True
        )
        self.assertEqual(frontend["operation"], "lookup")
        self.assertFalse(frontend["stream"])
        self.assertEqual(frontend["data"]["history"], case.history)
        self.assertIn('"site": "Madrid"', frontend["data"]["input"])
        self.assertIn(
            "Current user message:\n¿Está confirmado?", frontend["data"]["input"]
        )
        self.assertEqual(
            frontend["client_context"]["eval_metadata"]["storage_tier"], "platform"
        )

    def test_external_payload_copies_a_prebuilt_operation_and_reads_legacy_outputs(
        self,
    ):
        original = {
            "operation": "defined",
            "data": {"input": "case"},
            "client_context": {"view": "test", "eval_metadata": {"untrusted": True}},
            "stream": False,
        }
        case = EvalCase(input=original, metadata={"row_id": "test-1"})
        result = external_target_payload(
            case, target_slug="confirm", no_persistence=True
        )
        self.assertEqual(result["operation"], "defined")
        self.assertEqual(result["client_context"]["view"], "test")
        self.assertEqual(result["client_context"]["eval_metadata"]["row_id"], "test-1")
        self.assertNotIn("untrusted", result["client_context"]["eval_metadata"])
        self.assertEqual(
            original["client_context"]["eval_metadata"], {"untrusted": True}
        )
        self.assertEqual(
            external_target_output({"output": "", "response": "answer", "text": "old"}),
            "answer",
        )
        self.assertEqual(external_target_output({"output": False}), {"output": False})
        self.assertEqual(external_target_output([0, False]), [0, False])

    def test_retry_respects_attempt_budget_retry_after_and_exponential_delay(self):
        success = Response(200)
        send = Mock(
            side_effect=[
                TimeoutError("slow"),
                Response(429, {"Retry-After": "4"}),
                success,
            ]
        )
        wait, on_retry = Mock(), Mock()
        self.assertIs(
            post_target_with_retry(
                send,
                connection_errors=(TimeoutError,),
                status_error=HttpFailure,
                wait=wait,
                on_retry=on_retry,
            ),
            success,
        )
        self.assertEqual([item.args for item in wait.call_args_list], [(1.5,), (4.0,)])
        self.assertEqual(
            [item.args for item in on_retry.call_args_list],
            [(1, None, 1.5), (2, 429, 4.0)],
        )
        failure = Response(503, {"Retry-After": "invalid"})
        send = Mock(return_value=failure)
        wait.reset_mock()
        with self.assertRaisesRegex(
            HttpFailure, "Retryable eval target status 503"
        ) as caught:
            post_target_with_retry(
                send,
                connection_errors=(TimeoutError,),
                status_error=HttpFailure,
                wait=wait,
            )
        self.assertIs(caught.exception.response, failure)
        self.assertEqual(send.call_count, 3)
        self.assertEqual([item.args for item in wait.call_args_list], [(1.5,), (3.0,)])

    def test_redirect_and_permanent_failure_stop_after_one_attempt(self):
        for status, message in (
            (307, "redirects are not allowed"),
            (403, "HTTP failure"),
        ):
            with self.subTest(status=status):
                send, wait = Mock(return_value=Response(status)), Mock()
                with self.assertRaisesRegex(HttpFailure, message):
                    post_target_with_retry(
                        send,
                        connection_errors=(TimeoutError,),
                        status_error=HttpFailure,
                        wait=wait,
                    )
                self.assertEqual(send.call_count, 1)
                wait.assert_not_called()


if __name__ == "__main__":
    unittest.main()
