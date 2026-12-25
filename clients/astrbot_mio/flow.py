"""Bot flows on top of the generated client, kept free of AstrBot imports so they can be tested."""

from __future__ import annotations

from urllib.parse import urlencode

try:  # inside the AstrBot plugin package
    from .mio_client import MioClient, MioError
except ImportError:  # tests / plain scripts
    from mio_client import MioClient, MioError  # type: ignore[no-redef]

__all__ = ["MioClient", "MioError", "draw", "job_summary", "series_list"]


def _adopted(episode: dict) -> set[str]:
    # strip_png uses the default variant. Other variants have independent adoptions.
    return {
        take["panel_id"]
        for take in episode["takes"]
        if take["status"] == "adopted" and take.get("variant_id") is None
    }


def _require_images(episode: dict, available: set[str]) -> None:
    panels = sorted(episode["panels"], key=lambda panel: panel["order"])
    if not panels:
        raise MioError(409, "empty_episode", "本话没有分镜，请在创作工坊检查剧本。")
    missing = [str(i) for i, panel in enumerate(panels, 1) if panel["id"] not in available]
    if missing:
        numbers = "、".join(missing[:8])
        if len(missing) > 8:
            numbers += f" 等 {len(missing)}"
        raise MioError(
            409,
            "missing_panel_images",
            f"第 {numbers} 格缺图，未导出条漫。请在创作工坊的生成任务中核对结果，补齐缺图后再导出。",
        )


def find_or_create_series(mio: MioClient, title: str) -> dict:
    for item in mio.list_series():
        if item.get("title") == title:
            return item
    return mio.create_series({"title": title})


def adopt_missing(mio: MioClient, episode: dict) -> dict:
    """Adopt the best-scoring candidate for every panel that has no adopted take yet."""
    adopted = _adopted(episode)
    missing = {panel["id"] for panel in episode["panels"]} - adopted
    best: dict[str, dict] = {}
    for take in episode["takes"]:
        if (
            take["status"] != "candidate"
            or take.get("variant_id") is not None
            or take["panel_id"] not in missing
        ):
            continue
        current = best.get(take["panel_id"])
        if current is None or (take.get("score") or 0) > (current.get("score") or 0):
            best[take["panel_id"]] = take
    # A completed job may have skipped or canceled panels. Check before changing any picks.
    _require_images(episode, adopted | best.keys())
    for panel_id, take in best.items():
        if panel_id not in adopted:
            episode = mio.adopt_take(episode["id"], take["id"])
            adopted = _adopted(episode)
    _require_images(episode, adopted)
    return episode


def _check_result(job: dict, details: str) -> None:
    """Avoid exporting a partial strip or prompting another paid request."""
    items = job.get("items", [])
    for status, action in (
        ("ready", "请在任务详情点「重新保存」，无需重新出图。"),
        ("unavailable", "请先检查原执行器和依赖，再回到任务详情恢复保存。"),
    ):
        for item in items:
            if item.get("save_status") == status:
                index = item["idx"]
                raise MioError(
                    409,
                    "job_pending_save",
                    f"第 {index + 1} 项已收到结果，尚未保存。{action}\n{details}&item={index}",
                )
    for item in items:
        if item["state"] == "uncertain":
            reason = "结果未确认"
        elif item["state"] == "canceled" and item.get("sent"):
            reason = "发出后已取消"
        else:
            continue
        index = item["idx"]
        raise MioError(
            409,
            "job_review",
            f"第 {index + 1} 项{reason}，请先在任务详情核对原请求，避免重复出图。\n{details}&item={index}",
        )
    if job["state"] != "completed":
        reason = {"failed": "失败", "canceled": "已取消"}.get(job["state"], "未完成")
        raise MioError(
            409,
            "job_" + job["state"],
            f"出图任务{reason}。请在创作工坊的生成任务中核对已发出的请求，再决定是否补图。\n{details}",
        )


def draw(
    mio: MioClient,
    sentence: str,
    *,
    series_title: str = "机器人作品",
    candidates: int = 1,
    width: int = 720,
    timeout: float = 1800,
    progress=None,
) -> tuple[dict, bytes]:
    """One sentence → script → render → adopt → strip PNG.  Needs ``write`` + ``render`` scopes."""
    say = progress or (lambda text: None)
    series = find_or_create_series(mio, series_title)
    episode = mio.generate_episode(series["id"], {"sentence": sentence})
    say(f"剧本完成：《{episode['title']}》，共 {len(episode['panels'])} 格，开始出图…")
    job_id = mio.render_episode(episode["id"], {"candidates": candidates})["id"]
    details = "/jobs?" + urlencode({"job": job_id})
    try:
        job = mio.wait_job(job_id, timeout=timeout)
    except OSError as exc:
        reason = "等待结果超时" if isinstance(exc, TimeoutError) else "查询进度时连接中断"
        raise MioError(
            504 if isinstance(exc, TimeoutError) else 502,
            "job_wait_interrupted",
            f"出图已提交，{reason}。请先到 Mio 任务详情核对进度，避免重复提交。\n{details}",
        ) from None
    _check_result(job, details)
    episode = adopt_missing(mio, mio.get_episode(episode["id"]))
    return episode, mio.strip_png(episode["id"], width=width)


def job_summary(mio: MioClient) -> str:
    active = mio.list_jobs(active=True)
    if not active:
        return "当前没有进行中的任务。"
    states = {"queued": "排队中", "running": "进行中", "blocked": "受阻", "paused": "已暂停"}
    lines = []
    for j in active[:10]:
        state = states.get(j["state"], j["state"])
        line = f"· {j.get('title') or j['kind']} · {state} · 完成 {j['done']}/{j['total']}"
        sent = j.get("sent_canceled", 0)
        pending_saves = j.get("pending_saves", 0)
        for count, label in (
            (j.get("failed", 0) - pending_saves, "失败"),
            (pending_saves, "待保存"),
            (j.get("skipped", 0), "跳过"),
            (j.get("uncertain", 0), "待核对"),
            (sent, "发出后取消，需核对"),
            (j.get("canceled_count", 0) - sent, "发出前取消"),
        ):
            if count > 0:
                line += f" · {count} 项{label}"
        lines.append(line)
    return "进行中的任务\n" + "\n".join(lines)


def series_list(mio: MioClient) -> str:
    items = mio.list_series()
    if not items:
        return "还没有作品。"
    return "作品：\n" + "\n".join(f"· {s['title']}（{s['id']}）" for s in items[:20])
