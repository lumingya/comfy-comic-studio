"""Exercise a clean installed Mio through its HTTP API, with at most two paid attempts.

Run prepare, then generate, restart the installed server, then verify-reopen. All outputs
belong outside the release tree. This script never prints settings, requests or reply text.
It requires httpx and Pillow from Mio's normal Python dependencies; no browser is installed.
"""

from __future__ import annotations

import argparse
import hashlib
import io
import json
import socket
import sqlite3
import sys
import time
import zipfile
from contextlib import closing
from pathlib import Path
from urllib.parse import urlsplit
from uuid import uuid4

import httpx
from PIL import Image, ImageDraw

MODEL = "gpt-image-2.6-flare"
PROXY = "http://127.0.0.1:5104/v1"
CHANNEL = "first-run-flare"
TERMINAL = {"completed", "failed", "blocked", "paused", "canceled"}


def require(condition, message):
    if not condition:
        raise RuntimeError(message)


class Journey:
    def __init__(self, args):
        origin = urlsplit(args.origin)
        require(
            origin.scheme == "http"
            and origin.hostname == "127.0.0.1"
            and origin.port not in (None, 8788, 5104, 8188)
            and not origin.path.strip("/")
            and not origin.username,
            "Use a separate loopback port for the clean release acceptance server",
        )
        self.origin = args.origin.rstrip("/")
        self.runtime = Path(args.runtime).resolve()
        self.state_path = Path(args.state).resolve()
        require(self.runtime.is_dir(), "The clean server runtime directory does not exist")
        self.db = self.runtime / "mio.sqlite3"
        require(self.db.is_file(), "Start the clean installed server before acceptance")
        self.http = httpx.Client(base_url=self.origin, timeout=180, follow_redirects=True)
        self.state = {}
        if self.state_path.is_file():
            self.state = json.loads(self.state_path.read_text("utf-8"))
            require(self.state["runtime"] == str(self.runtime), "Runtime differs from saved state")
            require(self.state["origin"] == self.origin, "Origin differs from saved state")

    def request(self, method, path, *, status=200, **kwargs):
        response = self.http.request(method, path, **kwargs)
        require(response.status_code == status, f"{method} {path}: HTTP {response.status_code}")
        return response

    def api(self, method, path, *, status=200, **kwargs):
        return self.request(method, path, status=status, **kwargs).json()

    def record(self, check, **details):
        self.state.setdefault("checks", {})[check] = {"passed": True, **details}
        self.save()
        print(f"PASS {check}", flush=True)

    def save(self):
        self.state_path.parent.mkdir(parents=True, exist_ok=True)
        self.state_path.write_text(
            json.dumps(self.state, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
        )

    def local_series_ids(self):
        with closing(sqlite3.connect(self.db.as_uri() + "?mode=ro", uri=True)) as db:
            return {row[0] for row in db.execute("SELECT id FROM series")}

    def assert_fresh_runtime(self, shelf):
        with closing(sqlite3.connect(self.db.as_uri() + "?mode=ro", uri=True)) as db:
            rows = db.execute(
                "SELECT id, json_extract(payload_json, '$.kind') FROM series"
            ).fetchall()
        require(
            all(
                kind == "workshop" or identifier.startswith("series_album_")
                for identifier, kind in rows
            ),
            "Acceptance requires a fresh runtime containing only bundled examples",
        )
        require(
            {identifier for identifier, kind in rows if kind != "workshop"}
            == {series["id"] for series in shelf},
            "HTTP/runtime mismatch before acceptance",
        )

    def assert_binding(self):
        require(self.state["series_id"] in self.local_series_ids(), "HTTP/runtime mismatch")

    def configure(self, *, base_url=PROXY, key=None):
        current = self.api("GET", "/api/settings")
        channel = next((c for c in current["image_channels"] if c["id"] == CHANNEL), None)
        update = {
            "id": CHANNEL,
            "label": "First-run acceptance",
            "kind": "chat_image",
            "base_url": base_url,
            "model": MODEL,
        }
        if key is not None:
            update["api_key"] = key
        before = None
        if channel is not None:
            update.pop("id")
            before = {name: channel[name] for name in update}
        self.api(
            "PATCH",
            "/api/settings",
            json={
                "image_channel_edits": [{"id": CHANNEL, "before": before, "after": update}],
                "expected_revision": current["write_revision"],
            },
        )

    def episode(self):
        return self.api("GET", f"/api/episodes/{self.state['episode_id']}")

    def patch_panel(self, panel_id, changes):
        episode = self.episode()
        return self.api(
            "PATCH",
            f"/api/episodes/{episode['id']}/panels/{panel_id}",
            json={"changes": changes, "revision": episode["revision"]},
        )

    def wait(self, job_id, seconds=720):
        deadline = time.monotonic() + seconds
        while time.monotonic() < deadline:
            job = self.api("GET", f"/api/jobs/{job_id}")
            if job["state"] in TERMINAL:
                return job
            time.sleep(0.5)
        raise RuntimeError("Task is still active; inspect it before resuming acceptance")

    def submit(self, index):
        panel = self.state["panel_ids"][index]
        key = f"first-run:{self.state['run_id']}:panel:{index}"
        job = self.api(
            "POST",
            f"/api/episodes/{self.state['episode_id']}/render",
            json={"panel_ids": [panel], "candidates": 1, "idempotency_key": key},
        )
        self.state.setdefault("jobs", {})[str(index)] = job["id"]
        self.save()
        return job

    def prepare(self, credential_db):
        require(not self.state, "State exists; use generate or verify-reopen instead")
        require(self.api("GET", "/healthz")["ok"], "Server health failed")
        shelf = self.api("GET", "/api/series")
        require(
            shelf and all(s["id"].startswith("series_album_") for s in shelf),
            "Fresh bundled example is missing, or runtime already contains personal works",
        )
        self.assert_fresh_runtime(shelf)
        self.state = {"origin": self.origin, "runtime": str(self.runtime), "run_id": uuid4().hex}
        sample_id = shelf[0]["id"]
        episodes = self.api("GET", f"/api/series/{sample_id}/episodes")["items"]
        require(episodes and episodes[0]["adopted_count"] > 0, "Bundled example has no images")
        reading = self.api("GET", f"/api/episodes/{episodes[0]['id']}/reading")
        require(reading["panel_boxes"], "Bundled example reading preview has no panels")
        panel = next(iter(reading["panel_boxes"]))
        sample = self.request(
            "GET", f"/api/episodes/{episodes[0]['id']}/panels/{panel}/image"
        ).content
        with Image.open(io.BytesIO(sample)) as image:
            image.load()
        self.request("GET", "/manual/")
        self.request("GET", "/manual/docs/guide/connect-a-provider.html")
        workshop = self.api("GET", "/api/workshop")
        boards = self.api("GET", "/api/workshop/storyboards")
        require(workshop["presets"] and boards["total"], "Bundled storyboard/preset missing")
        self.record("bundled_example_and_offline_manual", example_panels=episodes[0]["panel_count"])
        refs = []
        for index in range(11):
            image = Image.new("RGB", (256, 256), "#faf6ed")
            draw = ImageDraw.Draw(image)
            draw.ellipse((45, 45, 210, 210), fill=(35 + index * 10, 120, 155))
            draw.text((120, 118), str(index + 1), fill="white")
            buffer = io.BytesIO()
            image.save(buffer, "PNG")
            image.close()
            asset = self.api("POST", "/api/assets", status=201, content=buffer.getvalue())
            refs.append({"asset_id": asset["id"]})
        self.state["references"] = refs
        preset = self.api(
            "POST",
            "/api/workshop/presets",
            status=201,
            json={
                "title": "First-run neutral palette",
                "entries": [{"key": "palette", "value": "teal, ivory and soft orange"}],
            },
        )
        panels = [
            {
                "id": f"acceptance-{self.state['run_id']}-{index}",
                "order": index,
                "description": description,
                "reference_mode": "manual",
                "references": refs[:10] if index == 0 else [],
                "overrides": {"raw_prompt": prompt},
                "dialogues": [{"text": caption, "kind": "narration"}],
            }
            for index, (description, prompt, caption) in enumerate(
                (
                    (
                        "A quiet paper boat beside a window",
                        "Draw a peaceful comic panel: a small paper boat beside a sunlit window. "
                        "Use {palette}; the ten references are numbered neutral palette studies. "
                        "Create one clean illustration, no text, no collage, no people.",
                        "A quiet morning.",
                    ),
                    (
                        "The paper boat sails in a shallow basin",
                        "refer_image(1) Continue the same illustrated scene, with the same paper boat "
                        "now floating in a shallow ceramic basin. Use {palette}. One panel, no text, no people.",
                        "The little voyage begins.",
                    ),
                )
            )
        ]
        board = self.api(
            "POST",
            "/api/workshop/storyboards",
            status=201,
            json={"title": "Paper boat — first run", "panels": panels},
        )
        require(workshop["id"] in self.local_series_ids(), "HTTP/runtime mismatch at workshop")
        key = load_key(credential_db)
        self.configure(key=key)
        # A direct cloud task freezes the explicit channel and model without calling it.
        assembled = self.api(
            "POST",
            "/api/workshop/assemble",
            status=201,
            json={
                "storyboard_id": board["id"],
                "preset_ids": [preset["id"]],
                "title": "Paper boat — cloud acceptance",
                "generation": {"cloud_channel_id": CHANNEL, "candidates": 1},
            },
        )
        self.state.update(
            series_id=assembled["series"]["id"],
            episode_id=assembled["episode"]["id"],
            panel_ids=[p["id"] for p in assembled["episode"]["panels"]],
        )
        self.assert_binding()
        self.record("storyboard_preset_and_cloud_assembly", panel_count=2, configured_model=MODEL)

    def check_candidate(self, index, job_id, reference_count):
        episode = self.episode()
        matches = [t for t in episode["takes"] if t["job_id"] == job_id]
        require(len(matches) == 1, "Expected exactly one saved candidate for this task")
        take = matches[0]
        require(
            take["panel_id"] == self.state["panel_ids"][index], "Candidate has wrong panel owner"
        )
        require(
            take["status"] == "candidate", "Generation adopted the image without explicit choice"
        )
        cloud = take["cloud_request"]
        require(cloud["model"] == MODEL and cloud["kind"] == "chat_image", "Unexpected image route")
        require(len(cloud["effective"]["refs"]) == reference_count, "References lost or duplicated")
        require(
            cloud["effective"]["reference_mode"] == "images", "References were combined or dropped"
        )
        if index == 0:
            require(
                [r["asset_id"] for r in cloud["effective"]["refs"]]
                == [r["asset_id"] for r in self.state["references"][:10]],
                "Reference order changed",
            )
        else:
            require(
                cloud["effective"]["refs"][0]["asset_id"] == self.state["takes"][0]["asset_id"],
                "Cross-panel reference did not use the adopted first image",
            )
        raw = self.request("GET", f"/api/assets/{take['asset_id']}").content
        require(hashlib.sha256(raw).hexdigest() == take["asset_id"], "Saved asset hash differs")
        with Image.open(io.BytesIO(raw)) as image:
            image.load()
            size = image.size
        files = list((self.runtime / "assets" / take["asset_id"][:2]).glob(take["asset_id"] + ".*"))
        require(
            len(files) == 1 and files[0].read_bytes() == raw,
            "Candidate not saved in target runtime",
        )
        self.state.setdefault("takes", []).append(
            {"id": take["id"], "asset_id": take["asset_id"], "size": list(size)}
        )
        self.api("POST", f"/api/episodes/{episode['id']}/takes/{take['id']}/adopt")
        self.record(
            f"candidate_{index + 1}_decoded_saved_and_adopted",
            reference_count=reference_count,
            width=size[0],
            height=size[1],
        )

    def generate(self):
        self.assert_binding()
        require(
            not self.state.get("generation_started"),
            "Generation already started; inspect saved job IDs instead of repeating paid requests",
        )
        self.state["generation_started"] = True
        self.save()
        first = self.state["panel_ids"][0]
        self.patch_panel(first, {"references": self.state["references"]})
        before = self.api("GET", "/api/jobs", params={"owner": self.state["episode_id"]})
        rejected = self.request(
            "POST",
            f"/api/episodes/{self.state['episode_id']}/render",
            status=400,
            json={"panel_ids": [first], "candidates": 1},
        )
        require("10" in rejected.text, "Reference limit error does not explain the maximum")
        after = self.api("GET", "/api/jobs", params={"owner": self.state["episode_id"]})
        require(
            [j["id"] for j in before] == [j["id"] for j in after],
            "11-reference rejection created work",
        )
        self.patch_panel(first, {"references": self.state["references"][:10]})
        self.record("eleven_references_rejected_before_submission")
        # Keep a bound, non-listening local socket so no unrelated service can occupy the probe port.
        with socket.socket() as refusal:
            refusal.bind(("127.0.0.1", 0))
            self.configure(base_url=f"http://127.0.0.1:{refusal.getsockname()[1]}/v1")
            try:
                job = self.submit(0)
                failed = self.wait(job["id"], 30)
                require(
                    failed["items"][0]["state"] == "failed",
                    "Connection failure was not recoverable",
                )
                require(not self.episode()["takes"], "Failed connection created an image candidate")
                self.record("connection_failure_preserves_work_without_candidates")
            finally:
                self.configure()
        print(
            "API group: 2 image attempts; panel 1 uses 10 geometry references; panel 2 uses the "
            "adopted panel 1. Pass: decoded images, correct candidate ownership, saved bytes and "
            "explicit adoption. No text-only success and no automatic retries.",
            flush=True,
        )
        self.api("POST", f"/api/jobs/{job['id']}/retry", json={"indexes": [0]})
        first_job = self.wait(job["id"])
        require(
            first_job["state"] == "completed",
            "First image task did not complete; inspect its saved ID",
        )
        self.check_candidate(0, job["id"], 10)
        job = self.submit(1)
        require(self.wait(job["id"])["state"] == "completed", "Second image task did not complete")
        self.check_candidate(1, job["id"], 1)
        episode = self.episode()
        strip = self.api(
            "POST",
            f"/api/episodes/{episode['id']}/strip/layout",
            params={"base_revision": episode["revision"]},
            json={"relayout_lettering": True},
        )
        require(len(strip["panel_boxes"]) == 2, "Layout omitted a panel")
        self.state["strip"] = strip
        self.record("layout_and_reading", height=strip["height"])
        for kind, body, filename in (
            (
                "album",
                {
                    "episode_ids": [episode["id"]],
                    "template_id": "export-monograph",
                    "image_profile": "archive",
                },
                "paper-boat.html",
            ),
            ("source", {"series_id": self.state["series_id"]}, "paper-boat.mio.zip"),
        ):
            export = self.api("POST", f"/api/export/jobs/{kind}", status=202, json=body)
            require(
                self.wait(export["id"])["state"] == "completed", f"{kind} export did not complete"
            )
            raw = self.request("GET", f"/api/export/jobs/{export['id']}/file").content
            target = self.state_path.parent / filename
            target.write_bytes(raw)
            if kind == "source":
                with zipfile.ZipFile(io.BytesIO(raw)) as archive:
                    require(archive.testzip() is None, "Source archive is damaged")
                    require(
                        json.loads(archive.read("manifest.json"))["format"] == "mio.bundle",
                        "Source archive manifest missing",
                    )
            else:
                require(
                    b"data:image/" in raw and b"<html" in raw, "Offline HTML lacks embedded images"
                )
            self.record(f"{kind}_export", bytes=len(raw), sha256=hashlib.sha256(raw).hexdigest())
        self.state["awaiting_restart"] = True
        self.save()
        print("Restart the clean installed server on the same runtime, then run verify-reopen.")

    def verify_reopen(self):
        require(self.state.get("awaiting_restart"), "Complete generate before checking reopen")
        self.assert_binding()
        episode = self.episode()
        require(episode["strip"] == self.state["strip"], "Saved canvas changed after restart")
        require(
            {t["id"] for t in episode["takes"] if t["status"] == "adopted"}
            == {t["id"] for t in self.state["takes"]},
            "Adopted images changed after restart",
        )
        for take in self.state["takes"]:
            raw = self.request("GET", f"/api/assets/{take['asset_id']}").content
            require(
                hashlib.sha256(raw).hexdigest() == take["asset_id"], "Asset changed after restart"
            )
        reading = self.api("GET", f"/api/episodes/{episode['id']}/reading")
        require(len(reading["panel_boxes"]) == 2, "Reopened reading view omitted an image")
        updated = self.api(
            "PATCH",
            f"/api/episodes/{episode['id']}",
            json={"title": "Paper boat — continued after restart", "revision": episode["revision"]},
        )
        require(updated["revision"] > episode["revision"], "Continuing edit was not saved")
        self.record("reopen_preserves_images_canvas_and_continued_edit")


def load_key(path):
    require(
        path is not None, "prepare requires --credential-db with the existing local Mio settings"
    )
    with closing(sqlite3.connect(Path(path).resolve().as_uri() + "?mode=ro", uri=True)) as db:
        row = db.execute(
            "SELECT payload_json FROM documents WHERE kind='settings' AND id='app'"
        ).fetchone()
    require(row is not None, "No local Mio settings document found")
    settings = json.loads(row[0])
    keys = {
        c.get("api_key", "")
        for c in settings.get("image_channels", [])
        if c.get("base_url", "").rstrip("/") == PROXY and c.get("api_key")
    }
    require(
        len(keys) == 1, "Expected one unambiguous saved credential for the specified local proxy"
    )
    return keys.pop()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("phase", choices=("prepare", "generate", "verify-reopen"))
    parser.add_argument("--origin", required=True)
    parser.add_argument("--runtime", required=True)
    parser.add_argument(
        "--state", required=True, help="JSON evidence file outside the release tree"
    )
    parser.add_argument("--credential-db", help="Read only the existing local Mio settings row")
    args = parser.parse_args()
    journey = None
    try:
        journey = Journey(args)
        if args.phase == "prepare":
            journey.prepare(args.credential_db)
        else:
            require(journey.state, "Run prepare first")
            getattr(journey, args.phase.replace("-", "_"))()
        return 0
    except Exception as error:
        # Network exceptions can include credentials, URLs or response bodies. Keep only type.
        safe = str(error) if isinstance(error, RuntimeError) else type(error).__name__
        print(f"Acceptance stopped: {safe}", file=sys.stderr)
        return 1
    finally:
        if journey is not None:
            journey.http.close()


if __name__ == "__main__":
    raise SystemExit(main())
