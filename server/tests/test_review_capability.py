"""Job detail describes real recovery options without executing a provider lookup."""

import unittest
from types import SimpleNamespace
from unittest.mock import Mock, patch

from mio_server.comfy.executor import ComfyRenderExecutor
from mio_server.jobs import COMFY, LOCAL, Candidate, ExecError, ItemSpec, JobEngine
from mio_server.pipeline.cloud_jobs import CloudExecutor

from .test_jobs import Recorder


class HistoryRecorder(Recorder):
    @property
    def history_lookup(self):
        raise AssertionError("a detail read must not evaluate plugin properties")

    def reconcile(self, ctx):
        raise AssertionError("a detail read must not call reconcile")


class ReviewCapabilityTests(unittest.TestCase):
    def setUp(self):
        self.engine = JobEngine(autostart=False)
        self.addCleanup(self.engine.close)
        self.engine.pool.set_instances(
            [SimpleNamespace(id="local", base_url="http://example.invalid", capacity=1)]
        )
        self.factory = Mock(side_effect=AssertionError("unexpected provider connection"))
        self.comfy = ComfyRenderExecutor(Mock(), self.factory)
        self.cloud = CloudExecutor(Mock(), self.factory, Mock(), comfy=self.comfy)
        self.engine.register("chain", self.comfy)
        self.engine.register("image", self.cloud)

    def lose(self, name, payload, upstream=None, *, resource=LOCAL, retain=False, bound=None):
        engine = self.engine
        job = engine.submit(name, [ItemSpec(payload, resource=resource)])
        self.assertNotIn("recovery", job["items"][0])
        jid = job["id"]
        slot = "local" if resource == COMFY else None

        def lost(ctx):
            if bound is not None:
                ctx.bind_input(bound)
            ctx.mark_sent(upstream)
            if retain:
                engine._record_delivery(engine._item_row(jid, 0), {"saved": True})
            raise ExecError("connection lost", sent=True)

        ctx = engine._claim(Candidate(jid, 0, resource), slot)
        self.assertIsNotNone(ctx)
        with patch.object(engine.executors[name], "execute", side_effect=lost):
            engine._run(ctx, resource, slot)
        self.assertEqual(engine.get(jid)["items"][0]["state"], "uncertain")
        return jid

    def recovery(self, jid):
        return self.engine.get(jid)["items"][0]["recovery"]

    def test_direct_cloud_and_unqueryable_comfy_requests_need_manual_review(self):
        for mode in ("shape", "edit"):
            jid = self.lose("image", {"mode": mode, "stages": [{}]}, "0:ref", resource=COMFY)
            self.assertEqual(self.recovery(jid), "manual")
        for upstream in (None, "", "0:earlier", "1:", "unknown"):
            with self.subTest(upstream=upstream):
                jid = self.lose("chain", {"stages": [{}, {}]}, upstream, resource=COMFY)
                self.assertEqual(self.recovery(jid), "manual")
        self.factory.assert_not_called()

    def test_history_uses_the_bound_final_stage_and_needs_the_original_instance(self):
        chain = self.lose(
            "chain", {"stages": [{}]}, "1:final", resource=COMFY, bound={"stages": [{}, {}]}
        )
        refine = self.lose("image", {"mode": "refine", "stages": [{}]}, "0:final", resource=COMFY)
        self.assertEqual(self.recovery(chain), "history")
        self.assertEqual(self.recovery(refine), "history")
        self.cloud.comfy = None
        self.assertEqual(self.recovery(refine), "unavailable")
        self.engine.pool.set_instances([])
        self.assertEqual(self.recovery(chain), "unavailable")
        self.factory.assert_not_called()

    def test_custom_executor_uses_its_own_capability_and_exact_binding(self):
        self.engine.register("cloud.render", HistoryRecorder())
        jid = self.lose("cloud.render", {})
        self.assertEqual(self.recovery(jid), "history")
        self.engine.registry.unregister("job_executor", "cloud.render")
        self.engine.register("cloud.render", Recorder())
        self.assertEqual(self.recovery(jid), "unavailable")
        self.assertEqual(self.recovery(self.lose("cloud.render", {})), "manual")

    def test_missing_dependency_blocks_history(self):
        ref = {
            "point": "comfy_output_adapter",
            "id": "test.review",
            "source": "demo",
            "digest": "d" * 64,
            "contract": 1,
        }
        self.engine.registry.register(value=object(), **ref)
        jid = self.lose("chain", {"stages": [{}], "dependencies": [ref]}, "0:last", resource=COMFY)
        self.assertEqual(self.recovery(jid), "history")
        self.engine.registry.unregister(ref["point"], ref["id"])
        self.assertEqual(self.recovery(jid), "unavailable")

    def test_recover_local_delivery_first_even_without_a_remote_history_endpoint(self):
        jid = self.lose("image", {"mode": "edit"}, retain=True)
        self.assertEqual(self.recovery(jid), "local")
        self.assertEqual(self.engine.deliveries(jid)[0]["state"], "pending")
        self.cloud.replay_safe = False
        self.assertEqual(self.recovery(jid), "unavailable")
        self.factory.assert_not_called()

    def test_endpoint_lease_precedes_normal_history_requirements(self):
        jid = self.lose("chain", {"stages": [{"frontend_state": {"field": {}}}]}, resource=COMFY)
        self.assertEqual(self.recovery(jid), "local")
        self.assertIsNotNone(self.engine.state_leases.get(jid, 0))
        self.factory.assert_not_called()
