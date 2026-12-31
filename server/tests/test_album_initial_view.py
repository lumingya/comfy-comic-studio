"""Only an opted-in standard HTML reader accepts a per-export opening view."""

import re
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

    def test_paged_captions_share_the_screen_with_wrapped_controls(self):
        books = [
            Book("上", [Frame("", caption="第一行\n第二行"), Frame("", caption="海风" * 100)]),
            Book("下", [Frame(""), Frame("")]),
        ]
        document = render_album(FIT, books, AlbumOptions(initial_view="double"))
        self.assertIn('<body data-layout="webtoon" data-mio-initial-view="double">', document)
        self.assertIn("<figcaption data-cc-caption>第一行\n第二行</figcaption>", document)
        self.assertIn("<figcaption data-cc-caption>海风", document)
        self.assertEqual(document.count("<figcaption data-cc-caption></figcaption>"), 2)

        # The heading and controls keep their space across turns and text toggles.
        styles = re.findall(r"<style>(.*?)</style>", document, re.S)
        css = re.sub(r"\s+", " ", " ".join(styles))
        scope = "@media screen { [data-cc-book][data-mio-fit-viewport]"
        block = re.search(re.escape(scope) + r" \{((?:[^{}]|\{[^{}]*\})*)\}", css)
        self.assertIsNotNone(block)
        rules = block[1]
        self.assertIn("height: 100svh", rules)
        self.assertRegex(
            rules,
            r"& \[data-cc-frame\] \{[^}]*padding-bottom: calc\(var\(--mio-controls-height,"
            r"[^}]*\+ var\(--mio-controls-bottom\) \+ \d+px\)",
        )
        self.assertIn("bottom: var(--mio-controls-bottom)", css)
        self.assertNotIn("data-idle", rules)
        self.assertRegex(rules, r"> img \{[^}]*height: auto;[^}]*min-height: 0;")
        self.assertIn("max-height: var(--mio-caption-limit, 60%);", rules)
        self.assertRegex(rules, r"figcaption[^{}]*\[data-cc-prompt\][^{}]*\{[^}]*overflow: auto;")
        self.assertRegex(rules, r"figcaption[^{}]*:empty \{ display: none;")
        self.assertRegex(rules, r"figcaption[^{}]*\{[^}]*line-height: 1\.5;")
        self.assertIn("overflow-wrap: anywhere", rules)
        # In a fitted spread the two captions share a row, even if one wraps.
        pair = "[data-cc-book][data-mio-fit-viewport] > [data-cc-pages][data-mio-pair]"
        self.assertIn("@supports (grid-template-rows: subgrid) { " + pair, css)
        self.assertIn("minmax(0, max-content) fit-content(60%) fit-content(25%)", css)
        self.assertIn("grid-row: 1 / -1; grid-template-rows: subgrid;", css)
        script = re.sub(r"\s+", " ", document.split("<script nonce=", 1)[1])
        self.assertRegex(
            script,
            r'new ResizeObserver\(.*?"--mio-controls-height", controls\.offsetHeight'
            r".*?\.observe\(controls\)",
        )
        observer = script.split("new ResizeObserver(", 1)[1].split(".observe(controls)", 1)[0]
        self.assertNotRegex(observer, r"scrollTo|reframe\(|go\(")

    def test_fitted_caption_and_prompt_leave_room_for_the_image(self):
        frame = Frame("", caption="配文" * 80, prompt="绘画提示" * 100)
        book = Book("海边", [frame, Frame("")])
        for mode in ("template", "single", "double"):
            options = AlbumOptions(initial_view=mode, show_prompts=True)
            document = render_album(FIT, [book], options)
            self.assertIn("<figcaption data-cc-caption>配文", document)
            self.assertIn("<pre data-cc-prompt>绘画提示", document)
            css = re.sub(r"\s+", " ", document)
            self.assertIn(":has(> [data-cc-prompt]:not(:empty))", css)
            self.assertIn("max-height: var(--mio-caption-limit, 40%);", css)
            self.assertIn("max-height: max(1lh, var(--mio-prompt-limit, 25%));", css)
            self.assertIn("grid-row: 3; min-height: 1lh;", css)
            self.assertIn("--mio-caption-limit: 100%;", css)

    def test_text_free_spread_measures_controls_without_an_immersive_toggle(self):
        document = render_album(
            FIT, [Book("海边", [Frame("")])], AlbumOptions(initial_view="single")
        )
        script = re.sub(r"//[^\n]*", "", document.split("<script nonce=", 1)[1])
        self.assertIn(
            "body.append(ambient, controls, tray); "
            "if (window.ResizeObserver && books.some((entry) => entry.fitViewport)) { "
            "new ResizeObserver(",
            re.sub(r"\s+", " ", script),
        )

    def test_fit_only_reserves_space_for_a_visible_signature(self):
        books = [Book("海边", [Frame("")])]
        for name in ("", "画室"):
            document = render_album(FIT, books, AlbumOptions(signature=name))
            self.assertIn(f"</article><footer>{name}</footer>", document)
            css = re.sub(r"\s+", " ", document)
            self.assertIn("[data-mio-fit-viewport] + footer:empty { display: none;", css)
            self.assertRegex(
                css, r"footer:not\(:empty\) \{ padding-bottom: calc\(var\(--mio-controls-height"
            )

    def test_flow_reserves_one_screen_per_frame_including_each_book_heading(self):
        books = [
            Book("首册", [Frame("", caption="开书"), Frame("", caption="后续")]),
            Book("次册", [Frame("", caption="末格")]),
        ]
        document = render_album(FIT, books)
        self.assertEqual(
            re.findall(
                r'<article data-cc-book data-mio-fit-viewport style="--mio-frame-count:(\d+)">'
                r"<header><h1>(.*?)</h1>",
                document,
            ),
            [("2", "首册"), ("1", "次册")],
        )
        self.assertNotIn("data-mio-fit-viewport", BUILTINS["export-seamless"].html)
        css = re.sub(r"\s+", " ", " ".join(re.findall(r"<style>(.*?)</style>", document, re.S)))
        self.assertIn("grid-template-rows: auto minmax(0, 1fr)", css)
        self.assertIn(
            "body:not([data-mio-paged]) & { height: calc(100svh * var(--mio-frame-count)); "
            "grid-auto-rows: 100svh; }",
            css,
        )
        self.assertIn("body:not([data-mio-paged]) & > [data-cc-pages] { display: contents;", css)

    def test_opted_in_turns_keep_the_heading_and_clip_horizontal_overflow(self):
        document = render_album(FIT, [Book("上", [Frame("")]), Book("下", [Frame("")])])
        self.assertRegex(
            document,
            r"body\[data-mio-paged\] \[data-cc-book\]\[data-mio-fit-viewport\] \{\s*"
            r"overflow-x: clip;",
        )
        script = re.sub(r"\s+", " ", document.split("<script nonce=", 1)[1])
        self.assertIn('fitViewport: book.hasAttribute("data-mio-fit-viewport")', script)
        self.assertIn(
            "if (entry.fitViewport && (isPaged() || current === entry.start)) return entry.book; "
            "return isPaged() ? entry.pages : panel;",
            script,
        )
        self.assertIn("const target = navigationTarget();", script)
        self.assertIn('framePoint === "start" ? navigationTarget() : frames[current].panel', script)

    def test_only_the_next_fitted_spread_is_decoded_ahead(self):
        books = [Book("海风", [Frame("")] * 3), Book("入夜", [Frame("")] * 2)]
        document = render_album(FIT, books, AlbumOptions(initial_view="double"))
        script = re.sub(r"\s+", " ", document.split("<script nonce=", 1)[1])
        self.assertIn("updateChrome(); prepareNextSpread(end, columns);", script)
        prepare = script.split("function prepareNextSpread", 1)[1].split("function show(", 1)[0]
        self.assertIn("window.clearTimeout(decodeTimer)", prepare)
        self.assertIn("if (!isPaged() || !entry?.fitViewport) return;", prepare)
        self.assertIn("Math.min(end + columns, entry.start + entry.count)", prepare)
        self.assertIn('image?.loading !== "lazy" || !imageSource(image)', prepare)
        self.assertIn('image.loading = "eager"; image.decode?.().catch(', prepare)

    def test_native_zoom_releases_pan_and_cancels_pending_swipes(self):
        document = render_album(
            FIT, [Book("海风", [Frame(""), Frame("")])], AlbumOptions(initial_view="single")
        )
        styles = " ".join(re.findall(r"<style>(.*?)</style>", document, re.S))
        css = re.sub(r"\s+", " ", re.sub(r"/\*.*?\*/", "", styles, flags=re.S))
        self.assertIn(
            ":where(body:not([data-mio-viewport-zoomed])) .cc-lightbox-viewport "
            "{ overscroll-behavior: contain; }",
            css,
        )
        script = re.sub(r"\s+", " ", document.split("<script nonce=", 1)[1])
        self.assertIn("window.visualViewport?.scale > 1", script)
        self.assertIn('body.toggleAttribute("data-mio-viewport-zoomed", zoomed)', script)
        self.assertIn("if (zoomed) swipe = null", script)
        self.assertIn('addEventListener("resize", syncViewportZoom); syncViewportZoom();', script)
        start, end = script.split('"touchstart"', 1)[1].split('"touchend"', 1)
        self.assertIn("!viewportZoomed() && !lightbox?.zoomed?.()", start)
        self.assertIn("|| viewportZoomed()) return", end.split("turnFromSide(", 1)[0])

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
