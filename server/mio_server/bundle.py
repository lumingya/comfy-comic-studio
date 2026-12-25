"""``.mio.zip``: a self-contained series bundle (series, episodes, assets, workflows, profiles).

Layout::

    manifest.json          {"format": "mio.bundle", "version": 1, "series_id", "counts", ...}
    series.json            the Series document
    episodes/<id>.json     every live episode (the trash is not exported)
    workflows/<id>.json    workflows referenced by the profiles below (builtins excluded)
    profiles/<id>.json     render profiles referenced by the series / its panels / variants
    assets/<sha256>.<ext>  every referenced asset, verified against its hash on import

Importing never overwrites: a series id that already exists gets fresh series / episode ids.
"""

from __future__ import annotations

import hashlib
import io
import json
import lzma
import tempfile
import zipfile
import zlib
from pathlib import Path

from .asset_refs import referenced_assets
from .fs_paths import regular_path_metadata
from .models import Episode, Series, new_id
from .render_models import RenderProfile, WorkflowDoc
from .storage import NotFound

FORMAT = "mio.bundle"
VERSION = 1
MAX_ENTRIES = 20000
MAX_UNPACKED = 4 * 1024**3  # zip-bomb guard: total uncompressed bytes
MAX_ARCHIVE_BYTES = 1024**3  # same policy for source downloads and bundle uploads
MAX_JSON_BYTES = 64 * 1024**2
MAX_TOTAL_JSON_BYTES = 128 * 1024**2
COPY_CHUNK = 1024 * 1024


class BundleError(ValueError):
    pass


class _BoundedArchiveOutput:
    """Check every ZIP write, including member headers and the final central directory."""

    def __init__(self, stream):
        self.stream = stream

    def __getattr__(self, name):
        return getattr(self.stream, name)

    def write(self, data):
        if self.stream.tell() + len(data) > MAX_ARCHIVE_BYTES:
            raise BundleError("作品包超过 1 GB，无法回导；请拆分作品后导出")
        return self.stream.write(data)


def _profile_ids(series: Series, episodes: list[Episode]) -> set[str]:
    ids = {series.default_profile_id} | {v.profile_id for v in series.variants}
    for ep in episodes:
        ids |= {p.overrides.profile_id for p in ep.panels}
    return {i for i in ids if i}


def freeze_series(store, assets, series_id: str) -> dict:
    """Capture editable documents and immutable asset identities under the store lock."""
    series = store.get_series(series_id)
    episodes = store.list_episodes(series_id)
    profiles: list[RenderProfile] = []
    for pid in sorted(_profile_ids(series, episodes)):
        try:
            profiles.append(store.get_doc("profile", pid))
        except NotFound:
            pass
    wf_ids = {s.workflow_id for p in profiles for s in [*p.draft, *p.final, *p.edits.values()]}
    workflows: list[WorkflowDoc] = []
    for wid in sorted(wf_ids):
        try:
            doc = store.get_doc("workflow", wid)
        except NotFound:
            continue
        if doc.source != "builtin":
            workflows.append(doc)
    frozen_assets = []
    for aid in sorted(referenced_assets(series, episodes, [*profiles, *workflows])):
        try:
            asset = store.get_asset(aid)
            path = assets.path(asset)
            regular_path_metadata(path, directory=False)
            if not path.is_file():
                raise NotFound(f"asset file missing: {aid}")
        except (NotFound, OSError, ValueError):
            raise BundleError(f"作品包缺少或无法读取素材：{aid}") from None
        frozen_assets.append({"asset_id": aid, "size": asset.size, "name": path.name})
    return {
        "series": [series.model_dump(mode="json")],
        "episodes": [ep.model_dump(mode="json") for ep in episodes],
        "profiles": [doc.model_dump(mode="json") for doc in profiles],
        "workflows": [doc.model_dump(mode="json") for doc in workflows],
        "source_assets": frozen_assets,
        "episode_counts": {series.id: len(episodes)},
        "dependencies": [],
    }


def write_series(snapshot, assets, path, *, checkpoint=lambda: None, progress=lambda *_: None):
    """Write a frozen bundle with bounded asset reads and cancellable copy loops."""
    series = snapshot["series"][0]

    def documents():
        yield "series.json", series
        for group in ("episodes", "workflows", "profiles"):
            for document in snapshot[group]:
                yield f"{group}/{document['id']}.json", document
        yield (
            "manifest.json",
            {
                "format": FORMAT,
                "version": VERSION,
                "series_id": series["id"],
                "title": series["title"],
                "counts": {
                    "episodes": len(snapshot["episodes"]),
                    "assets": len(snapshot["source_assets"]),
                    "workflows": len(snapshot["workflows"]),
                    "profiles": len(snapshot["profiles"]),
                },
            },
        )

    total = 2 + sum(len(snapshot[group]) for group in ("episodes", "workflows", "profiles"))
    total += len(snapshot["source_assets"])
    unpacked = sum(asset["size"] for asset in snapshot["source_assets"])
    if total > MAX_ENTRIES or unpacked > MAX_UNPACKED:
        raise BundleError("作品包文件过多或解压后超过 4 GB")
    output = Path(path)
    done = 0
    json_bytes = 0
    try:
        checkpoint()
        progress(0, total)
        with (
            output.open("w+b") as stream,
            zipfile.ZipFile(_BoundedArchiveOutput(stream), "w", zipfile.ZIP_DEFLATED) as archive,
        ):
            for name, document in documents():
                checkpoint()
                data = json.dumps(document, ensure_ascii=False, indent=1).encode("utf-8")
                json_bytes += len(data)
                if len(data) > MAX_JSON_BYTES or json_bytes > MAX_TOTAL_JSON_BYTES:
                    raise BundleError("作品包 JSON 文档超过大小上限")
                unpacked += len(data)
                if unpacked > MAX_UNPACKED:
                    raise BundleError("作品包解压后超过 4 GB")
                archive.writestr(name, data)
                done += 1
                progress(done, total)
            for asset in snapshot["source_assets"]:
                checkpoint()
                aid = asset["asset_id"]
                try:
                    source = assets.path(aid)
                    regular_path_metadata(source, directory=False)
                    digest, size = hashlib.sha256(), 0
                    with (
                        source.open("rb") as stream,
                        archive.open(
                            zipfile.ZipInfo(f"assets/{asset['name']}"), "w", force_zip64=True
                        ) as target,
                    ):
                        while chunk := stream.read(1024 * 1024):
                            checkpoint()
                            size += len(chunk)
                            if size > asset["size"]:
                                raise BundleError(f"作品包素材大小已变更：{aid}")
                            digest.update(chunk)
                            target.write(chunk)
                    if size != asset["size"] or digest.hexdigest() != aid:
                        raise BundleError(f"作品包素材内容已变更：{aid}")
                except BundleError:
                    raise
                except (NotFound, OSError, ValueError):
                    raise BundleError(f"作品包缺少或无法读取素材：{aid}") from None
                done += 1
                progress(done, total)
        checkpoint()
    except BaseException:
        output.unlink(missing_ok=True)
        raise


def export_series(store, assets, series_id: str) -> bytes:
    """Byte-returning helper for in-process consumers; HTTP downloads use the file writer."""
    import tempfile

    with store.lock:
        snapshot = freeze_series(store, assets, series_id)
    with tempfile.TemporaryDirectory(prefix="mio-bundle-") as folder:
        path = Path(folder) / "source.mio.zip"
        write_series(snapshot, assets, path)
        return path.read_bytes()


def import_series(store, assets, data) -> dict:
    """Import bytes, a path, or a caller-owned seekable binary file."""
    # Nested writes roll back visible albums, recipes and asset metadata together.
    with store.tx():
        return _import_series(store, assets, data)


def _import_series(store, assets, data) -> dict:
    try:
        z = zipfile.ZipFile(io.BytesIO(data) if isinstance(data, bytes) else data)
    except (zipfile.BadZipFile, OSError, ValueError):
        raise BundleError("不是有效的 .mio.zip 文件") from None
    with z:

        def read_member(name):
            try:
                if z.getinfo(name).file_size > MAX_JSON_BYTES:
                    raise BundleError("作品包 JSON 文档超过大小上限")
                return z.read(name)
            except (
                KeyError,
                zipfile.BadZipFile,
                RuntimeError,
                NotImplementedError,
                EOFError,
                OSError,
                lzma.LZMAError,
                zlib.error,
            ):
                raise BundleError("压缩包缺少必需文件或文件已损坏") from None

        names = z.namelist()
        if (
            len(names) > MAX_ENTRIES
            or len(names) != len(set(names))
            or any(n.startswith("/") or ".." in n.split("/") for n in names)
        ):
            raise BundleError("压缩包里的路径不安全或文件过多")
        if sum(i.file_size for i in z.infolist()) > MAX_UNPACKED:
            raise BundleError("压缩包解压后超过 4 GB")
        json_members = [
            info
            for info in z.infolist()
            if info.filename == "manifest.json"
            or info.filename == "series.json"
            or (
                any(
                    info.filename.startswith(group + "/")
                    for group in ("episodes", "profiles", "workflows")
                )
                and info.filename.endswith(".json")
            )
        ]
        if any(info.file_size > MAX_JSON_BYTES for info in json_members) or (
            sum(info.file_size for info in json_members) > MAX_TOTAL_JSON_BYTES
        ):
            raise BundleError("作品包 JSON 文档超过大小上限")
        try:
            manifest = json.loads(read_member("manifest.json"))
        except (KeyError, ValueError):
            raise BundleError("缺少 manifest.json") from None
        if (
            not isinstance(manifest, dict)
            or manifest.get("format") != FORMAT
            or type(manifest.get("version")) is not int
            or not 1 <= manifest["version"] <= VERSION
        ):
            raise BundleError("不支持的包格式或版本，请升级 Mio")
        if "series.json" not in names:
            raise BundleError("压缩包缺少 series.json")
        # Check the episode set before publishing any asset files to the workspace.
        episodes = [
            Episode.model_validate_json(read_member(n))
            for n in names
            if n.startswith("episodes/") and n.endswith(".json")
        ]
        if len({ep.id for ep in episodes}) != len(episodes):
            raise BundleError("作品包中的分话 ID 重复")
        counts = manifest.get("counts", {})
        if not isinstance(counts, dict):
            raise BundleError("作品包清单中的文件数量无效")
        if "episodes" in counts:
            expected = counts["episodes"]
            if type(expected) is not int or expected < 0:
                raise BundleError("作品包清单中的分话数量无效")
            if expected != len(episodes):
                raise BundleError(
                    f"作品包清单标明 {expected} 话，实际找到 {len(episodes)} 话，请重新导出完整作品包"
                )
        bad = []
        for name in names:
            if name.startswith("assets/") and not name.endswith("/"):
                sha = name.split("/")[-1].split(".")[0]
                try:
                    with z.open(name) as member, tempfile.TemporaryFile() as staged:
                        digest, size = hashlib.sha256(), 0
                        while chunk := member.read(COPY_CHUNK):
                            size += len(chunk)
                            if size > z.getinfo(name).file_size:
                                raise BundleError("作品包素材超过声明大小")
                            digest.update(chunk)
                            staged.write(chunk)
                        if digest.hexdigest() != sha:
                            bad.append(name)
                            continue
                        staged.seek(0)
                        assets.put_file(staged, source="bundle")
                except (
                    zipfile.BadZipFile,
                    RuntimeError,
                    NotImplementedError,
                    EOFError,
                    OSError,
                    lzma.LZMAError,
                    zlib.error,
                ):
                    raise BundleError("压缩包素材已损坏或无法读取") from None
        workflows = [
            WorkflowDoc.model_validate_json(read_member(name))
            for name in names
            if name.startswith("workflows/") and name.endswith(".json")
        ]
        profiles = [
            RenderProfile.model_validate_json(read_member(name))
            for name in names
            if name.startswith("profiles/") and name.endswith(".json")
        ]
        series = Series.model_validate_json(read_member("series.json"))
    _remap_recipes(store, series, episodes, profiles, workflows)
    for doc in [*workflows, *profiles]:
        store.put_doc(doc)
    renamed = False
    try:
        store.get_series(series.id, include_deleted=True)
        renamed = True
    except NotFound:
        pass
    if renamed:
        series = series.model_copy(
            update={"id": new_id("series"), "title": series.title + "（导入）"}
        )
    # Resolve episode IDs before persisting the series. Panel IDs stay local to the episode.
    episode_ids = {
        ep.id: new_id("episode") if renamed or _episode_exists(store, ep.id) else ep.id
        for ep in episodes
    }
    series.edition_orders = {
        template: {episode_ids[eid]: order for eid, order in orders.items() if eid in episode_ids}
        for template, orders in series.edition_orders.items()
    }
    series.deleted_at = None
    store.create_series(series)
    for ep in sorted(episodes, key=lambda e: e.order):
        update = {"id": episode_ids[ep.id], "series_id": series.id, "revision": 0}
        store.create_episode(ep.model_copy(update=update))
    return {
        "series_id": series.id,
        "episodes": len(episodes),
        "renamed": renamed,
        "bad_assets": bad,
    }


def _remap_recipes(store, series, episodes, profiles, workflows) -> None:
    """Keep imported recipes independent of destination IDs, including frozen snapshots."""
    profile_ids = {
        doc.id: new_id("profile") for doc in profiles if _exists(store, "profile", doc.id)
    }
    workflow_ids = {doc.id: new_id("wf") for doc in workflows if _exists(store, "workflow", doc.id)}

    def remap_profile(profile):
        profile.id = profile_ids.get(profile.id, profile.id)
        for stage in [*profile.draft, *profile.final, *profile.edits.values()]:
            stage.workflow_id = workflow_ids.get(stage.workflow_id, stage.workflow_id)
        return profile

    for workflow in workflows:
        workflow.id = workflow_ids.get(workflow.id, workflow.id)
    for profile in profiles:
        remap_profile(profile)
    series.default_profile_id = profile_ids.get(
        series.default_profile_id, series.default_profile_id
    )
    for variant in series.variants:
        variant.profile_id = profile_ids.get(variant.profile_id, variant.profile_id)
    for episode in episodes:
        for panel in episode.panels:
            panel.overrides.profile_id = profile_ids.get(
                panel.overrides.profile_id, panel.overrides.profile_id
            )
    frozen = series.generation
    if frozen:
        frozen.profile_id = profile_ids.get(frozen.profile_id, frozen.profile_id)
        frozen.workflow_id = workflow_ids.get(frozen.workflow_id, frozen.workflow_id)
        if frozen.profile:
            frozen.profile = remap_profile(
                RenderProfile.model_validate(frozen.profile)
            ).model_dump()
        frozen.profiles = {
            profile_ids.get(pid, pid): remap_profile(
                RenderProfile.model_validate(data)
            ).model_dump()
            for pid, data in frozen.profiles.items()
        }
        frozen.workflows = {
            workflow_ids.get(wid, wid): {
                **data,
                "id": workflow_ids.get(data.get("id"), data.get("id")),
            }
            for wid, data in frozen.workflows.items()
        }


def _exists(store, kind: str, doc_id: str) -> bool:
    try:
        store.get_doc(kind, doc_id)
        return True
    except NotFound:
        return False


def _episode_exists(store, episode_id: str) -> bool:
    try:
        store.get_episode(episode_id, include_deleted=True)
        return True
    except NotFound:
        return False
