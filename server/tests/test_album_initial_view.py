"""Only an opted-in standard HTML reader accepts a per-export opening view."""

import unittest

from pydantic import ValidationError

from mio_server.album.render import AlbumOptions, Book, Frame, render_album
from mio_server.album.templates import TemplateError, builtin_templates, parse_template, summary
from mio_server.api.album import AlbumExport
from mio_server.api.export_jobs import AlbumExportJob

from .api_harness import ApiCase

LEGACY_CONTROLS = ["captions", "prompts", "signature", "theme_color", "border"]
BUILTINS = {template.id: template for template in builtin_templates()}
FIT = BUILTINS["mio-fit"]


class InitialViewTests(unittest.TestCase):
    def test_initial_view_requires_explicit_opt_in(self):
        self.assertEqual(summary(FIT, "builtin")["controls"], [*LEGACY_CONTROLS, "initial_view"])
        self.assertEqual([t.id for t in BUILTINS.values() if t.allows("initial_view")], [FIT.id])
        draft = FIT.model_dump(exclude={"controls"})
        options = AlbumOptions(initial_view="double")
        for fields in ({}, {"controls": None}, {"controls": LEGACY_CONTROLS}, {"controls": []}):
            with self.subTest(fields=fields):
                template = parse_template({**draft, **fields})
                for control in LEGACY_CONTROLS:
                    self.assertEqual(template.allows(control), fields.get("controls") != [])
                self.assertFalse(template.allows("initial_view"))
                self.assertEqual(options.for_template(template).initial_view, "template")
        self.assertEqual(options.for_template(FIT).initial_view, "double")
        with self.assertRaises(TemplateError):
            parse_template({**draft, "controls": ["initial_view", "initial_view"]})

    def test_custom_reader_and_edition_ignore_misconfigured_control(self):
        for name in ("export-midnight", "export-tideline"):
            with self.subTest(name=name):
                template = parse_template(
                    {**BUILTINS[name].model_dump(), "controls": ["captions", "initial_view"]}
                )
                self.assertFalse(template.allows("initial_view"))
                self.assertEqual(summary(template, "user")["controls"], ["captions"])
                options = AlbumOptions(initial_view="single")
                self.assertEqual(options.for_template(template).initial_view, "template")
                document = render_album(template, [Book("海风", [Frame("")])], options)
                self.assertNotIn("data-mio-initial-view=", document)

    def test_default_and_invalid_direct_options_leave_body_unchanged(self):
        for options in (AlbumOptions(), AlbumOptions(initial_view='double" invalid="yes')):
            with self.subTest(options=options):
                document = render_album(FIT, [Book("海风", [Frame("")])], options)
                self.assertIn('<body data-layout="webtoon">', document)

    def test_preview_and_job_validate_identical_view_choices(self):
        for model in (AlbumExport, AlbumExportJob):
            self.assertEqual(model(episode_ids=["ep"]).initial_view, "template")
            for invalid in ("", "auto", "DOUBLE", None):
                with self.subTest(model=model, invalid=invalid), self.assertRaises(ValidationError):
                    model(episode_ids=["ep"], initial_view=invalid)


class InitialViewExportTests(ApiCase):
    def test_draft_preview_and_background_file_use_the_requested_view(self):
        _, episode = self.make_episode()
        body = {"episode_ids": [episode["id"]]}
        draft = {**FIT.model_dump(), "id": "my-draft", "controls": ["initial_view"]}
        preview = self.ok(
            self.client.post(
                "/api/export/album", json={**body, "template": draft, "initial_view": "single"}
            )
        )
        self.assertRegex(preview.text, r'<body\b[^>]* data-mio-initial-view="single"')
        job = self.ok(
            self.client.post(
                "/api/export/jobs/album",
                json={**body, "template_id": FIT.id, "initial_view": "double"},
            ),
            202,
        )
        self.drain(job)
        exported = self.ok(self.client.get(f"/api/export/jobs/{job['id']}/file"))
        self.assertRegex(exported.text, r'<body\b[^>]* data-mio-initial-view="double"')
