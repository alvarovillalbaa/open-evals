import unittest

from open_evals_engine.execution_profiles import (
    DEFAULT_PROFILE_FOR_METRIC_FAMILY,
    EXECUTION_PROFILE_SPECS,
    ExecutionProfileError,
    resolve_execution_profile,
)


class ExecutionProfilesTests(unittest.TestCase):
    def test_supported_families_resolve_to_the_registered_profile(self):
        for family, name in DEFAULT_PROFILE_FOR_METRIC_FAMILY.items():
            with self.subTest(family=family):
                self.assertIs(
                    resolve_execution_profile(family), EXECUTION_PROFILE_SPECS[name]
                )

    def test_isolated_profiles_disallow_network_and_approvals(self):
        expected = {
            "agent_judge_readonly_sandbox": ("read_only", True),
            "custom_code_fail_closed_sandbox": ("ephemeral", False),
            "environment_task_isolated_job": ("ephemeral", True),
        }
        for name, profile in EXECUTION_PROFILE_SPECS.items():
            with self.subTest(profile=name):
                if name in expected:
                    self.assertTrue(profile.requires_isolation)
                    self.assertEqual(
                        (profile.sandbox.filesystem, profile.requires_ephemeral_job),
                        expected[name],
                    )
                    self.assertEqual(
                        (profile.sandbox.network, profile.sandbox.approvals),
                        ("deny", "never"),
                    )
                else:
                    self.assertFalse(profile.requires_isolation)
                    self.assertFalse(profile.requires_ephemeral_job)

    def test_declared_profiles_and_invalid_configuration(self):
        for name, profile in EXECUTION_PROFILE_SPECS.items():
            with self.subTest(profile=name):
                self.assertIs(
                    resolve_execution_profile(
                        "unregistered", {"execution_profile": name}
                    ),
                    profile,
                )
        with self.assertRaisesRegex(ExecutionProfileError, "Unknown execution profile"):
            resolve_execution_profile("lexical", {"execution_profile": "unregistered"})
        with self.assertRaisesRegex(
            ExecutionProfileError, "has no default execution profile"
        ):
            resolve_execution_profile("unregistered")

    def test_caller_supplied_source_requires_an_isolated_profile(self):
        self.assertIs(
            resolve_execution_profile(
                "lexical",
                {
                    "execution_profile": "deterministic_trusted_inprocess",
                    "source": "fixture",
                },
            ),
            EXECUTION_PROFILE_SPECS["custom_code_fail_closed_sandbox"],
        )


if __name__ == "__main__":
    unittest.main()
