"""Cloud results must decode before becoming candidates; no external requests are made."""

import io
from unittest import mock

from PIL import Image

from mio_server.jobs import JobConflict
from mio_server.pipeline import cloud_jobs

from .test_jobs import drain
from .test_render_qa import Harness


def image_bytes(fmt, *, animated=False):
    output = io.BytesIO()
    with Image.new("RGB", (32, 48), "#537f90") as first:
        if animated:
            with Image.new("RGB", first.size, "#a7bc7d") as second:
                first.save(output, fmt, save_all=True, append_images=[second], duration=80)
        else:
            first.save(output, fmt)
    return output.getvalue()


class CloudOutputValidationTests(Harness):
    def cloud_job(self, **options):
        profile = self.render.profile(None).model_copy(
            update={"id": "cloud-output", "cloud_shape": True, "cloud_refine": False}
        )
        self.store.put_doc(profile)
        return self.render.render(
            self.episode.id, ["p02"], profile_id=profile.id, candidates=1, **options
        )

    def backend(self, data):
        backend = mock.Mock()
        backend.panel.return_value = (data, {"model": "test-image"})
        backend.edit.return_value = (data, {"model": "test-image"})
        return backend

    def assert_invalid_result(self, data):
        before = self.store.asset_ids()
        job = self.cloud_job(adopt_first=True)
        backend = self.backend(data)
        with mock.patch.object(cloud_jobs, "CloudRenderer", return_value=backend):
            done = drain(self.engine, job["id"])
            item = done["items"][0]
            self.assertEqual(done["state"], "blocked")
            self.assertEqual(item["state"], "uncertain")
            self.assertEqual(item["error"]["kind"], "cloud_image_invalid")
            self.assertTrue(item["sent"])
            self.assertIsNone(item["result"])
            self.assertEqual(item["attempts"], 1)
            self.assertEqual(self.engine.deliveries(job["id"]), [])
            self.assertEqual(self.store.asset_ids(), before)
            self.assertEqual(self.store.get_episode(self.episode.id).takes, [])
            self.engine.tick()
            with self.assertRaises(JobConflict):
                self.engine.retry(job["id"])
            backend.panel.assert_called_once()
            # Each following sample is an independent submission for the same panel.
            # Settle this one explicitly so the dispatch guard can allow the next.
            self.engine.resolve(job["id"], 0, "failed")

    def test_non_image_downloads_never_publish_or_repost(self):
        for data in (b"<html>proxy error</html>", b'{"error":"upstream busy"}', b""):
            with self.subTest(data=data):
                self.assert_invalid_result(data)

    def test_truncated_images_never_publish_or_repost(self):
        for fmt in ("PNG", "JPEG", "WEBP", "GIF"):
            data = image_bytes(fmt, animated=fmt == "GIF")
            truncated = data[:-15] if fmt != "JPEG" else data[:-2]
            with self.subTest(format=fmt):
                self.assert_invalid_result(truncated)

    def test_valid_images_publish_original_bytes_and_dimensions_as_candidates(self):
        mime = {"PNG": "image/png", "JPEG": "image/jpeg", "WEBP": "image/webp", "GIF": "image/gif"}
        for fmt in mime:
            data = image_bytes(fmt, animated=fmt == "GIF")
            job = self.cloud_job()
            backend = self.backend(data)
            with (
                self.subTest(format=fmt),
                mock.patch.object(cloud_jobs, "CloudRenderer", return_value=backend),
            ):
                done = drain(self.engine, job["id"])
                self.assertEqual(done["state"], "completed")
                episode = self.store.get_episode(self.episode.id)
                take = next(t for t in episode.takes if t.job_id == job["id"])
                self.assertEqual(take.status, "candidate")
                self.assertEqual((take.width, take.height), (32, 48))
                self.assertEqual(self.assets.read(take.asset_id), data)
                self.assertEqual(self.store.get_asset(take.asset_id).mime, mime[fmt])
                self.assertIsNone(episode.adopted("p02"))
                backend.panel.assert_called_once()

    def test_invalid_edit_keeps_existing_adopted_image(self):
        initial = self.backend(image_bytes("PNG"))
        with mock.patch.object(cloud_jobs, "CloudRenderer", return_value=initial):
            episode = self.run_job(self.cloud_job(adopt_first=True))
        original = episode.adopted("p02")
        before = self.store.asset_ids()
        job = self.render.edit(
            episode.id, original.id, "edit", {"instruction": "Make the sky blue"}
        )
        backend = self.backend(b"<html>download unavailable</html>")
        with mock.patch.object(cloud_jobs, "CloudRenderer", return_value=backend):
            done = drain(self.engine, job["id"])
        self.assertEqual(done["items"][0]["state"], "uncertain")
        self.assertEqual(self.store.asset_ids(), before)
        saved = self.store.get_episode(episode.id)
        self.assertEqual(saved.adopted("p02").id, original.id)
        self.assertEqual([take.id for take in saved.takes], [original.id])
        backend.edit.assert_called_once()
