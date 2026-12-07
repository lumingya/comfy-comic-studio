"""Temporary test workspaces must keep recovery data inside their cleanup root."""

import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch


class TemporaryWorkspaceCleanupTests(unittest.TestCase):
    def test_real_context_fixtures_remove_recovery_data_with_their_temp_directories(self):
        from .test_bundle_assets import BundleAssetTests
        from .test_checkpoints import CheckpointTests
        from .test_context_path_identity import ContextPathIdentityTests
        from .test_preference_concurrency import PreferenceRestartTests
        from .test_result_delivery import DeliveryTests
        from .test_review_queue_pool import InstanceIsolationTests, QueueRecoveryTests
        from .test_review_websocket_tokens import WebSocketTokenTests

        fixtures = (
            (
                "checkpoints",
                CheckpointTests("test_snapshot_includes_trash_and_is_independent_after_reopen"),
            ),
            (
                "bundle import",
                BundleAssetTests(
                    "test_frozen_workflow_asset_survives_import_into_a_fresh_workspace"
                ),
            ),
            (
                "result delivery",
                DeliveryTests(
                    "test_callback_descriptors_cannot_claim_the_builtin_receipt_guarantee"
                ),
            ),
            (
                "queue recovery",
                QueueRecoveryTests(
                    "test_restart_after_active_job_save_failure_recovers_one_submission"
                ),
            ),
            (
                "queue API",
                InstanceIsolationTests(
                    "test_live_api_rejects_bad_save_and_lists_historical_bad_instance"
                ),
            ),
            (
                "context path identity",
                ContextPathIdentityTests(
                    "test_workspace_identity_matches_private_sources_through_a_real_windows_short_alias"
                ),
            ),
            (
                "preference restart",
                PreferenceRestartTests(
                    "test_patch_revision_and_values_survive_a_real_context_restart"
                ),
            ),
            (
                "websocket tokens",
                WebSocketTokenTests("test_revoked_connection_closes_before_forwarding_next_event"),
            ),
        )

        for name, fixture in fixtures:
            with self.subTest(fixture=name):
                with tempfile.TemporaryDirectory(prefix="mio-test-temp-probe-") as probe:
                    result = unittest.TestResult()
                    with patch.object(tempfile, "tempdir", probe):
                        fixture.run(result)

                    details = "\n".join(error for _, error in result.errors + result.failures)
                    self.assertTrue(result.wasSuccessful(), details)
                    self.assertEqual(
                        list(Path(probe).iterdir()),
                        [],
                        f"{name} left recovery data beside its temporary workspace",
                    )


if __name__ == "__main__":
    unittest.main()
