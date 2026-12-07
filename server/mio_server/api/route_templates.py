"""Cache immutable FastAPI route metadata while keeping app handlers isolated."""

from __future__ import annotations

from collections.abc import Callable
from copy import copy, deepcopy
from dataclasses import fields, replace
from threading import Lock

from fastapi.routing import APIRoute, APIWebSocketRoute, request_response

_lock = Lock()
_templates: dict[str, tuple] = {}


def cached_routes(name: str, build: Callable[[], list]) -> tuple:
    """Compile static router metadata once; callers get app-bound route objects."""
    with _lock:
        if name not in _templates:
            _templates[name] = tuple(build())
        return _templates[name]


def _dependant_copy(dependant):
    # Dependant has mutable lists and cached properties. A fresh dataclass instance
    # retains compiled ModelFields but does not carry those per-object caches over.
    values = {
        field.name: list(value)
        for field in fields(dependant)
        if isinstance(value := getattr(dependant, field.name), list)
    }
    values["dependencies"] = [_dependant_copy(dep) for dep in dependant.dependencies]
    return replace(dependant, **values)


def app_routes(templates: tuple, app) -> list:
    """Reuse compiled schemas but bind request handlers to this app's overrides."""
    routes = []
    for template in templates:
        if isinstance(template, APIRoute):
            route = copy(template)
            # Only compiled validation/serialization fields are shared. Route
            # metadata, dependency trees, handlers and overrides belong to each app.
            for name in (
                "tags",
                "methods",
                "responses",
                "openapi_extra",
                "response_model_include",
                "response_model_exclude",
                "param_convertors",
            ):
                setattr(route, name, deepcopy(getattr(template, name)))
            route.dependencies = list(template.dependencies)
            route.callbacks = (
                app_routes(tuple(template.callbacks), app) if template.callbacks else None
            )
            route.response_fields = dict(template.response_fields)
            route.dependant = _dependant_copy(template.dependant)
            route._flat_dependant = _dependant_copy(template._flat_dependant)
            route.dependency_overrides_provider = app
            route.app = request_response(route.get_route_handler())
        elif isinstance(template, APIWebSocketRoute):
            route = type(template)(
                path=template.path,
                endpoint=template.endpoint,
                name=template.name,
                dependencies=template.dependencies,
                dependency_overrides_provider=app,
            )
        else:
            raise TypeError(f"unsupported static API route type: {type(template).__name__}")
        routes.append(route)
    return routes
