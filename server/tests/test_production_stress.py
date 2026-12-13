"""The assembly overview must cover long episodes without a global history cutoff."""

import json
import logging
import time
import unittest

from mio_server.models import Episode, Panel, Series, Take

from .api_harness import ApiCase


class ProductionStressTest(ApiCase):
    def test_one_batch_keeps_older_unresolved_results_across_100_drafts(self):
        store = self.ctx.store
        engine = self.ctx.engine
        lengths = {f"draft_{n}": 48 + n % 13 for n in range(100)}
        jobs = []
        items = []

        def record(owner, orders, state="complete"):
            sequence = len(jobs) + 1
            job_id = f"job_{sequence}"
            status = {"uncertain": "blocked", "failed": "failed", "complete": "completed"}[state]
            jobs.append((job_id, owner, status, status == "blocked", sequence, sequence))
            for idx, order in enumerate(orders):
                payload = {"meta": {"panel_id": f"p{order}"}, "payload": "private_job_input"}
                error = (
                    None if state == "complete" else json.dumps({"kind": state, "message": state})
                )
                result = '{"payload":"private_result"}' if state == "complete" else None
                items.append((job_id, idx, state, json.dumps(payload), result, error, sequence))

        # Both predate 600 other submissions. Only the failure on p1 is superseded.
        record("ep_0", [0], "uncertain")
        record("ep_0", [1, 2], "failed")
        with store.tx():
            for n, (sid, count) in enumerate(lengths.items()):
                store.create_series(Series(id=sid, title=f"草稿 {n}"))
                # Panel IDs are local to an episode. Shared IDs must never merge owners.
                episode = Episode(id=f"ep_{n}", series_id=sid, title="第一话", order=0)
                for order in range(count):
                    pid = f"p{order}"
                    episode.panels.append(Panel(id=pid, order=order, description=f"第 {order} 幕"))
                    if n == 0 and order == 2:
                        continue
                    episode.takes.append(
                        Take(
                            panel_id=pid,
                            asset_id=f"asset_{n}_{order}",
                            status="candidate" if n == 0 and order == 1 else "adopted",
                            parameter_snapshot={"payload": "private_take_snapshot"},
                        )
                    )
                store.create_episode(episode)
                record(episode.id, (i for i in range(count) if n or i != 2))
                for order in (0, 1, 3, 4, 5):
                    record(episode.id, [order])

        # Seed the real job database without dispatching synthetic work to an executor.
        with engine.lock, engine.db:
            engine.db.executemany(
                """INSERT INTO jobs
                   (id, owner, state, blocked, created, updated, kind, snapshot_json, snapshot_sha)
                   VALUES (?, ?, ?, ?, ?, ?, 'cloud.render', '{"payload":"private_snapshot"}', '')""",
                jobs,
            )
            engine.db.executemany(
                """INSERT INTO job_items
                   (job_id, idx, state, input_json, result_json, error_json, updated, resource)
                   VALUES (?, ?, ?, ?, ?, ?, ?, 'cloud')""",
                items,
            )

        reads = 0

        def count_reads(statement):
            nonlocal reads
            if statement.lstrip().upper().startswith(("SELECT", "WITH")):
                reads += 1

        store._conn.set_trace_callback(count_reads)
        engine.db.set_trace_callback(count_reads)
        try:
            start = time.perf_counter()
            response = self.client.get(
                "/api/workshop/production", params={"series_ids": list(lengths)}
            )
            elapsed = time.perf_counter() - start
        finally:
            engine.db.set_trace_callback(None)
            store._conn.set_trace_callback(None)
        episodes = self.ok(response)
        logging.getLogger(__name__).info(
            "%d drafts, %d panels, %d jobs, %d items, one GET, %d reads, %.1f ms, %d bytes",
            len(lengths),
            sum(lengths.values()),
            len(jobs),
            len(items),
            reads,
            elapsed * 1000,
            len(response.content),
        )
        # Allow batched storage queries, but never a query per draft or per job.
        self.assertLess(reads, 20)
        self.assertEqual(len(episodes), len(lengths))
        self.assertEqual({e["series_id"]: len(e["panels"]) for e in episodes}, lengths)
        self.assertFalse(b"private_" in response.content, "the overview leaked frozen job data")
        unresolved = []
        failures = []
        for episode in episodes:
            by_id = {panel["id"]: panel for panel in episode["panels"]}
            n = episode["series_id"].removeprefix("draft_")
            self.assertEqual(by_id["p0"]["asset_id"], f"asset_{n}_0")
            for job in episode["jobs"]:
                self.assertEqual(job["owner"], episode["id"])
                for item in job["items"]:
                    self.assertNotIn("input", item)
                    self.assertNotIn("result", item)
                    if item["state"] == "uncertain":
                        unresolved.append(
                            (episode["id"], job["id"], job["state"], item["panel_id"])
                        )
                    if item["state"] == "failed":
                        failures.append((episode["id"], job["id"], item["idx"], item["panel_id"]))
        self.assertEqual(unresolved, [("ep_0", "job_1", "blocked", "p0")])
        self.assertEqual(failures, [("ep_0", "job_2", 1, "p2")])


if __name__ == "__main__":
    logging.basicConfig()
    logging.getLogger(__name__).setLevel(logging.INFO)
    unittest.main()
