"""装配队列 on the server (legacy production queue).

The workshop queue lists every draft album as a task card.  This module keeps what the legacy
server kept so it survives reloads and does not depend on an open page:

* ``order`` — the card order (drag to reorder); albums not listed follow, oldest first;
* ``lane`` — 「按顺序开始生成」: albums started one after another.  When the job of the album the
  lane started ends (finished, failed, stopped, held for review, or auto-paused after repeated
  failures) the next album starts; a manual pause holds the lane like 全局暂停;
* ``concurrency`` — the default number of panels an album renders at once.  Albums may set their
  own (``Series.concurrency``); a change reaches running jobs from their next panel.

The lane never invents work: an album with every panel already in the album is skipped, and an
album that cannot start (deleted, no panels, a render error) gets a notice and is skipped.
"""

from __future__ import annotations

import json
import logging
import shutil
import threading
from pathlib import Path

from .jobs import JobConflict, JobEngine, JobNotFound
from .jobs.operations import operation_serialized
from .models import Episode, Panel, Series, WorkshopQueue, new_id
from .pipeline import panel_refs
from .pipeline.render_history import (
    DraftDeliveryConflict,
    canceled_drafts,
    pending_draft_deliveries,
)
from .storage import NotFound

log = logging.getLogger("mio.queue")

RENDER_KIND = "comfy.render"
ACTIVE = ("queued", "running", "paused", "blocked")
# Free disk space below which the queue warns, and below which the lane stops starting albums.
LOW_DISK = 500 * 1024 * 1024
CRITICAL_DISK = 200 * 1024 * 1024
LANE_RECHECK_SECONDS = 5


def load_queue(store) -> WorkshopQueue:
    try:
        doc = store.get_doc("workshop_queue", "queue")
    except NotFound:
        return WorkshopQueue()
    assert isinstance(doc, WorkshopQueue)
    return doc


def default_window(store, series: Series) -> int | None:
    """The panel concurrency for a render of ``series``: its own, else the queue default for
    albums waiting in the queue (drafts); None = the engine's automatic window."""
    if series.concurrency:
        return series.concurrency
    if series.status == "draft":
        return load_queue(store).concurrency
    return None


def missing_draft_ids(episode: Episode) -> list[str]:
    """An undecided base candidate, including an older draft, awaits an author's choice."""
    populated = {t.panel_id for t in episode.takes if not t.variant_id and t.status != "rejected"}
    return [p.id for p in episode.ordered_panels() if not p.locked and p.id not in populated]


def _failed_draft_ids(engine: JobEngine, episode_id: str) -> set[str]:
    """Only an actual later result supersedes a failure, not an unsent cancellation or skip."""
    # The ordinary case has no failed item. Avoid decoding a chapter's completed workflows.
    if not engine.db.execute(
        """SELECT 1 FROM jobs j JOIN job_items i ON i.job_id = j.id
           WHERE j.owner = ? AND j.kind IN ('comfy.render', 'cloud.render')
             AND i.state = 'failed' LIMIT 1""",
        (episode_id,),
    ).fetchone():
        return set()
    rows = engine.db.execute(
        """SELECT j.id, i.state, json_extract(i.input_json, '$.meta.panel_id') AS panel
           FROM jobs j JOIN job_items i ON i.job_id = j.id
           WHERE j.owner = ? AND j.kind IN ('comfy.render', 'cloud.render')
             AND i.state IN ('failed', 'complete')
             AND coalesce(json_extract(i.input_json, '$.meta.variant_id'), '') = ''
             AND coalesce(json_extract(i.input_json, '$.meta.edit'), 0) IN (0, '')
             AND coalesce(json_extract(i.input_json, '$.meta.stage'), 'draft') IN ('draft', 'shape')
           ORDER BY i.updated DESC, j.created DESC, j.id, i.idx""",
        (episode_id,),
    )
    latest = {}
    failed = set()
    for job, state, panel in rows:
        # Sibling candidates belong to one request. Keep all its explicit failures visible.
        if panel and latest.setdefault(panel, job) == job and state == "failed":
            failed.add(panel)
    return failed


def fillable_draft_ids(
    engine: JobEngine, series: Series, episode: Episode, panels: list[Panel]
) -> set[str]:
    """Filter a frozen fill selection without expanding it or changing the original intent."""
    available = set(missing_draft_ids(episode)).intersection(p.id for p in panels)
    if not available:
        return available
    with engine.lock:
        failed = _failed_draft_ids(engine, episode.id)
        if failed & available:
            # A retained result has a specific recovery link. Do not silently filter it out.
            retained = pending_draft_deliveries(engine, episode.id)
            for position, panel in enumerate(episode.ordered_panels(), 1):
                if panel.id in available and (source := retained.get((panel.id, None))):
                    raise DraftDeliveryConflict(position, source)
            available -= failed

    if not available or len(available) == len(episode.panels):
        return available
    # Re-evaluate current manual references and expanded directives. An adopted source no
    # longer needs an edge, even if a previous attempt skipped an entire chain of children.
    children: dict[str, list[str]] = {}
    for panel in panels:
        if panel.id in available:
            _, parents = panel_refs.choices(series, episode, panel)
            for parent in parents:
                children.setdefault(parent, []).append(panel.id)
    blocked = list(children.keys() - available)
    while blocked:
        for child in children.get(blocked.pop(), ()):
            if child in available:
                available.remove(child)
                blocked.append(child)
    return available


def lane_finished(job: dict | None) -> bool:
    """The lane moves on once the job needs nothing more from the scheduler."""
    if job is None:
        return True
    if job["state"] in ("completed", "failed", "canceled", "blocked"):
        return True
    # Auto-paused after the failure limit (error set) ≠ a pause the user asked for.
    return job["state"] == "paused" and bool(job.get("error"))


class ProductionQueue:
    def __init__(self, store, engine, render, data_dir: str | Path, autostart: bool = True):
        self.store = store
        self.engine = engine
        self.render = render
        self.data_dir = Path(data_dir)
        self.lock = threading.RLock()
        self.kick = threading.Event()
        self.closed = False
        queue = load_queue(store)
        self._active_job = queue.active_job
        self._has_lane_work = self._lane_needs_recheck(queue)
        self._unsubscribe = engine.subscribe(self._on_event)
        self.thread = threading.Thread(target=self._loop, name="mio-queue", daemon=True)
        if autostart:
            self.thread.start()

    # ------------------------------------------------------------------ lifecycle
    def close(self) -> None:
        self.closed = True
        self.kick.set()
        self._unsubscribe()
        if self.thread.is_alive():
            self.thread.join(timeout=2)

    def _on_event(self, event: dict) -> None:
        if event.get("job_id") == self._active_job and event.get("idx") is None:
            self.kick.set()

    def _loop(self) -> None:
        failed = False
        while not self.closed:
            # Still recheck a real lane, e.g. when disk space may recover without
            # an application event. An empty or held lane can sleep indefinitely.
            needs_recheck = self._has_lane_work or failed
            self.kick.wait(LANE_RECHECK_SECONDS if needs_recheck else None)
            self.kick.clear()
            if self.closed:
                break
            failed = False
            try:
                self.advance()
            except Exception:  # never let the lane thread die
                log.exception("queue advance failed")
                failed = True

    # ------------------------------------------------------------------ state
    def state(self) -> WorkshopQueue:
        return load_queue(self.store)

    def generating_albums(self) -> set[str]:
        """Read lane and render ownership for the shelf without advancing any queued work."""
        waiting = set(self.state().lane)
        with self.engine.lock:
            owners = [
                row[0]
                for row in self.engine.db.execute(
                    """SELECT DISTINCT owner FROM jobs
                       WHERE kind IN ('comfy.render', 'cloud.render')
                         AND state IN ('queued', 'running', 'paused', 'blocked')
                         AND owner != ''"""
                )
            ]
        if owners:
            rows = self.store._rows(
                """SELECT DISTINCT series_id FROM episodes
                   WHERE id IN (SELECT value FROM json_each(?)) AND deleted_at IS NULL""",
                (json.dumps(owners),),
            )
            waiting.update(row["series_id"] for row in rows)
        return waiting

    @staticmethod
    def _lane_needs_recheck(q: WorkshopQueue) -> bool:
        return bool(q.active_job or (q.lane and not q.paused))

    def _save(self, q: WorkshopQueue) -> WorkshopQueue:
        saved = self.store.put_doc(q)
        self._active_job = q.active_job
        needs_recheck = self._lane_needs_recheck(q)
        wake = needs_recheck and not self._has_lane_work
        self._has_lane_work = needs_recheck
        if wake:
            self.kick.set()
        return saved

    def fault(self) -> str | None:
        """A storage warning for the queue page (legacy 存储异常横幅)."""
        try:
            free = shutil.disk_usage(self.data_dir).free
        except OSError as exc:
            return f"无法读取数据目录：{exc}"
        if free < LOW_DISK:
            mb = free // (1024 * 1024)
            held = "，已暂停启动后续任务" if free < CRITICAL_DISK else ""
            return f"数据目录所在磁盘只剩 {mb} MB{held}。请清理磁盘后继续。"
        return None

    def _disk_critical(self) -> bool:
        try:
            return shutil.disk_usage(self.data_dir).free < CRITICAL_DISK
        except OSError:
            return True

    # ------------------------------------------------------------------ commands
    def start(self, album_ids: list[str]) -> WorkshopQueue:
        """Queue albums behind the lane (in the given order) and release a held lane."""
        with self.lock:
            q = self.state()
            for album_id in album_ids:
                if album_id not in q.lane and album_id != q.active:
                    q.lane.append(album_id)
                    q.lane_tokens[album_id] = new_id("lane")
                q.notices.pop(album_id, None)
            q.paused = False
            self._save(q)
        return self.advance()

    def remove(self, album_id: str) -> WorkshopQueue:
        """移出队列: the album no longer waits in the lane (a started job is not touched)."""
        with self.lock:
            q = self.state()
            q.lane = [a for a in q.lane if a != album_id]
            q.lane_tokens.pop(album_id, None)
            return self._save(q)

    def hold(self, paused: bool) -> WorkshopQueue:
        with self.lock:
            q = self.state()
            q.paused = paused
            self._save(q)
        return self.advance() if not paused else self.state()

    def clear(self) -> WorkshopQueue:
        """停止全部: the lane is emptied (the caller stops the jobs themselves)."""
        with self.lock:
            q = self.state()
            q.lane, q.active, q.active_job, q.paused = [], None, None, False
            q.lane_tokens.clear()
            return self._save(q)

    def set_order(self, album_ids: list[str]) -> WorkshopQueue:
        with self.lock:
            q = self.state()
            seen: set[str] = set()
            q.order = [a for a in album_ids if not (a in seen or seen.add(a))]
            # The lane follows the card order, as it did in the legacy queue.
            rank = {a: i for i, a in enumerate(q.order)}
            q.lane.sort(key=lambda a: rank.get(a, len(rank)))
            return self._save(q)

    def set_concurrency(self, value: int | None) -> WorkshopQueue:
        with self.lock:
            q = self.state()
            q.concurrency = value
            q = self._save(q)
        for series in self.store.list_series():
            if series.kind == "album" and series.status == "draft" and not series.concurrency:
                self.retune(series)
        return q

    def retune(self, series: Series) -> None:
        """Apply the album's concurrency to its running render jobs (from their next panel)."""
        window = default_window(self.store, series) or self.render.auto_window()
        for episode in self.store.list_episodes(series.id):
            for job in self.engine.list(owner=episode.id, active_only=True):
                if job["kind"] == RENDER_KIND and job["window"] != window:
                    self.engine.set_window(job["id"], window)

    def track(self, album_id: str) -> None:
        """A new album (assembled, cloned, 试绘) takes the last card.  Albums the order does not
        know yet (made before the queue kept one) are listed first, oldest first."""
        with self.lock:
            q = self.state()
            if album_id in q.order:
                return
            known = set(q.order) | {album_id}
            older = sorted(
                (
                    s
                    for s in self.store.list_series()
                    if s.kind == "album" and s.status == "draft" and s.id not in known
                ),
                key=lambda s: (s.created_at, s.id),
            )
            q.order = [*q.order, *(s.id for s in older), album_id]
            self._save(q)

    def forget(self, album_id: str) -> None:
        """An album left the queue (trashed, moved to the shelf)."""
        with self.lock:
            q = self.state()
            if album_id in q.lane or album_id in q.order or album_id in q.notices:
                q.lane = [a for a in q.lane if a != album_id]
                q.lane_tokens.pop(album_id, None)
                q.order = [a for a in q.order if a != album_id]
                q.notices.pop(album_id, None)
                self._save(q)

    @operation_serialized
    def render_missing(
        self,
        series_id: str,
        episode_id: str,
        panel_ids: list[str],
        idempotency_key: str,
        *,
        candidates: int | None = 1,
    ) -> dict | None:
        """Submit an explicit chapter selection without taking over a lane or a running job."""
        with self.lock:
            live = self.store._rows(
                """SELECT 1 FROM episodes e JOIN series s ON e.series_id = s.id
                   WHERE e.id = ? AND s.id = ? AND e.deleted_at IS NULL AND s.deleted_at IS NULL
                     AND json_extract(s.payload_json, '$.kind') IN ('album', 'workshop')""",
                (episode_id, series_id),
            )
            if not live:
                raise NotFound("找不到这部作品中的指定章节，请刷新后重试")
            # Keep the original selection in the frozen intent. The planner filters locks
            # and delivered images again, and validates the intent on a lost-response retry.
            key = f"missing:{idempotency_key}"
            if self.engine.find_submission(key) is None:
                if series_id in self.state().lane:
                    raise JobConflict("这本画册已在顺序队列中，请到装配队列查看进度")
                occupied = self._occupied_panels(episode_id)
                if any(occupied.get(pid) == "uncertain" for pid in panel_ids):
                    raise JobConflict("有分幕的结果未确认，请先到任务详情核对")
                if any(pid in occupied for pid in panel_ids):
                    raise JobConflict("分幕已有生成任务，请到任务详情查看进度")
            return self.render.render(
                episode_id,
                panel_ids,
                candidates=candidates,
                adopt_first=True,
                only_missing=True,
                idempotency_key=key,
            )

    # ------------------------------------------------------------------ the lane
    def _occupied_panels(self, episode_id: str) -> dict[str, str]:
        """A lane receipt can be gone while its original render still needs review."""
        with self.engine.lock:
            # Canceled requests are no longer active but may already have been billed.
            occupied = {
                panel: "uncertain"
                for panel, variant in canceled_drafts(self.engine, episode_id)
                if variant is None
            }
            for panel, state in self.engine.db.execute(
                """SELECT json_extract(i.input_json, '$.meta.panel_id'), i.state
                   FROM jobs j JOIN job_items i ON i.job_id = j.id
                   WHERE j.owner = ? AND j.kind IN ('comfy.render', 'cloud.render')
                     AND i.state IN ('pending', 'running', 'uncertain')
                     AND coalesce(json_extract(i.input_json, '$.meta.variant_id'), '') = ''
                     AND coalesce(json_extract(i.input_json, '$.meta.edit'), 0) IN (0, '')""",
                (episode_id,),
            ):
                if panel and occupied.get(panel) != "uncertain":
                    occupied[panel] = state
        return occupied

    @operation_serialized
    def advance(self) -> WorkshopQueue:
        with self.lock:
            q = self.state()
            recovered = False
            if not q.active_job:
                # A launch can have committed before its active_job receipt was saved. Bind it
                # before honoring pause/reorder/disk checks, without starting any more work.
                for album_id in q.lane:
                    token = q.lane_tokens.get(album_id)
                    job = self.engine.find_submission(token) if token else None
                    if job is not None:
                        q.active, q.active_job = album_id, job["id"]
                        q.lane.remove(album_id)
                        q.lane_tokens.pop(album_id, None)
                        recovered = True
                        break
            if q.active_job:
                try:
                    job = self.engine.get(q.active_job, items=False)
                except JobNotFound:
                    job = None
                if not lane_finished(job):
                    return self._save(q) if recovered else q
                q.active, q.active_job = None, None
                recovered = True
            if q.paused or not q.lane or self._disk_critical():
                return self._save(q) if recovered else q
            while q.lane:
                album_id = q.lane[0]
                token = q.lane_tokens.get(album_id)
                if token is None:
                    # Old queues have no intent token. Commit it before the job can exist.
                    token = q.lane_tokens[album_id] = new_id("lane")
                    self._save(q)
                try:
                    job = self._start_album(album_id, token)
                except Exception as exc:  # the album is skipped; the card says why
                    # Submission can commit and then fail while reporting its result.
                    job = self.engine.find_submission(token)
                    if job is None:
                        log.info("queue: %s not started: %s", album_id, exc)
                        q.notices[album_id] = str(exc) or exc.__class__.__name__
                q.lane.pop(0)
                q.lane_tokens.pop(album_id, None)
                if job is None:
                    continue
                q.active, q.active_job = album_id, job["id"]
                break
            return self._save(q)

    @operation_serialized
    def _start_album(self, album_id: str, token: str) -> dict | None:
        # Recover the frozen request even if it finished or the album changed meanwhile.
        existing = self.engine.find_submission(token)
        if existing is not None:
            return existing
        series = self.store.get_series(album_id)
        if series.deleted_at or series.kind != "album":
            return None
        episodes = self.store.list_episodes(album_id)
        if not episodes:
            raise ValueError("这本画册没有分幕")
        with self.engine.lock:
            occupied = self._occupied_panels(episodes[0].id)
            retained = {
                panel
                for panel, variant in pending_draft_deliveries(self.engine, episodes[0].id)
                if variant is None
            }
        # A worker can finish during inspection. Read the latest candidates and locks last.
        episode = self.store.get_episode(episodes[0].id)
        missing = missing_draft_ids(episode)
        available = [panel for panel in missing if panel not in occupied and panel not in retained]
        if not available:
            if retained.intersection(p.id for p in episode.panels):
                raise ValueError("有分幕已出图但保存失败，请到任务详情重新保存")
            if any(occupied.get(p.id) == "uncertain" for p in episode.panels):
                raise ValueError("有分幕的结果未确认，请先到任务详情核对，避免重复生成")
            if missing:
                raise ValueError("缺图分幕已有生成任务，请到任务详情查看进度")
            return None
        job = self.render.render(
            episode.id, available, adopt_first=True, only_missing=True, idempotency_key=token
        )
        if job is None and set(available).intersection(
            missing_draft_ids(self.store.get_episode(episode.id))
        ):
            raise ValueError("请在原任务重试失败分幕，或先生成并采用缺少的参考图")
        return job
