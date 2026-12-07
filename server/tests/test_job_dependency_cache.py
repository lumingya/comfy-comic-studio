"""Frozen dependency discovery is bounded; availability always follows the live registry."""

import copy
import json
import tempfile
import threading
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from mio_server.comfy.contracts import builtin_ref
from mio_server.jobs import Candidate, ItemSpec, JobEngine
from mio_server.jobs.dependencies import ReferenceCache, job_references, missing

REF = {
    "point": "pipeline_step",
    "id": "cached-step",
    "source": "ext:dependency",
    "digest": "a" * 64,
    "contract": 1,
}


class Recorder:
    def __init__(self):
        self.calls = 0

    def execute(self, ctx):
        self.calls += 1
        return {"ok": True}


class DependencyCacheTests(unittest.TestCase):
    def make(self, path=":memory:"):
        engine = JobEngine(path, autostart=False)
        self.addCleanup(engine.close)
        return engine

    def register_dependency(self, engine, digest=REF["digest"]):
        engine.registry.register(
            REF["point"],
            REF["id"],
            object(),
            source=REF["source"],
            digest=digest,
            contract=REF["contract"],
            replace=True,
        )

    def submit(self, engine, ref=REF):
        return engine.submit("demo", [ItemSpec({})], {"dependencies": [ref]})["id"]

    def trace(self, engine):
        queries = []
        engine.db.set_trace_callback(queries.append)

        def stop_trace():
            if not engine.closed:
                engine.db.set_trace_callback(None)

        self.addCleanup(stop_trace)
        return queries

    def scans(self, queries):
        return [query for query in queries if query.startswith("SELECT input_json FROM job_items")]

    def test_large_job_scans_frozen_payloads_once_across_status_claim_and_finish(self):
        engine = self.make()
        executor = Recorder()
        engine.register("demo", executor)
        self.register_dependency(engine)
        queries = self.trace(engine)
        payload = {"dependencies": [REF], "workflow": {"large": "x" * 16384}}
        total = 48
        job_id = engine.submit("demo", [ItemSpec(payload) for _ in range(total)], payload)["id"]
        for _ in range(10):
            self.assertEqual(
                engine.get(job_id, items=False)["executor"]["missing_dependencies"], []
            )
        for index in range(total):
            ctx = engine._claim(Candidate(job_id, index, "local", "", (), (0, 0, index)), None)
            self.assertIsNotNone(ctx)
            engine._run(ctx, "local", None)
        self.assertEqual(executor.calls, total)
        self.assertEqual(engine.get(job_id, items=False)["state"], "completed")
        self.assertEqual(len(self.scans(queries)), 1)
        self.assertEqual(len(list(job_references(engine, job_id))), total + 1)
        self.assertLess(engine._dependency_cache._bytes, 16384)

    def test_registry_removal_wrong_digest_and_restoration_are_visible_on_cache_hits(self):
        engine = self.make()
        self.register_dependency(engine)
        job_id = self.submit(engine)
        self.assertEqual(missing(engine, job_id), [])
        queries = self.trace(engine)
        engine.registry.unregister_source(REF["source"])
        self.assertEqual(missing(engine, job_id), [REF])
        self.register_dependency(engine, digest="b" * 64)
        self.assertEqual(missing(engine, job_id), [REF])
        self.register_dependency(engine)
        self.assertEqual(missing(engine, job_id), [])
        self.assertEqual(self.scans(queries), [])

    def test_returned_references_are_independent_and_keep_extra_fields_and_duplicates(self):
        engine = self.make()
        ref = dict(REF, details={"labels": ["original"]})
        envelope = {"dependencies": [ref, ref]}
        job_id = engine.submit("demo", [ItemSpec(envelope)], envelope)["id"]
        expected = [copy.deepcopy(ref) for _ in range(4)]
        refs = missing(engine, job_id)
        refs[0]["details"]["labels"].append("changed")
        refs[1]["source"] = "another-source"
        refs[2].clear()
        ref["details"]["labels"].append("changed-after-submit")
        self.assertEqual(list(job_references(engine, job_id)), expected)
        self.assertEqual(missing(engine, job_id), expected)
        self.assertEqual(refs[3], expected[3])

    def test_builtin_extra_fields_keep_exact_reference_semantics(self):
        engine = self.make()
        ref = builtin_ref("comfy_output_adapter", "history-images")
        extended = dict(ref, details={"label": "custom"})
        job_id = engine.submit("demo", [ItemSpec({})], {"dependencies": [ref, extended]})["id"]
        self.assertEqual(missing(engine, job_id), [extended])
        self.assertEqual(missing(engine, job_id), [extended])

    def test_lru_eviction_tracks_recent_reads_and_empty_reference_jobs(self):
        engine = self.make()
        engine._dependency_cache = ReferenceCache(max_jobs=2)
        first = engine.submit("demo", [ItemSpec({})])["id"]
        second = self.submit(engine)
        self.assertEqual(list(job_references(engine, first)), [])
        third = self.submit(engine)
        self.assertEqual(list(engine._dependency_cache._entries), [first, third])
        queries = self.trace(engine)
        self.assertEqual(list(job_references(engine, first)), [])
        self.assertEqual(list(job_references(engine, second)), [REF])
        self.assertEqual(len(self.scans(queries)), 1)
        self.assertEqual(list(engine._dependency_cache._entries), [first, second])

    def test_byte_budget_evicts_old_references_and_does_not_admit_oversized_jobs(self):
        engine = self.make()
        size = len(json.dumps(REF, ensure_ascii=False, separators=(",", ":")).encode("utf-8"))
        engine._dependency_cache = ReferenceCache(max_jobs=10, max_bytes=size * 2)
        first, second = self.submit(engine), self.submit(engine)
        list(job_references(engine, first))
        third = self.submit(engine)
        self.assertEqual(list(engine._dependency_cache._entries), [first, third])
        self.assertNotIn(second, engine._dependency_cache._entries)
        self.assertEqual(engine._dependency_cache._bytes, size * 2)
        oversized = dict(REF, details={"large": "x" * (size * 3)})
        too_large = self.submit(engine, oversized)
        self.assertNotIn(too_large, engine._dependency_cache._entries)
        queries = self.trace(engine)
        for _ in range(2):
            self.assertEqual(list(job_references(engine, too_large)), [oversized])
        self.assertEqual(len(self.scans(queries)), 2)
        self.assertEqual(list(engine._dependency_cache._entries), [first, third])
        self.assertEqual(engine._dependency_cache._bytes, size * 2)

    def test_delete_and_close_release_references_without_caching_absent_jobs(self):
        engine = self.make()
        job_id = self.submit(engine)
        self.assertGreater(engine._dependency_cache._bytes, 0)
        engine.delete(job_id)
        self.assertEqual(engine._dependency_cache._entries, {})
        self.assertEqual(engine._dependency_cache._bytes, 0)
        self.assertEqual(list(job_references(engine, job_id)), [])
        self.assertEqual(engine._dependency_cache._entries, {})
        self.submit(engine)
        engine.close()
        self.assertEqual(engine._dependency_cache._entries, {})
        self.assertEqual(engine._dependency_cache._bytes, 0)

    def test_restart_rebuilds_references_lazily_and_checks_the_new_registry(self):
        with tempfile.TemporaryDirectory() as temporary:
            path = Path(temporary) / "jobs.db"
            first = self.make(path)
            first.register("demo", Recorder())
            self.register_dependency(first)
            job_id = self.submit(first)
            self.assertEqual(missing(first, job_id), [])
            first.close()
            second = self.make(path)
            self.assertEqual(second._dependency_cache._entries, {})
            queries = self.trace(second)
            for _ in range(2):
                self.assertEqual(missing(second, job_id), [REF])
            self.assertEqual(len(self.scans(queries)), 1)
            self.register_dependency(second)
            self.assertEqual(missing(second, job_id), [])
            second.close()

    def test_concurrent_cache_misses_share_one_scan_and_release_the_lock_before_yield(self):
        engine = self.make()
        job_id = self.submit(engine)
        with engine.lock:
            engine._dependency_cache.clear()
        queries = self.trace(engine)
        ready = threading.Barrier(6)

        def read():
            ready.wait(timeout=3)
            return list(job_references(engine, job_id))

        with ThreadPoolExecutor(max_workers=6) as readers:
            results = list(readers.map(lambda _: read(), range(6)))
            iterator = job_references(engine, job_id)
            self.assertEqual(next(iterator), REF)
            self.assertEqual(
                readers.submit(engine.get, job_id, False).result(timeout=3)["id"], job_id
            )
        self.assertEqual(results, [[REF]] * 6)
        results[0][0]["source"] = "changed"
        self.assertEqual(results[1], [REF])
        self.assertEqual(len(self.scans(queries)), 1)
