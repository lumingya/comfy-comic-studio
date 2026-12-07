"""Reference inputs own their bytes independently of upstream takes and outputs."""

from mio_server.jobs import ExecError, ItemSpec

from .api_harness import ApiCase
from .test_jobs import drain


class ReferenceGarbageCollectionTests(ApiCase):
    def test_failed_bound_reference_is_retained_until_downstream_job_deleted(self):
        asset = self.ctx.assets.put(b"reference bytes without a live upstream take")

        class FailsAfterBinding:
            def execute(self, ctx):
                ctx.bind_input({"image": {"$asset": asset.id}})
                raise ExecError("the image channel rejected this request", sent=False)

        self.ctx.engine.register("diary.gc", FailsAfterBinding())
        job = self.ctx.engine.submit(
            "diary.gc", [ItemSpec(input={"image": {"$asset": "__panel_ref:source__"}})]
        )
        self.assertEqual(drain(self.ctx.engine, job["id"])["state"], "failed")
        self.assertEqual(self.ctx.assets.collect_garbage(set()), [])
        self.assertEqual(
            self.ctx.assets.read(asset.id), b"reference bytes without a live upstream take"
        )
        self.ctx.engine.delete(job["id"])
        self.assertEqual(self.ctx.assets.collect_garbage(set()), [asset.id])

    def test_unattempted_static_input_is_retained_until_canceled_task_deleted(self):
        asset = self.ctx.assets.put(b"frozen static reference")
        job = self.ctx.engine.submit(
            "diary.gc", [ItemSpec(input={"refs": [{"asset_id": asset.id}]})], paused=True
        )
        self.assertEqual(self.ctx.assets.collect_garbage(set()), [])
        self.ctx.engine.cancel(job["id"])
        self.assertEqual(self.ctx.assets.collect_garbage(set()), [])
        self.ctx.engine.delete(job["id"])
        self.assertEqual(self.ctx.assets.collect_garbage(set()), [asset.id])
