"""Frozen registry dependencies shared by built-in and extension jobs."""

import copy
import json
from collections import OrderedDict


class ReferenceCache:
    """Bound frozen references by job count and serialized bytes; use under engine.lock."""

    def __init__(self, max_jobs=128, max_bytes=1024 * 1024):
        self.max_jobs = max_jobs
        self.max_bytes = max_bytes
        self._entries = OrderedDict()
        self._bytes = 0

    def get(self, job_id):
        entry = self._entries.get(job_id)
        if entry is None:
            return None
        self._entries.move_to_end(job_id)
        return entry[0]

    def put(self, job_id, refs):
        size = 0
        for ref in refs:
            size += len(json.dumps(ref, ensure_ascii=False, separators=(",", ":")).encode("utf-8"))
            if size > self.max_bytes:
                return
        if self.max_jobs < 1:
            return
        self.discard(job_id)
        while self._entries and (
            len(self._entries) >= self.max_jobs or self._bytes + size > self.max_bytes
        ):
            self.discard(next(iter(self._entries)))
        self._entries[job_id] = (refs, size)
        self._bytes += size

    def discard(self, job_id):
        entry = self._entries.pop(job_id, None)
        if entry is not None:
            self._bytes -= entry[1]

    def clear(self):
        self._entries.clear()
        self._bytes = 0


def references(value):
    """Inspect only documented execution envelopes, never story data or node options."""
    if not isinstance(value, dict):
        return
    for ref in value.get("dependencies", []):
        if isinstance(ref, dict) and {"point", "id", "source", "digest", "contract"} <= ref.keys():
            yield ref
    for stage in value.get("stages", []):
        if not isinstance(stage, dict):
            continue
        for key in ("output_adapters", "frontend_state"):
            for plan in (stage.get(key) or {}).values():
                if isinstance(plan, dict) and isinstance(plan.get("adapter"), dict):
                    yield plan["adapter"]
    # A cloud request freezes its later local chain under this explicit field.
    yield from references(value.get("refinement"))


def job_references(engine, job_id):
    # Submit is the only writer of snapshot/input JSON. Cache only their references,
    # preserving duplicate entries and extra fields, never the surrounding payloads.
    # Build under the database lock so simultaneous checks scan a job just once. No
    # cursor or lock survives yielding to arbitrary consumers.
    with engine.lock:
        refs = engine._dependency_cache.get(job_id)
        if refs is None:
            row = engine.db.execute(
                "SELECT snapshot_json FROM jobs WHERE id = ?", (job_id,)
            ).fetchone()
            if row is None:
                return
            collected = list(references(json.loads(row[0])))
            for item in engine.db.execute(
                "SELECT input_json FROM job_items WHERE job_id = ?", (job_id,)
            ):
                collected.extend(references(json.loads(item[0])))
            refs = tuple(collected)
            engine._dependency_cache.put(job_id, refs)
    for ref in refs:
        yield copy.deepcopy(ref)


def available(registry, ref):
    if ref["point"] in ("comfy_output_adapter", "comfy_state_adapter"):
        from ..comfy.contracts import builtin, builtin_ref

        if builtin(ref["point"], ref["id"]) and ref == builtin_ref(ref["point"], ref["id"]):
            return True
    return any(
        (item.source, item.meta.get("digest", ""), item.meta.get("contract", 1))
        == (ref["source"], ref["digest"], ref["contract"])
        for item in registry.layers(ref["point"], ref["id"])
    )


def missing(engine, job_id):
    return [ref for ref in job_references(engine, job_id) if not available(engine.registry, ref)]
