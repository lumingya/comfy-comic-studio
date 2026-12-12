"""Preset replacements compare the editor's baseline inside the series transaction."""

import copy

from .api_harness import ApiCase


class PresetConcurrencyTests(ApiCase):
    def test_stale_editor_cannot_replace_another_edit_or_partially_patch_the_series(self):
        workshop = self.ok(self.client.get("/api/workshop"))
        baseline = workshop["presets"]
        first, second = copy.deepcopy(baseline), copy.deepcopy(baseline)
        first[0]["title"] = "First window title"
        second[0]["entries"][0]["value"] = "Second window variable"
        url = f"/api/series/{workshop['id']}"
        saved = self.ok(
            self.client.patch(url, json={"presets": first, "expected_presets": baseline})
        )
        response = self.client.patch(
            url,
            json={"presets": second, "expected_presets": baseline, "title": "Should not save"},
        )
        self.assertEqual(response.status_code, 409, response.text)
        self.assertEqual(response.json()["kind"], "conflict")
        current = self.ok(self.client.get(url))
        self.assertEqual(current, saved)
        self.assertNotIn("expected_presets", current)

    def test_successive_saves_use_the_last_saved_library_and_ignore_unrelated_edits(self):
        workshop = self.ok(self.client.get("/api/workshop"))
        url = f"/api/series/{workshop['id']}"
        self.ok(self.client.patch(url, json={"subtitle": "Edited elsewhere"}))
        next_presets = copy.deepcopy(workshop["presets"])
        next_presets[0]["title"] = "First save"
        saved = self.ok(
            self.client.patch(
                url,
                json={"presets": next_presets, "expected_presets": workshop["presets"]},
            )
        )
        next_presets[0]["title"] = "Second save"
        saved = self.ok(
            self.client.patch(
                url, json={"presets": next_presets, "expected_presets": saved["presets"]}
            )
        )
        self.assertEqual(saved["presets"][0]["title"], "Second save")
        self.assertEqual(saved["subtitle"], "Edited elsewhere")

    def test_empty_baseline_is_checked_and_baseline_alone_cannot_mutate_a_series(self):
        workshop = self.ok(self.client.get("/api/workshop"))
        url = f"/api/series/{workshop['id']}"
        response = self.client.patch(url, json={"presets": [], "expected_presets": []})
        self.assertEqual(response.status_code, 409, response.text)
        response = self.client.patch(url, json={"expected_presets": workshop["presets"]})
        self.assertEqual(response.status_code, 400, response.text)
        self.ok(
            self.client.patch(url, json={"presets": [], "expected_presets": workshop["presets"]})
        )
        restored = self.ok(
            self.client.patch(url, json={"presets": workshop["presets"], "expected_presets": []})
        )
        self.assertEqual(restored["presets"], workshop["presets"])
