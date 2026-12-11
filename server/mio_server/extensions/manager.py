"""Discover, install, enable and load extensions from ``<data>/extensions/``.

Safety model:

* Nothing runs or registers until the user enables it, and enabling pins the folder digest.  A
  changed file ⇒ status ``changed`` ⇒ not loaded until enabled again (the user re-reviews).
* ``MIO_SAFE_MODE=1`` skips loading every extension (recovery from a broken one).
* A failing ``activate`` is contained: its contributions are rolled back and the status is
  ``error`` with the message.
"""

from __future__ import annotations

import importlib.util
import json
import logging
import os
import shutil
import sys
import tempfile
import threading
import zipfile
from dataclasses import dataclass, field
from functools import wraps
from pathlib import Path, PurePosixPath

from pydantic import ValidationError

from ..backups.extension_data import (
    regular_path,
    validate_identifier,
    validate_tree,
)
from ..hooks import HOOKS
from ..jobs.operations import operation_serialized
from ..jobs.types import JobConflict
from ..private_store import PrivateStore
from ..theme_media import validate_theme_resources
from .dependencies import ensure_requirements
from .manifest import MANIFEST, Manifest, ManifestError, digest, inside, read_manifest
from .sdk import ExtensionAPI

log = logging.getLogger("mio.extensions")

MAX_ZIP = 50 * 1024 * 1024
MAX_ENTRIES = 2000
MAX_UNPACKED = 4 * MAX_ZIP
MAX_MANIFEST_BYTES = 1024 * 1024
BUILTIN_ROOT = Path(__file__).resolve().parents[3] / "extensions"
_bytecode_policy_lock = threading.Lock()
_bytecode_policy_users = 0
_bytecode_policy_original: bool | None = None


def _retain_source_only_imports() -> None:
    """Suppress new pyc files while any extension is active; existing caches stay digest-pinned."""
    global _bytecode_policy_users, _bytecode_policy_original
    with _bytecode_policy_lock:
        if _bytecode_policy_users == 0:
            _bytecode_policy_original = sys.dont_write_bytecode
            sys.dont_write_bytecode = True
        _bytecode_policy_users += 1


def _release_source_only_imports() -> None:
    global _bytecode_policy_users, _bytecode_policy_original
    with _bytecode_policy_lock:
        if _bytecode_policy_users <= 0:
            return
        _bytecode_policy_users -= 1
        if _bytecode_policy_users == 0:
            sys.dont_write_bytecode = bool(_bytecode_policy_original)
            _bytecode_policy_original = None


class ExtensionError(ValueError):
    pass


class ExtensionCatalogBusy(JobConflict):
    """The operation catalog is being published, so a later request may retry safely."""


def _prefer_error(first, later):
    """Retain the first control exception, or otherwise the first ordinary error."""
    if first is None or (isinstance(first, Exception) and not isinstance(later, Exception)):
        return later
    return first


def catalog_transition(fn):
    """Publish a whole lifecycle change, without holding a lock while extension code runs.

    Lifecycle callers already hold the engine operation lock. The registry lock only makes
    this marker atomic with HTTP wrapper snapshots. Writes and wrapped reads reject an
    incomplete catalog; unrelated reads remain available during slow lifecycle work.
    """

    @wraps(fn)
    def changing(self, *args, **kwargs):
        with self.ctx.registry._lock:
            if not self._catalog_transitions:
                self._catalog_operations = {item.id for item in self.ctx.registry.all("operation")}
            self._catalog_transitions += 1
        try:
            return fn(self, *args, **kwargs)
        finally:
            with self.ctx.registry._lock:
                self._catalog_transitions -= 1
                if not self._catalog_transitions:
                    self._catalog_operations.clear()

    return changing


@dataclass
class Loaded:
    api: ExtensionAPI
    module: object | None = None


@dataclass
class Info:
    id: str
    folder: Path
    manifest: Manifest | None
    digest: str
    status: str  # disabled | active | changed | error | invalid
    error: str = ""
    restart_required: bool = False
    contributions: list[str] = field(default_factory=list)
    builtin: bool = False
    has_data: bool = False
    has_requirements: bool = False

    def to_json(self) -> dict:
        m = self.manifest
        return {
            "id": self.id,
            "name": m.name if m else self.id,
            "version": m.version if m else "",
            "description": m.description if m else "",
            "author": m.author if m else "",
            "homepage": m.homepage if m else "",
            "runs_code": bool(m and (m.runs_code or self.has_requirements)),
            "has_python": bool(m and m.main),
            "has_requirements": self.has_requirements,
            "panels": sorted(
                [p.model_dump() for p in m.contributes.panels],
                key=lambda panel: panel["priority"],
                reverse=True,
            )
            if m
            else [],
            "digest": self.digest,
            "status": self.status,
            "error": self.error,
            "restart_required": self.restart_required,
            "contributions": self.contributions,
            "builtin": self.builtin,
            "has_data": self.has_data,
        }


class ExtensionManager:
    def __init__(self, ctx, root: Path | None = None):
        self.ctx = ctx
        self.engine = ctx.engine
        self.root = Path(root or ctx.data_dir / "extensions")
        self.loaded: dict[str, Loaded] = {}
        self.errors: dict[str, str] = {}
        self.mounted: set[str] = set()  # extensions whose router is part of the running app
        self._bytecode_policy = False
        self._catalog_transitions = 0
        self._catalog_operations: set[str] = set()
        self.apps = []
        self.ctx.registry.activation_check = self.is_live_activation
        self.ctx.registry.hooks.activation_check = self.is_live_activation

    def is_live_activation(self, registration) -> bool:
        """Check the reviewed package and current registration before dispatch."""
        source = getattr(registration, "source", "")
        if not isinstance(source, str) or not source.startswith("ext:"):
            return True

        ext_id = source.removeprefix("ext:")
        loaded = self.loaded.get(ext_id)
        if loaded is None:
            return False
        api = loaded.api
        state = self._state(ext_id)
        if (
            api.source != source
            or not api.active
            or not state
            or not state.enabled
            or state.digest != api.digest
        ):
            return False
        try:
            if digest(api.folder) != api.digest:
                return False
        except OSError:
            return False

        if hasattr(registration, "point"):
            registered_digest = registration.meta.get("digest")
            return registered_digest in (None, api.digest) and any(
                item is registration
                for item in self.ctx.registry.layers(registration.point, registration.id)
            )

        if hasattr(registration, "name") and hasattr(registration, "fn"):
            return any(
                handler is registration
                for handler in self.ctx.registry.hooks.handlers(registration.name)
            )
        return False

    def operation_layers(self, operation: str):
        """Capture only committed wrappers, or fail fast while activation is incomplete."""
        with self.ctx.registry._lock:
            layers = self.ctx.registry.layers("operation", operation)
            if self._catalog_transitions and (
                not operation.startswith(("GET ", "HEAD "))
                or operation in self._catalog_operations
                or layers
            ):
                raise ExtensionCatalogBusy(
                    "extension catalog is changing; retry after activation finishes"
                )
            return layers

    # ------------------------------------------------------------ discovery
    def _state(self, ext_id: str):
        return self.ctx.settings().extensions.get(ext_id)

    def info(self, ext_id: str) -> Info:
        validate_identifier(ext_id)
        builtin = not (self.root / ext_id / MANIFEST).is_file()
        folder = (BUILTIN_ROOT if builtin else self.root) / ext_id
        if not (folder / MANIFEST).is_file():
            raise ExtensionError(f"扩展不存在：{ext_id}")
        try:
            manifest = read_manifest(folder, _check_symlinks=False)
            if manifest.id != ext_id:
                raise ManifestError(f"清单 id（{manifest.id}）与目录名（{ext_id}）不一致")
            current = digest(folder)
        except (ManifestError, OSError) as exc:
            return Info(
                ext_id,
                folder,
                None,
                "",
                "invalid",
                str(exc),
                builtin=builtin,
                has_data=any(
                    path.exists()
                    for path in PrivateStore(self.ctx.data_dir, "extension", ext_id).sources()
                ),
            )
        state = self._state(ext_id)
        loaded = self.loaded.get(ext_id)
        if loaded is not None:
            status = "active" if loaded.api.digest == current else "changed"
        elif ext_id in self.errors:
            status = "error"
        elif state and state.enabled and state.digest != current:
            status = "changed"
        else:
            status = "disabled"
        contributions = []
        if loaded and status == "active":
            desc = self.ctx.registry.describe()
            source = loaded.api.source
            contributions = [
                f"{point}:{item['id']}"
                for point, items in desc.items()
                for item in items
                if item["source"] == source
            ]
        restart = False
        return Info(
            ext_id,
            folder,
            manifest,
            current,
            status,
            self.errors.get(ext_id, ""),
            restart,
            contributions,
            builtin,
            any(
                path.exists()
                for path in PrivateStore(self.ctx.data_dir, "extension", ext_id).sources()
            ),
            (folder / "requirements.txt").is_file(),
        )

    def list(self) -> list[Info]:
        identifiers = {
            p.name
            for root in (BUILTIN_ROOT, self.root)
            if root.is_dir()
            for p in root.iterdir()
            if p.is_dir() and (p / MANIFEST).is_file()
        }
        return [self.info(identifier) for identifier in sorted(identifiers)]

    def reviewed_info(self, ext_id: str) -> Info | None:
        """Resolve an active extension only while its files match the loaded digest."""
        loaded = self.loaded.get(ext_id)
        if loaded is None:
            return None
        try:
            info = self.info(ext_id)
        except ExtensionError:
            return None
        if info.status == "active" and info.digest == loaded.api.digest:
            return info
        return None

    # --------------------------------------------------------------- state
    def _save_state(self, ext_id: str, enabled: bool, pinned: str, *, settings=None) -> None:
        from ..models import now_iso
        from ..settings import ExtensionState

        settings = self.ctx.settings() if settings is None else settings
        settings.extensions[ext_id] = ExtensionState(enabled=enabled, digest=pinned)
        settings.updated_at = now_iso()
        self.ctx.store.put_doc(settings)

    @operation_serialized
    @catalog_transition
    def enable(self, ext_id: str, expected_digest: str) -> Info:
        """Enable exactly the reviewed content: ``expected_digest`` must match the folder."""
        if os.environ.get("MIO_SAFE_MODE") == "1":
            raise ExtensionError("安全模式下不能启用扩展")
        info = self.info(ext_id)
        if info.status == "invalid":
            raise ExtensionError(info.error)
        if expected_digest != info.digest:
            raise ExtensionError("扩展内容与确认时不一致，请刷新后重新确认")
        if ext_id in self.loaded:
            self.engine.ensure_executor_source_idle(f"ext:{ext_id}")
        previous_settings = self.ctx.settings().model_copy(deep=True)
        previous = previous_settings.extensions.get(ext_id)
        previous_owner = self.loaded.get(ext_id)
        self._save_state(
            ext_id, True, info.digest, settings=previous_settings.model_copy(deep=True)
        )
        try:
            success = self.load(ext_id, remember=True)
        except BaseException as error:
            # A new owner may already have committed before retiring the old one
            # raises. Its reviewed pin must stay aligned with that live owner.
            if self.loaded.get(ext_id) is previous_owner:
                try:
                    self._restore_state(ext_id, previous, settings=previous_settings)
                except BaseException as cleanup_error:
                    log.exception("extension %s reviewed-state rollback failed", ext_id)
                    selected = _prefer_error(error, cleanup_error)
                    if selected is not error:
                        raise selected from error
            raise
        if not success:
            self._restore_state(ext_id, previous, settings=previous_settings)
        return self.info(ext_id)

    def _restore_state(self, ext_id, previous, *, settings=None):
        """An activation error must not change the previous reviewed state."""
        settings = self.ctx.settings() if settings is None else settings
        if previous is None:
            settings.extensions.pop(ext_id, None)
        else:
            settings.extensions[ext_id] = previous
        self.ctx.store.put_doc(settings)

    @operation_serialized
    @catalog_transition
    def disable(self, ext_id: str) -> Info:
        self.info(ext_id)  # existence check
        self.engine.ensure_executor_source_idle(f"ext:{ext_id}")
        self._save_state(ext_id, False, "")
        self.unload(ext_id)
        self.errors.pop(ext_id, None)
        return self.info(ext_id)

    @operation_serialized
    @catalog_transition
    def remove(self, ext_id: str, *, delete_data: bool = False) -> None:
        validate_identifier(ext_id)
        regular_path(self.root)
        root = self.root.absolute()
        if self.info(ext_id).builtin:
            raise ExtensionError("内置扩展可以关闭，不能卸载")
        service = self.ctx.extension_services.get(ext_id)
        if service is not None and getattr(service, "busy", False):
            raise JobConflict("扩展仍有请求执行中，请等待结束后再卸载")
        folder = root / ext_id
        private_data = tuple(
            dict.fromkeys(PrivateStore(self.ctx.data_dir, "extension", ext_id).sources())
        )
        validate_tree(folder)
        if delete_data:
            for path in private_data:
                validate_tree(path)
        self.disable(ext_id)
        if service is not None and getattr(service, "busy", False):
            raise JobConflict("扩展仍有请求执行中，请等待结束后再卸载")
        # Deactivation runs extension code. Recheck every deletion target after those hooks,
        # before deleting either area, so a replaced junction cannot redirect removal.
        regular_path(root)
        if self.root.absolute() != root:
            raise ExtensionError("扩展目录不能包含链接或重解析点")
        validate_tree(folder)
        current_data = tuple(
            dict.fromkeys(PrivateStore(self.ctx.data_dir, "extension", ext_id).sources())
        )
        if current_data != private_data:
            raise ExtensionError("扩展数据目录已改变，请刷新后重试")
        if delete_data:
            for path in private_data:
                validate_tree(path)
        shutil.rmtree(folder)
        if delete_data:
            for path in private_data:
                if path.exists():
                    shutil.rmtree(path)
        settings = self.ctx.settings()
        settings.extensions.pop(ext_id, None)
        self.ctx.store.put_doc(settings)

    # ------------------------------------------------------------- loading
    def load_all(self) -> None:
        if os.environ.get("MIO_SAFE_MODE") == "1":
            log.warning("MIO_SAFE_MODE=1: extensions are not loaded")
            return
        for ext_id, state in self.ctx.settings().extensions.items():
            if state.enabled and (
                (self.root / ext_id / MANIFEST).is_file()
                or (BUILTIN_ROOT / ext_id / MANIFEST).is_file()
            ):
                # Bundled packages retain the same reviewed pin as imported packages.
                # A restart or application update cannot authorize changed executable content.
                self.load(ext_id)

    @operation_serialized
    @catalog_transition
    def load(self, ext_id: str, *, remember: bool = False) -> bool:
        if os.environ.get("MIO_SAFE_MODE") == "1":
            log.warning("MIO_SAFE_MODE=1: refused to load extension %s", ext_id)
            return False
        previous_service = self.ctx.extension_services.get(ext_id)
        if previous_service is not None and getattr(previous_service, "busy", False):
            raise JobConflict("扩展的上次请求尚未结束，请稍后再启用")
        info = self.info(ext_id)
        state = self._state(ext_id)
        if not (state and state.enabled) or info.manifest is None or state.digest != info.digest:
            return False
        source = f"ext:{ext_id}"
        previous = self.loaded.get(ext_id)
        if previous:
            self.engine.ensure_executor_source_idle(source)
        snapshot = self._snapshot_source(source)
        module_name = f"mio_ext_{ext_id}"
        previous_module = sys.modules.get(module_name)
        api = ExtensionAPI(ext_id, info.folder, self.ctx, digest=info.digest)
        loading = self.engine.catalog_loading
        activation_complete = False
        module = None
        try:
            # Keep the previous generation importable until its resources are retired.
            # Only the public alias changes; relative imports use activation namespaces.
            sys.modules.pop(module_name, None)
            self.errors.pop(ext_id, None)
            self.engine.catalog_loading = True
            # Existing caches participate in the digest; lazy imports must not add new ones.
            if not self._bytecode_policy:
                _retain_source_only_imports()
                self._bytecode_policy = True
            if previous:
                previous.api._enabled = False
            self.ctx.registry.unregister_source(source)
            if digest(info.folder) != info.digest:
                raise ExtensionError("扩展内容在依赖检查前发生变化，请重新审阅后启用")
            ensure_requirements(info.folder)
            if digest(info.folder) != info.digest:
                raise ExtensionError("扩展内容在依赖检查期间发生变化，请重新审阅后启用")
            self._declarative(api, info.manifest)
            module = self._run_main(api, info.manifest) if info.manifest.main else None
            if digest(info.folder) != info.digest:
                raise ExtensionError("extension files changed during activation")
            if remember:
                from .trust import remember_package

                # Keep trust I/O inside the same rollback boundary as activation. A failed
                # snapshot must not retire the previous instance or publish a live new one.
                remember_package(self.ctx.data_dir, info.folder, info.digest)
            activation_complete = True
            self.engine.catalog_loading = loading
            self.engine.refresh_executor_jobs()
            self.loaded[ext_id] = Loaded(api, module)
            self.refresh_routes()
        except BaseException as exc:  # roll back even process-control exceptions
            module = module or getattr(api, "_activation_module", None)
            api._enabled = False
            if previous is None:
                self.loaded.pop(ext_id, None)
            else:
                self.loaded[ext_id] = previous
            cleanup_control = None
            for restore in (
                lambda: self._deactivate(ext_id, Loaded(api, module)),
                lambda: self._restore_source(source, snapshot),
            ):
                try:
                    restore()
                except BaseException as cleanup_error:
                    log.exception("extension %s activation rollback cleanup failed", ext_id)
                    if not isinstance(cleanup_error, Exception) and cleanup_control is None:
                        cleanup_control = cleanup_error
            if previous:
                previous.api._enabled = True
            if previous_service is not None:
                self.ctx.extension_services[ext_id] = previous_service
            # The old generation may import children while candidate activation runs.
            # Roll back only this candidate, preserving the old generation's live tree.
            candidate_name = getattr(module, "__name__", "")
            if candidate_name.startswith(module_name + "."):
                for name in list(sys.modules):
                    if name == candidate_name or name.startswith(candidate_name + "."):
                        sys.modules.pop(name, None)
            if previous_module is None:
                sys.modules.pop(module_name, None)
            else:
                sys.modules[module_name] = previous_module
            self.errors[ext_id] = f"{type(exc).__name__}: {exc}"
            log.exception("extension %s failed to load", ext_id)
            if not self.loaded:
                _release_source_only_imports()
                self._bytecode_policy = False
            # Storage errors during executor refresh remain visible to the caller.
            if not isinstance(exc, Exception):
                raise
            if cleanup_control is not None:
                raise cleanup_control from exc
            if activation_complete:
                raise
            return False
        finally:
            api.__dict__.pop("_activation_module", None)
            self.engine.catalog_loading = loading
        retirement_error = None
        if previous:
            try:
                self._deactivate(ext_id, previous)
            except BaseException as exc:
                retirement_error = exc
            finally:
                previous_name = getattr(previous.module, "__name__", "")
                if previous_name.startswith(module_name + "."):
                    for name in list(sys.modules):
                        if name == previous_name or name.startswith(previous_name + "."):
                            sys.modules.pop(name, None)
        if retirement_error is not None:
            raise retirement_error
        return True

    @operation_serialized
    @catalog_transition
    def unload(self, ext_id: str) -> None:
        self.engine.ensure_executor_source_idle(f"ext:{ext_id}")
        self._unload(ext_id)

    def _unload(self, ext_id: str) -> None:
        """Retire an owner after the caller establishes its lifecycle barrier."""
        self.mounted.discard(ext_id)
        loaded = self.loaded.pop(ext_id, None)
        if not loaded:
            return
        loaded.api._enabled = False
        first_error = None
        for cleanup in (
            lambda: self._deactivate(ext_id, loaded),
            lambda: self.ctx.registry.unregister_source(loaded.api.source),
            self.refresh_routes,
            self.engine.refresh_executor_jobs,
        ):
            try:
                cleanup()
            except BaseException as exc:
                log.exception("extension %s unload cleanup failed", ext_id)
                first_error = _prefer_error(first_error, exc)
        if not self.loaded and self._bytecode_policy:
            _release_source_only_imports()
            self._bytecode_policy = False
        name = f"mio_ext_{ext_id}"
        for key in list(sys.modules):
            if key == name or key.startswith(name + "."):
                sys.modules.pop(key, None)
        if first_error is not None:
            raise first_error

    @staticmethod
    def _deactivate(ext_id: str, loaded: Loaded) -> None:
        control_error = None
        try:
            loaded.api.stop_services()
        except BaseException as exc:
            control_error = exc
        try:
            deactivate = getattr(loaded.module, "deactivate", None)
            if callable(deactivate):
                deactivate()
        except BaseException as exc:
            log.exception("extension %s deactivate failed", ext_id)
            if not isinstance(exc, Exception):
                control_error = _prefer_error(control_error, exc)
        if control_error is not None:
            raise control_error

    def _snapshot_source(self, source):
        """Preserve contribution objects and their original fallback order for rollback."""
        registry = self.ctx.registry
        with registry._lock:
            contributions = [
                (point, key, index, item)
                for point, items in registry._layers.items()
                for key, layers in items.items()
                for index, item in enumerate(layers)
                if item.source == source
            ]
        handlers = [
            (name, index, handler)
            for name in HOOKS
            for index, handler in enumerate(registry.hooks.handlers(name))
            if handler.source == source
        ]
        return contributions, handlers

    def _restore_source(self, source, snapshot):
        registry = self.ctx.registry
        notification_error = None
        try:
            registry.unregister_source(source)
        except BaseException as exc:
            # Removal already happened; a listener must not prevent restoring the snapshot.
            notification_error = exc
        contributions, handlers = snapshot
        with registry._lock:
            for point, key, index, item in contributions:
                layers = registry._layers[point].setdefault(key, [])
                layers.insert(index, item)
                registry._items[point][key] = layers[-1]
        with registry.hooks._lock:
            for name, index, handler in handlers:
                registry.hooks._handlers.setdefault(name, []).insert(index, handler)
        try:
            registry.emit("registry.changed", {"source": source, "restored": True})
        except BaseException as exc:
            notification_error = _prefer_error(notification_error, exc)
        if notification_error is not None:
            raise notification_error

    def _declarative(self, api: ExtensionAPI, manifest: Manifest) -> None:
        from ..album.templates import parse_template
        from ..models import LetterStyle
        from ..pipeline.export import SlicePreset
        from ..themes import parse_theme

        c = manifest.contributes
        for rel in c.themes:
            theme = parse_theme(_json(inside(api.folder, rel)))
            validate_theme_resources(api.folder, theme)
            api.contribute("theme", theme.id, theme, title=theme.name)
        for rel in c.album_templates:
            tpl = parse_template(_json(inside(api.folder, rel)))
            api.contribute("album_template", tpl.id, tpl, title=tpl.title)
        for name, style in c.sfx_presets.items():
            try:
                value = LetterStyle.model_validate({**style, "preset": name})
            except ValidationError as exc:
                raise ExtensionError(f"拟声字预设 {name}：{exc.errors()[0]['msg']}") from None
            api.contribute("sfx_preset", name, value, title=name)
        for spec in c.slice_presets:
            preset = SlicePreset(**spec.model_dump())
            api.contribute("slice_preset", spec.id, preset, title=spec.label)

    def _run_main(self, api: ExtensionAPI, manifest: Manifest):
        from .trust import ensure_package_snapshot

        # Lazy Python imports must keep reading the reviewed generation even if
        # installation publishes another package or rolls a failed publish back.
        code = ensure_package_snapshot(self.ctx.data_dir, api.folder, api.digest)
        path = inside(code, manifest.main or "")
        alias = f"mio_ext_{api.id}"
        name = f"{alias}._activation_{api.activation_id.replace('-', '_')}"
        spec = importlib.util.spec_from_file_location(
            name, path, submodule_search_locations=[str(path.parent)]
        )
        if spec is None or spec.loader is None:
            raise ExtensionError(f"无法加载 {manifest.main}")
        module = importlib.util.module_from_spec(spec)
        sys.modules[name] = module
        sys.modules[alias] = module
        # Hand the module to rollback before executing any package code: activate itself
        # can fail after allocating resources that only module.deactivate can release.
        api._activation_module = module
        # Timestamp-based bytecode caches may describe different reviewed bytes after a
        # same-second, same-length edit. Compile the entry point we actually hashed.
        exec(compile(path.read_bytes(), str(path), "exec"), module.__dict__)
        activate = getattr(module, "activate", None)
        if not callable(activate):
            raise ExtensionError(f"{manifest.main} 缺少 activate(mio) 函数")
        activate(api)
        return module

    def routers(self):
        """``(ext_id, router)`` of loaded extensions with dynamically mounted routes."""
        for ext_id, loaded in self.loaded.items():
            if loaded.api._router is not None:
                yield ext_id, loaded.api._router

    def refresh_routes(self):
        from ..api.extension_routes import refresh_extensions

        snapshots = [
            (
                app,
                list(app.router.routes),
                getattr(app.state, "extension_routes", []),
                app.openapi_schema,
            )
            for app, _, _ in self.apps
        ]
        mounted = self.mounted.copy()
        try:
            self.mounted.clear()
            for app, prefix, authenticate in self.apps:
                refresh_extensions(app, prefix=prefix, authenticate=authenticate)
        except BaseException:
            for app, routes, extensions, schema in snapshots:
                app.router.routes[:] = routes
                app.state.extension_routes = extensions
                app.openapi_schema = schema
            self.mounted = mounted
            raise

    @operation_serialized
    @catalog_transition
    def close(self):
        control_error = None
        try:
            for ext_id in list(self.loaded):
                try:
                    # Shutdown must stop module-owned resources as well as SDK services.
                    # It deliberately skips unload's live-job admission check.
                    self._unload(ext_id)
                except BaseException as exc:
                    control_error = _prefer_error(control_error, exc)
        finally:
            if self._bytecode_policy:
                _release_source_only_imports()
                self._bytecode_policy = False
        if control_error is not None:
            raise control_error

    # ------------------------------------------------------------- install
    @operation_serialized
    @catalog_transition
    def install(self, data: bytes, replace: bool = False) -> Info:
        """Install a zipped extension (manifest at the root or in one top-level folder)."""
        if len(data) > MAX_ZIP:
            raise ExtensionError("扩展包超过 50 MB")
        with tempfile.TemporaryDirectory(prefix="mio-extension-install-") as temporary:
            archive = Path(temporary) / "extension.zip"
            with archive.open("wb") as output:
                output.write(data)
            return self._install_archive(archive, replace)

    @operation_serialized
    @catalog_transition
    def install_path(self, path: Path, replace: bool = False) -> Info:
        """Install a zipped extension directly from disk without buffering the archive."""
        return self._install_archive(Path(path), replace)

    def _install_archive(self, path: Path, replace: bool) -> Info:
        try:
            if path.stat().st_size > MAX_ZIP:
                raise ExtensionError("扩展包超过 50 MB")
        except OSError as exc:
            raise ExtensionError(f"无法读取扩展包：{exc}") from None
        try:
            zf = zipfile.ZipFile(path)
        except (OSError, zipfile.BadZipFile):
            raise ExtensionError("不是合法的 zip 文件") from None
        transaction = None
        try:
            with zf:
                entries = []
                for entry in zf.infolist():
                    if entry.is_dir():
                        continue
                    name = entry.filename
                    parts = name.split("/")
                    if (
                        "\\" in name
                        or "\x00" in name
                        or name.startswith("/")
                        or any(part in {"", ".", ".."} for part in parts)
                    ):
                        raise ExtensionError(f"不安全的路径：{name}")
                    entries.append(entry)
                    if len(entries) > MAX_ENTRIES:
                        raise ExtensionError("扩展包文件过多")
                names = [entry.filename for entry in entries]
                if len({name.casefold() for name in names}) != len(names):
                    raise ExtensionError("扩展包包含重复路径")
                prefix = _common_prefix(names)
                manifest_name = prefix + MANIFEST
                if manifest_name not in names:
                    raise ExtensionError(f"扩展包里没有 {MANIFEST}")
                manifest_info = next(entry for entry in entries if entry.filename == manifest_name)
                if manifest_info.file_size > MAX_MANIFEST_BYTES:
                    raise ExtensionError(f"{MANIFEST} 文件过大")
                with zf.open(manifest_info) as stream:
                    manifest_bytes = stream.read(MAX_MANIFEST_BYTES + 1)
                if len(manifest_bytes) > MAX_MANIFEST_BYTES:
                    raise ExtensionError(f"{MANIFEST} 文件过大")
                try:
                    manifest = Manifest.model_validate(json.loads(manifest_bytes))
                except (ValueError, ValidationError) as exc:
                    raise ExtensionError(f"{MANIFEST} 不合法：{exc}") from None
                target = self.root / manifest.id
                if target.exists() and not replace:
                    raise ExtensionError(f"扩展 {manifest.id} 已存在")
                if target.exists() or manifest.id in self.loaded:
                    self.engine.ensure_executor_source_idle(f"ext:{manifest.id}")
                total = sum(entry.file_size for entry in entries)
                if total > MAX_UNPACKED:
                    raise ExtensionError("扩展包解压后过大")
                regular_path(self.root, directory=True)
                self.root.mkdir(parents=True, exist_ok=True)
                transaction = Path(
                    tempfile.mkdtemp(prefix=f".install-{manifest.id}-", dir=self.root)
                )
                staging = transaction / "package"
                staging.mkdir()
                extracted = 0
                for entry in entries:
                    n = entry.filename
                    rel = n[len(prefix) :].replace("\\", "/")
                    parts = PurePosixPath(rel).parts
                    if not rel or rel.startswith("/") or ".." in parts or ":" in rel:
                        raise ExtensionError(f"不安全的路径：{n}")
                    dest = staging / rel
                    dest.parent.mkdir(parents=True, exist_ok=True)
                    with zf.open(entry) as source, dest.open("xb") as output:
                        while chunk := source.read(1024 * 1024):
                            extracted += len(chunk)
                            if extracted > MAX_UNPACKED:
                                raise ExtensionError("扩展包解压后过大")
                            output.write(chunk)
                extracted_manifest = read_manifest(staging)
                if extracted_manifest != manifest:
                    raise ExtensionError("解压后的扩展清单与预检清单不一致")
                self._publish_install(manifest.id, staging, target)
                return self.info(manifest.id)
        except zipfile.BadZipFile:
            raise ExtensionError("不是合法的 zip 文件") from None
        finally:
            # A failed rollback or abrupt interruption must retain the unique transaction's
            # previous package. Never remove it just because publishing the new package failed.
            if transaction is not None and not (transaction / "previous").exists():
                shutil.rmtree(transaction, ignore_errors=True)

    def _publish_install(self, ext_id: str, staging: Path, target: Path) -> None:
        """Exchange same-volume directories before retiring the old running instance.

        The engine operation barrier serializes lifecycle and backup operations. The workspace
        lease already excludes a second live process; no fixed staging or backup path is reused.
        """
        previous = staging.parent / "previous"
        state = self._state(ext_id)
        validate_tree(target)
        if target.exists():
            try:
                installed = read_manifest(target)
            except ManifestError as exc:
                raise ExtensionError("拒绝覆盖无法识别的扩展目录") from exc
            if installed.id != ext_id:
                raise ExtensionError("拒绝覆盖标识不一致的扩展目录")
        journal = staging.parent / "transaction.json"
        record = {
            "extension_id": ext_id,
            "previous_state": state.model_dump() if state else None,
            "phase": "prepared",
        }
        journal.write_text(json.dumps(record), encoding="utf-8")
        published = False
        state_attempted = False
        try:
            if target.exists():
                target.rename(previous)
            staging.rename(target)
            published = True
            state_attempted = True
            self._save_state(ext_id, False, "")
            record["phase"] = "committed"
            journal.write_text(json.dumps(record), encoding="utf-8")
        except BaseException as error:
            # Both directories are owned by this invocation. Move rather than delete the
            # candidate, and do not let finally erase the only surviving original on failure.
            selected = error
            rollback = []
            if published:
                rollback.append(lambda: target.rename(staging))
            if previous.exists():
                rollback.append(lambda: previous.rename(target))
            if state_attempted:
                rollback.append(lambda: self._restore_state(ext_id, state))
            for restore in rollback:
                try:
                    restore()
                except BaseException as cleanup_error:
                    log.exception("extension %s installation rollback failed", ext_id)
                    selected = _prefer_error(selected, cleanup_error)
            raise selected
        if ext_id in self.loaded:
            self.unload(ext_id)
        if previous.exists():
            try:
                validate_tree(previous)
                shutil.rmtree(previous)
            except (OSError, ValueError):
                # Cleanup is after the commit. Keep its journal and old package for recovery;
                # a locked obsolete file must not turn a successful install into an error.
                log.warning(
                    "installed extension %s; retained previous package at %s", ext_id, previous
                )


def _json(path: Path) -> dict:
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        raise ExtensionError(f"读取 {path.name} 失败：{exc}") from None


def _common_prefix(names: list[str]) -> str:
    tops = {n.split("/", 1)[0] for n in names}
    if len(tops) == 1 and all("/" in n for n in names):
        return next(iter(tops)) + "/"
    return ""
