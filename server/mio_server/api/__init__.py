"""HTTP API v1 for the React front end (``/api/...``) plus the job event WebSocket.

``create_app(ctx)`` never touches the network or starts ComfyUI work by itself; pass an
:class:`~mio_server.context.AppContext` built however you like (tests use ``memory=True``).
"""

from __future__ import annotations

import re
from contextlib import asynccontextmanager
from pathlib import Path, PurePosixPath

from fastapi import APIRouter, FastAPI, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import FileResponse, JSONResponse

from .. import llm as L
from ..bundle import BundleError
from ..comfy.bindings import BindingError
from ..context import AppContext
from ..extensions.manager import ExtensionCatalogBusy
from ..jobs import JobConflict, JobError, JobNotFound
from ..jobs.types import JobItemChanged
from ..log_privacy import install as install_log_privacy
from ..pipeline.assistant import AssistantError
from ..pipeline.render import RenderError
from ..pipeline.render_history import CanceledAfterSend, DraftDeliveryConflict, DraftRetryConflict
from ..registry import RegistryError
from ..storage import Conflict, NotFound
from ..update import UpdateError, UpdateRateLimitError
from . import (
    access,
    album,
    album_import,
    backups,
    canvas,
    checkpoints,
    collections,
    deliverables,
    edition_orders,
    export_jobs,
    extension_market,
    extensions,
    jobs,
    kits,
    library,
    longform,
    manual,
    motion,
    operations,
    preset_sync,
    production,
    series,
    system,
    theme_packages,
    theme_preferences,
    update,
    workshop,
    workshop_tasks,
)
from .extension_contracts import install_contract_schemas
from .extension_routes import mount_extensions as _mount_extensions
from .guard import LocalGuard, env_hosts
from .route_templates import app_routes, cached_routes
from .v2 import build_v2
from .validation import request_validation_error

API_VERSION = "1"
WEB_DIST = Path(__file__).resolve().parents[3] / "web" / "dist"
WEB_FRAME_CSP = "frame-src 'self' blob:"

ERRORS: list[tuple[type[Exception], int, str]] = [
    (NotFound, 404, "not_found"),
    (JobNotFound, 404, "not_found"),
    (RegistryError, 404, "not_found"),
    (Conflict, 409, "conflict"),
    (CanceledAfterSend, 409, "canceled_after_send"),
    (DraftDeliveryConflict, 409, "draft_delivery_conflict"),
    (DraftRetryConflict, 409, "draft_retry_conflict"),
    (JobItemChanged, 409, "job_item_changed"),
    (JobConflict, 409, "conflict"),
    (L.LLMError, 502, "upstream"),
    (RenderError, 400, "invalid"),
    (AssistantError, 400, "invalid"),
    (BundleError, 400, "invalid"),
    (BindingError, 400, "invalid"),
    (JobError, 400, "invalid"),
    (UpdateRateLimitError, 429, "rate_limited"),
    (UpdateError, 400, "invalid"),
    (ValueError, 400, "invalid"),
]


def _api_route_templates():
    def build():
        router = APIRouter()
        for module in (
            series,
            production,
            preset_sync,
            edition_orders,
            canvas,
            checkpoints,
            collections,
            library,
            longform,
            jobs,
            system,
            extension_market,
            extensions,
            theme_preferences,
            theme_packages,
            album,
            album_import,
            export_jobs,
            deliverables,
            backups,
            motion,
            workshop,
            workshop_tasks,
            kits,
            operations,
        ):
            router.include_router(module.router, prefix="/api")
        router.include_router(access.tokens, prefix="/api")
        router.include_router(access.hooks, prefix="/api")
        router.include_router(update.router, prefix="/api")
        return router.routes

    return cached_routes("api-v1", build)


def _manual_route_templates():
    def build():
        router = APIRouter()
        router.include_router(manual.router)
        return router.routes

    return cached_routes("manual", build)


def create_app(ctx: AppContext | None = None, *, serve_web: bool = True) -> FastAPI:
    owned = ctx is None

    @asynccontextmanager
    async def lifespan(app: FastAPI):
        if app.state.ctx.updater:
            app.state.ctx.updater.startup_check(app.state.ctx.settings().update_feed)
        yield
        if owned:
            app.state.ctx.close()

    install_log_privacy()
    app = FastAPI(title="Mio v3 API", version=API_VERSION, lifespan=lifespan)
    install_contract_schemas(app)
    app.state.ctx = ctx or AppContext.create()
    # /api has no login: refuse cross-site writes and DNS-rebound hosts (see guard.py).
    app.add_middleware(LocalGuard, allowed=env_hosts())

    for exc_type, code, kind in ERRORS:
        app.add_exception_handler(exc_type, _handler(code, kind))
    catalog_busy_handler = _handler(409, "conflict", headers={"Retry-After": "1"})
    app.add_exception_handler(ExtensionCatalogBusy, catalog_busy_handler)
    app.add_exception_handler(RequestValidationError, request_validation_error)

    @app.get("/healthz")
    def healthz() -> dict:
        from ..storage import SCHEMA_VERSION

        return {"ok": True, "schema": SCHEMA_VERSION, "api": API_VERSION}

    app.router.routes.extend(app_routes(_api_route_templates(), app))
    api_v2 = build_v2(app.state.ctx, ERRORS)
    api_v2.add_exception_handler(ExtensionCatalogBusy, catalog_busy_handler)
    app.mount("/api/v2", api_v2)
    _mount_extensions(app)
    app.state.ctx.host_app = app
    # The bundled current handbook, before the SPA fallback.
    app.router.routes.extend(app_routes(_manual_route_templates(), app))

    if serve_web and (WEB_DIST / "index.html").exists():
        _mount_web(app)
    return app


def _handler(code: int, kind: str, *, headers: dict[str, str] | None = None):
    async def handle(request: Request, exc: Exception) -> JSONResponse:
        content = {"detail": str(exc), "kind": kind}
        if isinstance(exc, CanceledAfterSend):
            content["frame_numbers"] = exc.frame_numbers
            content["review_version"] = exc.review_version
        if isinstance(exc, (DraftRetryConflict, DraftDeliveryConflict)):
            content["review"] = exc.review
        if isinstance(getattr(exc, "code", None), str):
            content["code"] = exc.code
        return JSONResponse(status_code=code, content=content, headers=headers)

    return handle


WEB_MEDIA_TYPES = {
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".mjs": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".webp": "image/webp",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".woff2": "font/woff2",
}

# Episode extension tabs use the client-side key "<extension id>.<panel id>".
_EPISODE_PANEL_ROUTE = re.compile(
    r"workshop/assembly/[^/]+/ext/[a-z0-9][a-z0-9_-]{1,47}\.[a-z0-9][a-z0-9_-]{0,31}/?"
)


def _mount_web(app: FastAPI) -> None:
    """Serve the built React app (``web/dist``) with SPA fallback."""

    @app.get("/{path:path}", include_in_schema=False)
    def spa(path: str):
        root = WEB_DIST.resolve()
        target = (root / path).resolve()
        if path and target.is_file() and root in target.parents:
            # Vite emits content-hashed names under assets/, safe to cache forever.
            immutable = path.startswith("assets/")
            headers = {"Cache-Control": "public, max-age=31536000, immutable"} if immutable else {}
            suffix = target.suffix.lower()
            if suffix == ".html":
                headers["Content-Security-Policy"] = WEB_FRAME_CSP
            return FileResponse(target, media_type=WEB_MEDIA_TYPES.get(suffix), headers=headers)
        # Unknown API routes and missing files must not masquerade as the SPA shell.
        if (
            path == "api"
            or path.startswith("api/")
            or (PurePosixPath(path).suffix and not _EPISODE_PANEL_ROUTE.fullmatch(path))
        ):
            return JSONResponse(
                status_code=404, content={"detail": "Not Found", "kind": "not_found"}
            )
        return FileResponse(
            root / "index.html",
            media_type="text/html; charset=utf-8",
            headers={"Cache-Control": "no-cache", "Content-Security-Policy": WEB_FRAME_CSP},
        )
