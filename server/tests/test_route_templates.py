"""Compiled static routes must be rebound independently to every FastAPI app."""

import tempfile
import unittest
from pathlib import Path

from fastapi.testclient import TestClient

from mio_server.api import create_app
from mio_server.api.deps import get_ctx
from mio_server.context import AppContext
from mio_server.models import Series


class RouteTemplateTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.contexts = []
        self.addCleanup(lambda: [ctx.close() for ctx in reversed(self.contexts)])
        self.contexts = [
            AppContext.create(
                Path(temporary.name) / name,
                memory=True,
                autostart=False,
                seed_instance=False,
            )
            for name in ("first", "override", "second")
        ]
        for ctx, title in zip(self.contexts, ("first", "override", "second")):
            ctx.store.create_series(Series(title=title))

        self.first_app = create_app(self.contexts[0], serve_web=False)
        self.second_app = create_app(self.contexts[2], serve_web=False)
        self.first_app.dependency_overrides[get_ctx] = lambda: self.contexts[1]
        self.second_app.dependency_overrides[get_ctx] = lambda: self.contexts[2]

    def test_overrides_and_compiled_routes_are_isolated_per_app(self):
        first_route = next(route for route in self.first_app.routes if route.path == "/api/series")
        second_route = next(
            route for route in self.second_app.routes if route.path == "/api/series"
        )
        self.assertIsNot(first_route, second_route)

        with (
            TestClient(self.first_app, base_url="http://127.0.0.1") as first,
            TestClient(self.second_app, base_url="http://127.0.0.1") as second,
        ):
            self.assertEqual(first.get("/api/series").json()[0]["title"], "override")
            self.assertEqual(second.get("/api/series").json()[0]["title"], "second")


if __name__ == "__main__":
    unittest.main()
