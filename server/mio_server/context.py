"""Application context: one object that owns every store, service and background thread.

``AppContext.create(data_dir)`` is what the API, the CLI and tests use; everything registers in
the internal :class:`~mio_server.registry.Registry` exactly as future extensions will
(ROADMAP §2.4, P1 = internal only).
"""

from __future__ import annotations

import hashlib
import logging
import os
import threading
from contextlib import ExitStack
from dataclasses import dataclass, field
from pathlib import Path
from typing import Callable

from . import settings as SET
from . import themes as TH
from .album import render as AR
from .album.readers import READERS, builtin_reader
from .album.templates import builtin_templates
from .assets import AssetStore
from .auth import TokenStore
from .backups.startup import prepare_workspace
from .comfy.client import ComfyClient
from .comfy.compile import BUILTINS
from .comfy.executor import ComfyRenderExecutor
from .exporting import ExportService
from .extensions import ExtensionManager
from .hooks import HookBus
from .jobs import JobEngine, ResourcePool
from .motion import export as MX
from .pipeline import export as X
from .pipeline import lettering as LT
from .pipeline import providers as PV
from .pipeline import strip as SP
from .pipeline.cloud_jobs import CloudExecutor
from .pipeline.qa import QAService
from .pipeline.reading import ReadingCache
from .pipeline.render import RenderService
from .queue import ProductionQueue
from .registry import Registry
from .render_models import ComfyInstance
from .storage import SQLiteStore
from .theme_packages import ThemePackageManager
from .trash import Trash
from .update import Updater
from .update.recovery import host as update_host
from .webhooks import Dispatcher

INSTALL_ROOT = Path(__file__).resolve().parents[2]

log = logging.getLogger("mio")


class _LiveTextClient:
    def __init__(self, contribution, client):
        self._contribution, self._client = contribution, client

    def chat_json(self, *args, **kwargs):
        return self._contribution.invoke_method(self._client, "chat_json", *args, **kwargs)

    def vision_json(self, *args, **kwargs):
        return self._contribution.invoke_method(self._client, "vision_json", *args, **kwargs)


def _live_binding_rules(registry):
    return tuple(
        (f"{item.source}:{item.id}", lambda graph, item=item: item.invoke(item.value, graph))
        for item in registry.all("workflow_binding")
    )


def default_data_dir() -> Path:
    return Path(os.environ.get("MIO_V3_DATA", "data/runtime/v3"))


@dataclass
class AppContext:
    data_dir: Path
    store: SQLiteStore
    assets: AssetStore
    engine: JobEngine
    registry: Registry
    render: RenderService
    qa: QAService
    trash: Trash
    llm_factory: Callable
    comfy_client_factory: Callable = ComfyClient
    closers: list[Callable[[], None]] = field(default_factory=list)
    extensions: ExtensionManager | None = None
    theme_packages: ThemePackageManager | None = None
    tokens: TokenStore | None = None
    webhooks: Dispatcher | None = None
    updater: Updater | None = None
    queue: ProductionQueue | None = None
    reading: ReadingCache = field(default_factory=ReadingCache)
    exports: ExportService | None = None
    extension_services: dict = field(default_factory=dict)
    host_app: object | None = None
    image_llm_factory: Callable | None = None
    _close_lock: threading.RLock = field(default_factory=threading.RLock, init=False, repr=False)
    _closing: bool = field(default=False, init=False, repr=False)

    @classmethod
    def create(
        cls,
        data_dir: str | Path | None = None,
        *,
        autostart: bool = True,
        llm_factory: Callable | None = None,
        comfy_client_factory: Callable = ComfyClient,
        seed_instance: bool = True,
        memory: bool = False,
    ) -> "AppContext":
        from .fs_paths import regular_path_metadata

        data_dir = Path(data_dir or default_data_dir()).absolute()
        regular_path_metadata(data_dir, directory=True, missing=True)
        data_dir = data_dir.resolve()
        with ExitStack() as startup:
            runtime = update_host.runtime_lease(INSTALL_ROOT)
            startup.callback(runtime.close)
            lease = None if memory else prepare_workspace(data_dir)
            if lease:
                startup.callback(lease.release)
            ctx = cls._create(
                data_dir,
                autostart=autostart,
                llm_factory=llm_factory,
                comfy_client_factory=comfy_client_factory,
                seed_instance=seed_instance and not (lease and lease.restored),
                memory=memory,
                startup=startup,
                restored=bool(lease and lease.restored),
            )
            if lease:
                lease.acknowledge_startup()
                ctx.closers.insert(0, lease.release)
            ctx.closers.insert(0, runtime.close)
            startup.pop_all()
            return ctx

    @classmethod
    def _create(
        cls,
        data_dir,
        *,
        autostart,
        llm_factory,
        comfy_client_factory,
        seed_instance,
        memory,
        startup,
        restored,
    ) -> "AppContext":
        data_dir = Path(data_dir or default_data_dir())
        data_dir.mkdir(parents=True, exist_ok=True)
        store = SQLiteStore(":memory:" if memory else data_dir / "mio.sqlite3")
        startup.callback(store.close)
        assets = AssetStore(data_dir / "assets", store)
        engine = JobEngine(
            ":memory:" if memory else data_dir / "jobs.sqlite3",
            pool=ResourcePool(),
            autostart=False,
        )
        startup.callback(engine.close)
        engine.artifact_store = assets
        assets.retained_results = engine.retained_result_assets
        assets.retained_guard = lambda: engine.lock
        llm = llm_factory or SET.llm_factory(store)
        render = RenderService(store, assets, engine)
        render.seed_builtins()
        qa = QAService(store, assets, engine, llm)
        ctx = cls(
            data_dir,
            store,
            assets,
            engine,
            engine.registry,
            render,
            qa,
            Trash(store, engine),
            llm,
            comfy_client_factory,
        )
        ctx.image_llm_factory = llm
        # Explicit injection remains available to tests and embedded callers.
        ctx.llm_factory = llm_factory or ctx.text_client
        qa.llm_factory = ctx.llm_factory
        if seed_instance and not store.list_docs("instance"):
            store.put_doc(ComfyInstance(id="comfy_local"))
        ctx.refresh_instances()
        ctx._register_builtins()
        ctx.theme_packages = ThemePackageManager(ctx)
        ctx.theme_packages.load_all()
        for theme in store.list_docs("theme"):
            ctx.registry.register(
                "theme", theme.id, theme, source="user", title=theme.name, replace=True
            )
        ctx.registry.on(
            "registry.changed",
            lambda event: (
                ctx.reading.clear()
                if event.get("point") == "layout" or "removed" in event
                else None
            ),
        )
        render.hooks = ctx.registry.hooks
        render.binding_rules = lambda: _live_binding_rules(ctx.registry)
        engine.subscribe(lambda event: ctx.hooks.action("job.event", event))
        ctx.tokens = TokenStore(store)
        ctx.updater = Updater(ctx.data_dir, INSTALL_ROOT, startup_enabled=autostart)
        startup.callback(ctx.updater.close)
        ctx.webhooks = Dispatcher(store, engine)
        startup.callback(ctx.webhooks.close)
        ctx.webhooks.attach(ctx.hooks)
        ctx.extensions = ExtensionManager(ctx)
        startup.callback(ctx.extensions.close)
        ctx.extensions.load_all()
        # Registering executors precedes their layout/exporter dependencies.
        engine.refresh_executor_jobs()
        if not memory:
            ctx.exports.cleanup_startup()
        try:
            purged = 0 if restored else ctx.trash.expire(ctx.settings().trash_days)
            if purged:
                log.info("trash: purged %d expired items", purged)
        except Exception:  # never block start-up on housekeeping
            log.exception("trash expiry failed")
        ctx.queue = ProductionQueue(store, engine, render, data_dir, autostart=autostart)
        startup.callback(ctx.queue.close)
        # Closers run last-first: the lane thread stops before the engine and the store.
        ctx.closers += [
            store.close,
            engine.close,
            ctx.webhooks.close,
            ctx.queue.close,
            ctx.reading.clear,
            ctx.extensions.close,
            ctx.updater.close,
        ]
        # Executors (including reviewed extensions) must exist before replaying local results.
        engine.recover_deliveries()
        if autostart:
            engine.start()
        return ctx

    # ------------------------------------------------------------- helpers
    def text_client(self):
        providers = self.registry.all("text_provider")
        if not providers:
            from .jobs import JobConflict

            raise JobConflict("请先启用提供文本模型的扩展")
        provider = providers[-1]
        return _LiveTextClient(provider, provider.invoke(provider.value))

    def image_backend(self, channel_id: str = ""):
        kinds = {c.id: c for c in self.registry.all("cloud_adapter")}
        return SET.image_backend(self.settings(), self.image_llm_factory, channel_id, kinds=kinds)

    def settings(self) -> SET.AppSettings:
        return SET.load(self.store)

    @property
    def hooks(self) -> HookBus:
        return self.registry.hooks

    def refresh_instances(self) -> None:
        self.engine.pool.set_instances(self.store.list_docs("instance"))

    def close(self) -> None:
        # Concurrent callers share the whole shutdown barrier, including the workspace
        # lease. A callback may reenter on this thread without draining later resources.
        with self._close_lock:
            if self._closing:
                return
            self._closing = True
            control_error = None
            try:
                while self.closers:
                    try:
                        self.closers.pop()()
                    except BaseException as exc:
                        log.exception("close failed")
                        if not isinstance(exc, Exception) and control_error is None:
                            control_error = exc
            finally:
                self._closing = False
            if control_error is not None:
                raise control_error

    def _register_builtins(self) -> None:
        from .comfy.contracts import register_builtins
        from .comfy.slot_adapters import register_builtins as register_slot_adapters
        from .pipeline.file_export import write_export

        reg = self.registry
        register_builtins(reg)
        register_slot_adapters(reg)
        self.exports = ExportService(self)
        executors = {
            "comfy.render": ComfyRenderExecutor(
                self.assets,
                self.comfy_client_factory,
                on_result=self.render.apply_result,
                registry=reg,
            ),
            "cloud.render": CloudExecutor(
                self.assets, self.image_llm_factory, self.render, backend=self.image_backend
            ),
            "qa.check": self.qa,
            "export.render": self.exports,
        }
        executors["cloud.render"].comfy = executors["comfy.render"]
        for kind, executor in executors.items():
            self.engine.register(
                kind,
                executor,
                source="builtin",
                digest=hashlib.sha256(f"mio-executor-v1:{kind}".encode()).hexdigest(),
                resources=("comfy",)
                if kind == "comfy.render"
                else (("local", "comfy") if kind == "cloud.render" else ("local",)),
            )
        for fmt in X.FORMATS:
            reg.register(
                "exporter",
                fmt,
                X.export,
                title=fmt,
                interface="strip",
                file_writer=write_export,
                contract=1,
                digest=hashlib.sha256(b"mio-file-export-v1").hexdigest(),
            )
        for pid, preset in X.PRESETS.items():
            reg.register("slice_preset", pid, preset, title=preset.label)
        reg.register(
            "prompt_dialect", "tags", "danbooru", title="Danbooru 标签（SDXL / Illustrious）"
        )
        reg.register(
            "prompt_dialect", "natural", "natural", title="自然语言（Qwen-Image / Flux / 云端）"
        )
        for step, title in (
            ("qa", "VLM 质检与自动挑选"),
            ("inpaint", "局部重绘"),
            ("outpaint", "外扩"),
            ("edit", "指令编辑"),
            ("finalize", "成品档"),
        ):
            reg.register("pipeline_step", step, step, title=title)
        for wid, (name, _) in BUILTINS.items():
            reg.register("workflow_template", wid, wid, title=name)
        reg.register(
            "layout",
            "strip.default",
            SP.layout,
            title="条漫默认版式",
            contract=1,
            digest=hashlib.sha256(b"mio-strip-layout-v1").hexdigest(),
        )
        reg.register("script_template", "generate", "generate", title="一句话生成剧本")
        reg.register("script_template", "revise", "revise", title="按要求修改剧本（可审阅 diff）")
        reg.register("provider", "comfyui", "comfyui", title="ComfyUI（本地 / 局域网，多实例）")
        for theme in TH.BUILTIN:
            reg.register("theme", theme.id, theme, title=theme.name)
        for name, title in READERS.items():
            reader = builtin_reader(name)
            reg.register("album_reader", name, reader, title=title, digest=reader.digest)
        for tpl in builtin_templates():
            reg.register("album_template", tpl.id, tpl, title=tpl.title)
        for tpl in self.store.list_docs("album_template"):
            reg.register(
                "album_template", tpl.id, tpl, source="user", title=tpl.title, replace=True
            )
        reg.register(
            "exporter",
            "album",
            AR.render_album,
            title="画册（离线 HTML 模板）",
            interface="album",
            contract=1,
            digest=hashlib.sha256(b"mio-album-export-v1").hexdigest(),
        )
        reg.register(
            "exporter", "motion", MX.render_motion, title="动态漫（离线播放器）", interface="motion"
        )
        reg.register(
            "cloud_adapter",
            "chat_image",
            None,
            title="LLM 图像代理",
            **PV.BUILTIN_METADATA["chat_image"],
        )
        for kind, cls in PV.KINDS.items():
            reg.register(
                "cloud_adapter",
                kind,
                cls,
                title=cls.what,
                **PV.BUILTIN_METADATA[kind],
            )
        for name in LT.SFX_PRESETS:
            reg.register("sfx_preset", name, LT.preset_style(name), title=name)
        reg.register(
            "provider", "openai-compatible", "llm", title="OpenAI 兼容接口（文本 / 视觉 / 出图）"
        )
