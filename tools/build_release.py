"""Build the release zip and its signed manifest.

    npm --prefix web run build
    python tools/build_release.py [--out releases] [--key-file ~/mio-release.key]

Writes ``releases/mio-studio-<version>.zip`` (reproducible: sorted entries, fixed timestamps) and
``releases/mio-release.json``.  The manifest is signed when a key is given (``--key-file`` or the
``MIO_RELEASE_KEY`` environment variable, 64 hex chars); without one it is written unsigned and
the in-app updater will refuse it — users can still download the zip by hand.

Run from a clean, committed Git source checkout. Program files use Git's tracked allowlist;
only the freshly built ``web/dist`` and checksum-verified shipped data are discovered separately.
"""

from __future__ import annotations

import argparse
import hashlib
import importlib.util
import json
import os
import subprocess
import sys
import zipfile
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "server"))

from mio_server import __version__  # noqa: E402
from mio_server.private_store import regular_path  # noqa: E402
from mio_server.update.manifest import SCHEMA, sign_manifest  # noqa: E402

REPO = "https://github.com/lumingya/comfy-comic-studio"
INCLUDE = [
    "server",
    "web/dist",
    "clients",
    "extensions",
    "themes",
    "start.bat",
    "start.sh",
    "mio_update_bootstrap.py",
    "README.md",
    "LICENSE",
]
SKIP_PARTS = {
    "__pycache__",
    ".ruff_cache",
    ".pytest_cache",
    "data",
    "tests",
    ".venv",
    "node_modules",
    ".git",
    ".env",
}
SKIP_SUFFIXES = {
    ".pyc",
    ".pyo",
    ".key",
    ".pem",
    ".token",
    ".log",
    ".tmp",
    ".temp",
    ".bak",
    ".swp",
    ".swo",
}
SKIP_NAMES = {"secrets.json", "provider-keys.json"}
FIXED_TIME = (2020, 1, 1, 0, 0, 0)


def include_release_file(relative: Path, *, entry: str) -> bool:
    """Select a release file by its repository-relative path, without accessing the filesystem."""
    return (
        not (set(relative.parts) & SKIP_PARTS)
        and relative.suffix.lower() not in SKIP_SUFFIXES
        and relative.name.lower() not in SKIP_NAMES
        and not relative.name.endswith("~")
        and not relative.name.startswith(".env.")
        and not (entry == "extensions" and (".test." in relative.name or ".spec." in relative.name))
    )


def shipped_manifest(data: Path) -> dict:
    """Load the release-only data verifier without importing it as a runtime module."""
    root = Path(__file__).resolve().parents[1]
    spec = importlib.util.spec_from_file_location(
        "_mio_distribution_check", root / "tools/check_distribution.py"
    )
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module.require_verified_distribution(data)


def release_entry(name: str) -> str | None:
    return next((entry for entry in INCLUDE if name == entry or name.startswith(entry + "/")), None)


def git_source_files() -> set[str]:
    """Require a clean, committed source allowlist; never discover local files for release."""

    def git(*args: str) -> bytes:
        try:
            return subprocess.run(
                ["git", "-C", str(ROOT), *args], check=True, capture_output=True
            ).stdout
        except (OSError, subprocess.CalledProcessError):
            raise ValueError(
                "Build releases from a clean Git checkout with a committed HEAD"
            ) from None

    if Path(os.fsdecode(git("rev-parse", "--show-toplevel").strip())).resolve() != ROOT.resolve():
        raise ValueError("Release source must be the Git repository root")
    tracked = {os.fsdecode(name) for name in git("ls-files", "-z").split(b"\0") if name}
    changed = git("diff", "--name-only", "HEAD", "-z", "--").split(b"\0")
    for raw in changed:
        name = os.fsdecode(raw)
        entry = release_entry(name)
        if name == "data/distribution.json" or (
            entry and include_release_file(Path(name), entry=entry)
        ):
            raise ValueError(
                "Release source contains uncommitted program changes; use a clean Git checkout"
            )
    return tracked


def files(*, source_files: set[str] | None = None) -> list[Path]:
    """Select release files; the CLI supplies Git sources, isolated test fixtures may omit them."""
    # Runtime data must never be discovered recursively; edited seed files fail closed.
    data = ROOT / "data"
    manifest = shipped_manifest(data)
    out = [data / "distribution.json", *(data / name for name in manifest["files"])]
    if source_files is not None and any(
        path.relative_to(ROOT).as_posix() not in source_files for path in out
    ):
        raise ValueError("Shipped data must be tracked in the release source checkout")
    for entry in INCLUDE:
        path = ROOT / entry
        if source_files is not None and entry != "web/dist":
            candidates = (
                ROOT / name for name in sorted(source_files) if release_entry(name) == entry
            )
        else:
            candidates = [path] if path.is_file() else sorted(path.rglob("*"))
        for item in candidates:
            rel = item.relative_to(ROOT)
            if item.is_file() and include_release_file(rel, entry=entry):
                regular_path(item, directory=False, missing=False, root=ROOT)
                out.append(item)
    return sorted(out, key=lambda p: p.relative_to(ROOT).as_posix())


def build_zip(target: Path, version: str, *, source_files: set[str] | None = None) -> None:
    top = f"mio-studio-{version}"
    manifest_path = ROOT / "data/distribution.json"
    manifest_bytes = manifest_path.read_bytes()
    paths = files() if source_files is None else files(source_files=source_files)
    if manifest_path.read_bytes() != manifest_bytes:
        raise ValueError("Shipped data manifest changed while packaging")
    checksums = json.loads(manifest_bytes)["files"]
    with zipfile.ZipFile(target, "w", zipfile.ZIP_DEFLATED, compresslevel=9) as zf:
        for path in paths:
            rel = path.relative_to(ROOT).as_posix()
            raw = manifest_bytes if path == manifest_path else path.read_bytes()
            if rel.startswith("data/") and path != manifest_path:
                if hashlib.sha256(raw).hexdigest() != checksums.get(rel.removeprefix("data/")):
                    raise ValueError(f"Shipped data changed while packaging: {rel}")
            info = zipfile.ZipInfo(f"{top}/{rel}", FIXED_TIME)
            info.compress_type = zipfile.ZIP_DEFLATED
            executable = rel.endswith(".sh")
            info.external_attr = (0o100755 if executable else 0o100644) << 16
            zf.writestr(info, raw)


def load_key(key_file: str | None) -> bytes | None:
    text = os.environ.get("MIO_RELEASE_KEY", "")
    if key_file:
        text = Path(key_file).expanduser().read_text(encoding="utf-8")
    text = text.strip()
    if not text:
        return None
    key = bytes.fromhex(text)
    if len(key) != 32:
        raise SystemExit("release key must be 32 bytes (64 hex characters)")
    return key


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--out", default=str(ROOT / "releases"))
    parser.add_argument("--key-file")
    parser.add_argument("--tag", default=os.environ.get("GITHUB_REF_NAME", ""))
    parser.add_argument("--notes", default="")
    args = parser.parse_args()

    version = __version__
    web_version = json.loads((ROOT / "web" / "package.json").read_text("utf-8"))["version"]
    if web_version != version:
        raise SystemExit(f"web/package.json version {web_version} != server {version}")
    if args.tag.startswith("v") and args.tag != f"v{version}":
        raise SystemExit(f"tag {args.tag} does not match version v{version}")
    if not (ROOT / "web" / "dist" / "index.html").is_file():
        raise SystemExit("web/dist is missing — run: npm --prefix web run build")
    try:
        source_files = git_source_files()
    except ValueError as exc:
        raise SystemExit(str(exc)) from None

    out = Path(args.out)
    out.mkdir(parents=True, exist_ok=True)
    name = f"mio-studio-{version}.zip"
    archive = out / name
    build_zip(archive, version, source_files=source_files)
    data = archive.read_bytes()
    manifest = {
        "schema": SCHEMA,
        "version": version,
        "published_at": datetime.now(timezone.utc).replace(microsecond=0).isoformat(),
        "notes": args.notes or f"{REPO}/releases/tag/v{version}",
        "package": {
            "name": name,
            "url": f"{REPO}/releases/download/v{version}/{name}",
            "sha256": hashlib.sha256(data).hexdigest(),
            "size": len(data),
        },
    }
    key = load_key(args.key_file)
    if key:
        manifest = sign_manifest(manifest, key)
    else:
        print("warning: no release key — manifest is unsigned; in-app update will refuse it")
    (out / "mio-release.json").write_text(
        json.dumps(manifest, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
    )
    (out / f"{name}.sha256").write_text(f"{manifest['package']['sha256']}  {name}\n", "utf-8")
    print(f"{archive}  {len(data)} bytes  sha256 {manifest['package']['sha256']}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
