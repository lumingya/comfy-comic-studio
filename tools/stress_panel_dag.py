"""Exercise the real DAG scheduler offline with reproducible randomized state machines.

Run ``python tools/stress_panel_dag.py --seconds 60 --seed 20261208``. Each case
uses a new temporary SQLite database, simulated executors and a different DAG. A
failure prints the exact case seed; replay it with ``--seed SEED --cases 1``.
Cases enforce both a no-progress timeout and a separate overall safety limit.
No ComfyUI, image service, credentials or workspace data are accessed.
"""

from __future__ import annotations

import argparse
import copy
import json
import math
import random
import sys
import tempfile
import threading
import time
import traceback
from collections import Counter
from pathlib import Path
from types import SimpleNamespace

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "server"))

from mio_server.jobs import (  # noqa: E402
    Canceled,
    ExecError,
    ItemSpec,
    JobConflict,
    JobEngine,
    ResourcePool,
)

KIND = "offline.dag-soak"
BAD_STATES = {"failed", "uncertain", "canceled"}
PROGRESS_EVENTS = {
    "submitted",
    "started",
    "sent",
    "complete",
    "failed",
    "uncertain",
    "canceled",
    "retried",
    "resolved",
    "dependencies_blocked",
    "dependencies_resumed",
}


class Scenario:
    """Control simulated upstream completion without sleeping to order the workers."""

    replay_safe = True

    def __init__(self, seed: int, path: Path):
        self.seed = seed
        self.rng = random.Random(seed)
        self.path = path
        # Occasional wide queues exercise the scheduler's page boundary as well.
        wide = seed % 31 == 0
        self.size = self.rng.randint(280, 330) if wide else self.rng.randint(5, 28)
        self.topology = list(range(self.size))
        self.rng.shuffle(self.topology)
        isolated = self.topology[-1]
        self.parents = [[] for _ in self.topology]
        for pos, idx in enumerate(self.topology[:-1]):
            earlier = self.topology[:pos]
            if pos in (1, 2):
                self.parents[idx] = [self.topology[pos - 1]]
            elif earlier and self.rng.random() < (0.03 if wide else 0.75):
                self.parents[idx] = sorted(
                    self.rng.sample(earlier, self.rng.randint(1, min(3, len(earlier))))
                )
        self.outcomes = ["complete"] * self.size
        if seed % 4:
            self.outcomes[self.topology[0]] = ("failed", "uncertain", "canceled")[seed % 3]
        for idx in self.topology[1:-1]:
            if self.rng.random() < 0.13:
                self.outcomes[idx] = self.rng.choice(sorted(BAD_STATES))
        self.outcomes[isolated] = "complete"
        self.window = self.rng.randint(1, 6)
        self.local_capacity = self.rng.randint(1, 4)
        self.capacities = [self.rng.randint(1, 3), self.rng.randint(1, 3)]
        self.specs = []
        for idx in range(self.size):
            resource = self.rng.choice(("local", "comfy"))
            self.specs.append(
                ItemSpec(
                    {"panel": idx, "source": f"__panel_ref:{idx}__"},
                    resource=resource,
                    group=f"model-{self.rng.randrange(3)}",
                    instances=(f"offline-{self.rng.randrange(2)}",)
                    if resource == "comfy" and self.rng.random() < 0.35
                    else (),
                    depends_on=tuple(self.parents[idx]),
                )
            )
        self.original = [copy.deepcopy(spec.input) for spec in self.specs]
        self.condition = threading.Condition()
        self.gates: dict[int, threading.Event] = {}
        self.started: Counter[int] = Counter()
        self.allowed: Counter[int] = Counter({idx: 1 for idx in range(self.size)})
        self.bindings: dict[int, dict] = {}
        self.applied: set[int] = set()
        self.errors: list[str] = []
        self.trace: list[dict] = []
        self.stats: Counter[str] = Counter()
        self.engine: JobEngine | None = None
        self.job_id = ""
        self.sha = ""
        self.began = self.last_progress = self.last_report = time.monotonic()
        # A wide DAG can keep making valid progress beyond the small-case budget,
        # particularly while other offline suites compete for SQLite/CPU time.
        self.stall_limit = max(20, self.size * 0.15)
        self.case_limit = max(120, self.size * 2)
        self.deadline = self.began + self.case_limit
        self.last_job: dict = {}
        self.phase = "initial"
        self.longest_tick = 0.0
        self.stopping = False

    def open(self) -> None:
        pool = ResourcePool(local_capacity=self.local_capacity)
        pool.set_instances(
            SimpleNamespace(
                id=f"offline-{idx}",
                base_url=f"http://offline-{idx}.invalid:8188",
                capacity=capacity,
            )
            for idx, capacity in enumerate(self.capacities)
        )
        self.engine = JobEngine(self.path, pool=pool, autostart=False, max_workers=8)
        self.engine.register(KIND, self, resources=("local", "comfy"))
        self.engine.listeners.append(self.observe)

    def observe(self, event: dict) -> None:
        """Audit observable starts, including the state before any executor is entered."""
        error = None
        if event["type"] == "started":
            job = self.engine.get(event["job_id"])
            idx = event["idx"]
            if any(job["items"][parent]["state"] != "complete" for parent in self.parents[idx]):
                error = f"item {idx} started before every prerequisite completed"
            if sum(item["state"] == "running" for item in job["items"]) > self.window:
                error = "job exceeded its concurrency window"
            pool = self.engine.pool.snapshot()
            if pool["local"]["busy"] > pool["local"]["capacity"] or any(
                item["busy"] > item["capacity"] for item in pool["instances"]
            ):
                error = "resource capacity was exceeded"
        with self.condition:
            now = time.monotonic()
            if event["type"] in PROGRESS_EVENTS:
                self.last_progress = now
            self.trace.append(
                {
                    "type": event["type"],
                    "idx": event["idx"],
                    "data": event["data"],
                    "seq": event.get("seq"),
                    "elapsed": round(now - self.began, 3),
                    "phase": self.phase,
                }
            )
            if error:
                self.errors.append(error)
            self.condition.notify_all()

    def execute(self, ctx) -> dict:
        idx = ctx.idx
        try:
            job = ctx.engine.get(ctx.job_id)
            assert all(job["items"][parent]["state"] == "complete" for parent in self.parents[idx])
            proposed = {
                **ctx.input,
                "resolved_asset": f"offline-asset-{self.seed}-{idx}-attempt-{ctx.attempt}",
            }
            bound = ctx.bind_input(proposed)
            with self.condition:
                assert all(parent in self.applied for parent in self.parents[idx])
                self.started[idx] += 1
                assert self.started[idx] <= self.allowed[idx], f"implicit retry of item {idx}"
                if idx in self.bindings:
                    assert bound == self.bindings[idx], f"item {idx} changed its frozen binding"
                else:
                    self.bindings[idx] = copy.deepcopy(bound)
                gate = threading.Event()
                self.gates[idx] = gate
                if self.stopping:
                    gate.set()
                self.condition.notify_all()
            ctx.checkpoint(f"offline-upstream-{self.seed}-{idx}-{ctx.attempt}")
            if not gate.wait(max(0.1, self.deadline - time.monotonic())):
                raise AssertionError(f"item {idx} exceeded the case deadline")
            ctx.raise_if_cancelled()
            outcome = self.outcomes[idx] if ctx.attempt == 1 else "complete"
            if outcome == "failed":
                raise ExecError("simulated definitive rejection", sent=False)
            if outcome == "uncertain":
                raise ExecError("simulated ambiguous upstream outcome", sent=True)
            if outcome == "canceled":
                raise Canceled("simulated cancellation of this branch only")
            return {"asset_id": bound["resolved_asset"], "panel": idx}
        except ExecError:
            raise
        except Exception as exc:
            with self.condition:
                self.errors.append(f"executor {idx}: {type(exc).__name__}: {exc}")
                self.condition.notify_all()
            raise ExecError("offline harness invariant failed", sent=False) from exc

    def on_complete(self, job, item, result) -> None:
        with self.condition:
            self.applied.add(item["idx"])
            self.condition.notify_all()

    def reconcile(self, ctx) -> dict:
        assert ctx.input == self.bindings[ctx.idx], "reconciliation lost the durable binding"
        self.stats["reconciled"] += 1
        return {"asset_id": ctx.input["resolved_asset"], "panel": ctx.idx}

    def inspect(self) -> dict:
        # A published binding was already committed to SQLite. Capture this set
        # before reading the public snapshot; a worker publishing afterward must
        # not make that older snapshot appear to have lost its durable binding.
        with self.condition:
            bindings = copy.deepcopy(self.bindings)
        job = self.engine.get(self.job_id)
        self.last_job = job
        assert job["snapshot_sha"] == self.sha, "binding/retry/restart mutated the snapshot SHA"
        for idx, item in enumerate(job["items"]):
            assert item["input"] == self.original[idx], "submission input was mutated"
            assert item["depends_on"] == sorted(self.parents[idx]), "dependency graph was mutated"
            if idx in bindings:
                assert item["bound_input"] == bindings[idx], "durable binding was changed"
        with self.condition:
            if self.errors:
                raise AssertionError(self.errors[0])
            idle = time.monotonic() - self.last_progress
        now = time.monotonic()
        assert idle < self.stall_limit, f"no scheduler progress for {idle:.3f}s"
        assert now < self.deadline, f"case safety limit exceeded after {now - self.began:.3f}s"
        if now - self.last_report >= 5:
            states = dict(sorted(Counter(item["state"] for item in job["items"]).items()))
            print(
                f"case seed={self.seed} nodes={self.size} phase={self.phase} "
                f"elapsed={now - self.began:.1f}s idle={idle:.3f}s states={states}",
                flush=True,
            )
            self.last_report = now
        return job

    def drain(self, *, restart: bool = False) -> dict:
        """Randomly finish live workers until every runnable branch has settled."""
        restart_after = self.rng.randint(1, max(1, self.size // 2))
        released = 0
        draining_for_restart = False
        while True:
            if not draining_for_restart:
                tick_began = time.monotonic()
                self.engine.tick()
                self.longest_tick = max(self.longest_tick, time.monotonic() - tick_began)
            job = self.inspect()
            with self.condition:
                available = sorted(idx for idx, gate in self.gates.items() if not gate.is_set())
                if available:
                    idx = self.rng.choice(available)
                    self.gates[idx].set()
                    released += 1
                    if restart and released >= restart_after:
                        draining_for_restart = True
                else:
                    # Notifications drive progress; the bounded timeout also observes the
                    # engine's resource-release finally block, which emits no public event.
                    self.condition.wait(timeout=0.02)
            with self.engine.lock:
                active = bool(self.engine.running)
            if active:
                continue
            job = self.inspect()
            if draining_for_restart:
                self.engine.close()
                self.open()
                self.stats["restarts"] += 1
                restart = draining_for_restart = False
                continue
            states = [item["state"] for item in job["items"]]
            ready = any(
                state == "pending" and all(states[p] == "complete" for p in self.parents[idx])
                for idx, state in enumerate(states)
            )
            if ready:
                continue
            assert "pending" not in states, "unavailable branch remained pending forever"
            return job

    def run(self) -> Counter:
        try:
            self.open()
            initial = self.engine.submit(
                KIND,
                self.specs,
                {"case_seed": self.seed},
                window=self.window,
                failure_limit=self.rng.randint(1, 3),
                idempotency_key=f"offline-case-{self.seed}",
            )
            self.job_id, self.sha = initial["id"], initial["snapshot_sha"]
            first = self.drain(restart=self.seed % 2 == 0)
            # This independent reference model uses only the generated topology and
            # intended upstream outcomes, not the implementation's dependency SQL.
            expected = ["pending"] * self.size
            for idx in self.topology:
                expected[idx] = (
                    self.outcomes[idx]
                    if all(expected[parent] == "complete" for parent in self.parents[idx])
                    else "skipped"
                )
            assert [item["state"] for item in first["items"]] == expected, (
                "independent branches or transitive dependency failure differ from the reference model"
            )
            self.stats.update(f"initial_{state}" for state in expected)
            settled = first
            self.phase = "recovery"
            for _ in range(self.size + 1):
                bad = [item for item in settled["items"] if item["state"] in BAD_STATES]
                if not bad:
                    break
                self.rng.shuffle(bad)
                for item in bad:
                    idx = item["idx"]
                    if item["state"] == "uncertain":
                        before = dict(self.started)
                        try:
                            self.engine.retry(self.job_id, indexes=[idx])
                        except JobConflict:
                            pass
                        else:
                            raise AssertionError(
                                "ambiguous result was retried without confirmation"
                            )
                        assert dict(self.started) == before
                        if self.rng.choice((True, False)):
                            self.engine.resolve(self.job_id, idx, "reconcile")
                            continue
                    with self.condition:
                        self.allowed[idx] += 1
                    self.engine.retry(
                        self.job_id, indexes=[idx], confirm_uncertain=item["state"] == "uncertain"
                    )
                    self.stats["explicit_retries"] += 1
                settled = self.drain(restart=self.seed % 5 == 0 and not self.stats["restarts"])
            assert settled["state"] == "completed", "repaired DAG did not reach completion"
            assert all(item["state"] == "complete" for item in settled["items"])
            assert all(item["attempts"] == self.started[item["idx"]] for item in settled["items"])
            if self.seed % 3 == 0:
                # Completed descendants stay frozen when an ancestor is explicitly rerun.
                self.phase = "completed_rerun"
                idx = self.topology[0]
                attempts = dict(self.started)
                with self.condition:
                    self.allowed[idx] += 1
                self.engine.retry(self.job_id, indexes=[idx], include_complete=True)
                settled = self.drain()
                assert settled["state"] == "completed"
                assert all(
                    self.started[other] == count + (other == idx)
                    for other, count in attempts.items()
                ), "retrying an ancestor implicitly regenerated a completed descendant"
                self.stats["completed_reruns"] += 1
            self.phase = "idempotent_replay"
            replay = self.engine.submit(
                KIND,
                self.specs,
                {"case_seed": self.seed},
                window=self.window,
                idempotency_key=f"offline-case-{self.seed}",
            )
            assert replay["id"] == self.job_id, "idempotent replay created another job"
            self.inspect()
            self.stats.update(cases=1, nodes=self.size, attempts=sum(self.started.values()))
            return self.stats
        except BaseException:
            with self.condition:
                gates = {idx: gate.is_set() for idx, gate in self.gates.items()}
                trace = self.trace[-50:]
                idle = time.monotonic() - self.last_progress
            items = self.last_job.get("items", [])
            states = [item["state"] for item in items]
            diagnostic = {
                "case_seed": self.seed,
                "replay": f"python tools/stress_panel_dag.py --seed {self.seed} --cases 1",
                "window": self.window,
                "phase": self.phase,
                "elapsed": round(time.monotonic() - self.began, 3),
                "idle": round(idle, 3),
                "stall_limit": self.stall_limit,
                "case_limit": self.case_limit,
                "longest_tick": round(self.longest_tick, 3),
                "job_flags": {
                    key: self.last_job.get(key)
                    for key in ("state", "paused", "blocked", "canceled")
                },
                "states": dict(sorted(Counter(states).items())),
                "unfinished": {
                    item["idx"]: {
                        "state": item["state"],
                        "attempts": item["attempts"],
                        "gate_released": gates.get(item["idx"]),
                    }
                    for item in items
                    if item["state"] != "complete"
                },
                "ready_pending": [
                    idx
                    for idx, state in enumerate(states)
                    if state == "pending"
                    and all(states[p] == "complete" for p in self.parents[idx])
                ],
                "parents": self.parents,
                "outcomes": self.outcomes,
                "resources": [spec.resource for spec in self.specs],
                "trace_tail": trace,
            }
            # Failure reporting must not block behind the lock being diagnosed.
            if self.engine is not None and self.engine.lock.acquire(blocking=False):
                try:
                    diagnostic["running"] = [idx for _, idx in self.engine.running]
                finally:
                    self.engine.lock.release()
            else:
                diagnostic["engine_lock_busy"] = True
            if self.engine is not None and self.engine.pool.lock.acquire(blocking=False):
                try:
                    diagnostic["pool"] = self.engine.pool.snapshot()
                finally:
                    self.engine.pool.lock.release()
            else:
                diagnostic["pool_lock_busy"] = True
            print(json.dumps(diagnostic, ensure_ascii=True), file=sys.stderr, flush=True)
            raise
        finally:
            with self.condition:
                self.stopping = True
                for gate in self.gates.values():
                    gate.set()
            if self.engine is not None:
                self.engine.close()


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--seconds", type=float, default=60, help="time budget for starting new cases"
    )
    parser.add_argument("--seed", type=int, default=20261208, help="seed of the first case")
    parser.add_argument("--cases", type=int, help="optional maximum number of distinct cases")
    args = parser.parse_args()
    if not math.isfinite(args.seconds) or args.seconds <= 0:
        parser.error("--seconds must be positive and finite")
    if args.cases is not None and args.cases <= 0:
        parser.error("--cases must be positive")
    started = last_report = time.monotonic()
    totals: Counter[str] = Counter()
    print(
        f"Offline DAG soak seed={args.seed} seconds={args.seconds:g} cases={args.cases}", flush=True
    )
    try:
        while (not totals["cases"] or time.monotonic() - started < args.seconds) and (
            args.cases is None or totals["cases"] < args.cases
        ):
            case_seed = args.seed + totals["cases"]
            with tempfile.TemporaryDirectory(prefix="mio-dag-soak-") as directory:
                totals.update(Scenario(case_seed, Path(directory) / "jobs.sqlite").run())
            now = time.monotonic()
            if now - last_report >= 5:
                print(
                    f"progress elapsed={now - started:.1f}s {dict(sorted(totals.items()))}",
                    flush=True,
                )
                last_report = now
    except KeyboardInterrupt:
        print("Stopped; workers and temporary databases were closed.", file=sys.stderr)
        return 130
    except Exception:
        traceback.print_exc()
        return 1
    print(
        f"PASS elapsed={time.monotonic() - started:.1f}s {dict(sorted(totals.items()))}", flush=True
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
