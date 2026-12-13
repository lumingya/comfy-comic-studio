"""Known-model reference boundaries, with local responses and no external image requests."""

import base64
import io
from types import SimpleNamespace
from unittest import mock

from PIL import Image

from mio_server import llm as L
from mio_server.image_reference_policy import validate_reference_count
from mio_server.models import AssetRef, Take, TakeStatus
from mio_server.pipeline import cloud_request as CR
from mio_server.pipeline import providers as PV
from mio_server.pipeline.cloud_jobs import CloudExecutor
from mio_server.pipeline.render import RenderError

from .test_providers import png
from .test_render_qa import Harness

MODEL = "gpt-image-2.6-flare"


def answer():
    return {
        "choices": [
            {
                "message": {
                    "images": [{"url": "data:image/png;base64," + base64.b64encode(png()).decode()}]
                }
            }
        ]
    }


class ImageReferencePolicyTests(Harness):
    def configure(self, *, model=MODEL):
        self.channel = PV.ImageChannel(id="flare", kind="chat_image", model=model)

        def backend(channel_id):
            self.assertEqual(channel_id, self.channel.id)
            return PV.build(self.channel, lambda: L.Client(pace=0))

        self.engine.register(
            "cloud.render", CloudExecutor(self.assets, lambda: None, self.render, backend=backend)
        )
        return self.store.put_doc(
            self.render.profile(None).model_copy(
                update={
                    "id": "flare-profile",
                    "cloud_shape": True,
                    "cloud_channel": self.channel.id,
                    "candidates": 1,
                }
            )
        )

    def references(self, count, panel_id="p02", prompt="neutral geometry"):
        colors = [(i * 20, 20, 30) for i in range(count)]
        ids = [self.assets.put(png(color), source="test").id for color in colors]

        def update(episode):
            panel = episode.panel(panel_id)
            panel.reference_mode = "manual"
            panel.references = [AssetRef(asset_id=aid) for aid in ids]
            panel.overrides.raw_prompt = prompt

        self.store.update_episode(self.episode.id, update)
        return ids, colors

    def test_ten_references_reach_wire_in_order_and_persist_on_candidate(self):
        profile = self.configure()
        ids, colors = self.references(10)
        with mock.patch.object(L.Client, "_post", return_value=answer()) as post:
            job = self.render.render(self.episode.id, ["p02"], profile_id=profile.id)
            take = self.run_job(job).takes[0]
        self.assertEqual(post.call_count, 1)
        path, body = post.call_args.args[:2]
        self.assertEqual(path, "/chat/completions")
        self.assertEqual(body["model"], MODEL)
        content = body["messages"][0]["content"]
        sent = [part["image_url"]["url"] for part in content if part["type"] == "image_url"]
        pixels = [
            Image.open(io.BytesIO(base64.b64decode(url.split(",", 1)[1]))).getpixel((0, 0))
            for url in sent
        ]
        # The chat client normalizes references to JPEG; tolerate its color rounding.
        self.assertEqual(len(pixels), len(colors))
        for actual, expected in zip(pixels, colors):
            self.assertTrue(all(abs(a - e) <= 2 for a, e in zip(actual, expected)))
        self.assertEqual([ref.asset_id for ref in take.cloud_request.requested.refs], ids)
        self.assertEqual([ref.asset_id for ref in take.cloud_request.effective.refs], ids)
        self.assertEqual(take.status, TakeStatus.candidate)

    def test_eleven_references_reject_entire_batch_before_job_or_http(self):
        profile = self.configure()
        self.references(1, "p02")
        self.references(11, "p03")
        self.store.update_episode(self.episode.id, lambda ep: setattr(ep.panel("p03"), "order", 90))
        with mock.patch.object(L.Client, "_post") as post:
            with self.assertRaisesRegex(RenderError, "第 4 幕.*10.*11"):
                self.render.render(self.episode.id, ["p02", "p03"], profile_id=profile.id)
        post.assert_not_called()
        self.assertEqual(self.engine.list(), [])
        self.assertEqual(self.store.get_episode(self.episode.id).takes, [])

    def test_directive_reference_counts_toward_same_limit(self):
        profile = self.configure()
        ids, _ = self.references(10, prompt="refer_image(1) neutral geometry")
        self.store.update_episode(
            self.episode.id,
            lambda ep: ep.takes.append(
                Take(panel_id="p01", asset_id=ids[0], status=TakeStatus.adopted)
            ),
        )
        with self.assertRaisesRegex(RenderError, "10.*11"):
            self.render.render(self.episode.id, ["p02"], profile_id=profile.id)
        self.assertEqual(self.engine.list(), [])

    def test_frozen_recipe_model_owns_limit_instead_of_changed_channel_model(self):
        self.configure(model="another-model")
        recipe = SimpleNamespace(
            model_dump=lambda: {"kind": "chat_image", "model": MODEL, "options": {}}
        )
        with self.assertRaisesRegex(RenderError, "10.*11"):
            self.render._cloud_request("flare", {"refs": [{}] * 11}, recipe=recipe)
        self.assertEqual(self.engine.list(), [])

    def test_edit_source_counts_as_one_reference(self):
        profile = self.configure()
        ids, _ = self.references(10)
        take = Take(panel_id="p02", asset_id=ids[0])
        self.store.update_episode(self.episode.id, lambda ep: ep.takes.append(take))
        with mock.patch.object(L.Client, "_post", return_value=answer()) as post:
            job = self.render.edit(
                self.episode.id,
                take.id,
                "edit",
                {
                    "instruction": "Adjust neutral colors",
                    "channel": "flare",
                    "ref_asset_ids": ids[:9],
                },
                profile_id=profile.id,
            )
            self.run_job(job)
        content = post.call_args.args[1]["messages"][0]["content"]
        self.assertEqual(sum(part["type"] == "image_url" for part in content), 10)
        before = len(self.engine.list())
        with self.assertRaisesRegex(RenderError, "10.*11"):
            self.render.edit(
                self.episode.id,
                take.id,
                "edit",
                {"instruction": "Adjust neutral colors", "channel": "flare", "ref_asset_ids": ids},
                profile_id=profile.id,
            )
        self.assertEqual(len(self.engine.list()), before)

    def test_direct_client_rejects_actual_images_even_if_snapshot_refs_empty(self):
        client = L.Client(pace=0)
        request = CR.freeze_request(client, {"prompt": "geometry"}, models=(MODEL,))
        with mock.patch.object(client, "_post") as post:
            with self.assertRaisesRegex(L.LLMError, "10.*11") as caught:
                client.generate_image_request(request, (png() for _ in range(11)), retries=0)
        post.assert_not_called()
        self.assertFalse(caught.exception.sent)
        self.assertFalse(caught.exception.retryable)

    def test_other_models_and_routes_keep_their_existing_reference_contract(self):
        validate_reference_count("chat_image", MODEL, 10)
        validate_reference_count("openai_images", MODEL, 11)
        validate_reference_count("comfy", MODEL, 11)
        profile = self.configure(model="another-model")
        self.references(11)
        with mock.patch.object(L.Client, "_post", return_value=answer()) as post:
            job = self.render.render(self.episode.id, ["p02"], profile_id=profile.id)
            self.run_job(job)
        content = post.call_args.args[1]["messages"][0]["content"]
        self.assertEqual(sum(part["type"] == "image_url" for part in content), 11)
