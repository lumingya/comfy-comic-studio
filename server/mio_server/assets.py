"""Content-addressed asset files: ``<root>/<sha[:2]>/<sha>.<ext>``, metadata in SQLite."""

from __future__ import annotations

import errno
import hashlib
import io
import os
import re
import shutil
import stat
import threading
from contextlib import nullcontext
from pathlib import Path

from PIL import Image, UnidentifiedImageError

from .fs_paths import regular_path_metadata
from .render_models import Asset
from .storage import NotFound, SQLiteStore

MIME_EXT = {
    "image/png": "png",
    "image/jpeg": "jpg",
    "image/webp": "webp",
    "image/gif": "gif",
    "application/json": "json",
    "application/octet-stream": "bin",
}
PIL_MIME = {"PNG": "image/png", "JPEG": "image/jpeg", "WEBP": "image/webp", "GIF": "image/gif"}
MEDIA_HEADER_BUDGET = 1024 * 1024


class _HeaderReader:
    """Keep every Pillow header read and its cumulative input bounded.

    Preserve the caller's file ownership. A plugin that needs more than the header
    budget fails explicitly rather than silently changing an existing asset's type.
    """

    def __init__(self, stream):
        self.stream = stream
        self.remaining = MEDIA_HEADER_BUDGET

    def _available(self):
        position = self.stream.tell()
        self.stream.seek(0, os.SEEK_END)
        available = max(0, self.stream.tell() - position)
        self.stream.seek(position)
        return available

    def read(self, size=-1):
        available = self._available()
        if size is None or size < 0:
            size = available
        else:
            # Malformed image headers may declare gigabyte chunks in a tiny
            # physical file. Preserve normal short reads without passing that
            # declared size to the source or treating it as an actual allocation.
            size = min(size, available)
        if size > self.remaining:
            raise ValueError("asset media header exceeds the probing byte limit")
        data = self.stream.read(size)
        self.remaining -= len(data)
        return data

    def readinto(self, buffer):
        data = self.read(len(buffer))
        buffer[: len(data)] = data
        return len(data)

    def readline(self, size=-1):
        available = self._available()
        if not available or size == 0:
            return b""
        requested = available if size is None or size < 0 else min(size, available)
        limit = min(requested, self.remaining)
        if limit == 0:
            raise ValueError("asset media header exceeds the probing byte limit")
        data = self.stream.readline(limit)
        self.remaining -= len(data)
        if len(data) == limit and requested > limit and not data.endswith(b"\n"):
            raise ValueError("asset media header exceeds the probing byte limit")
        return data

    def seek(self, *args):
        return self.stream.seek(*args)

    def tell(self):
        return self.stream.tell()

    def close(self):
        pass


def _webp_dimensions(header, size):
    """Dimensions from a large WebP's fixed RIFF and VP8/VP8L/VP8X headers.

    Pixel/animation decoding is reserved for decode=True verification. Small WebP
    files continue through Pillow so malformed and truncated data retain its behavior.
    """
    if len(header) < 30 or header[:4] != b"RIFF" or header[8:12] != b"WEBP":
        return None
    end = int.from_bytes(header[4:8], "little") + 8
    chunk_size = int.from_bytes(header[16:20], "little")
    if end > size or end < 30 or chunk_size + 20 > end:
        return None
    kind, body = header[12:16], header[20:]
    if kind == b"VP8X" and chunk_size == 10 and not (body[0] & 0xC1) and body[1:4] == b"\0\0\0":
        return 1 + int.from_bytes(body[4:7], "little"), 1 + int.from_bytes(body[7:10], "little")
    if kind == b"VP8L" and chunk_size >= 5 and body[0] == 0x2F:
        bits = int.from_bytes(body[1:5], "little")
        if bits >> 29 == 0:
            return 1 + (bits & 0x3FFF), 1 + ((bits >> 14) & 0x3FFF)
    if kind == b"VP8 " and chunk_size >= 10 and not (body[0] & 1) and body[3:6] == b"\x9d\x01\x2a":
        width = int.from_bytes(body[6:8], "little") & 0x3FFF
        height = int.from_bytes(body[8:10], "little") & 0x3FFF
        if width and height:
            return width, height
    return None


def _sniff_file(stream) -> tuple[str, int | None, int | None]:
    stream.seek(0, os.SEEK_END)
    size = stream.tell()
    stream.seek(0)
    header = stream.read(30)
    # Pillow reads a 16-byte prefix before WebP's whole-file read.
    if size + 16 > MEDIA_HEADER_BUDGET and header[:4] == b"RIFF" and header[8:12] == b"WEBP":
        dimensions = _webp_dimensions(header, size)
        if dimensions is not None:
            Image._decompression_bomb_check(dimensions)
            return "image/webp", *dimensions
        # An invalid fixed header is not an image. Do not pass it to WebP's whole-file decoder.
        return "application/octet-stream", None, None
    stream.seek(0)
    formats = ["WEBP"] if header[:4] == b"RIFF" and header[8:12] == b"WEBP" else None
    if size > MEDIA_HEADER_BUDGET:
        # Avoid speculative generic plugins reading an arbitrary large binary/JSON
        # as a text image. Identified formats retain strict probing failures.
        Image.init()
        formats = [
            name
            for name, (_, accept) in Image.OPEN.items()
            if accept is not None and accept(header)
        ]
        if not formats:
            # Plugins without an accept predicate are speculative. Probe a bounded
            # prefix independently so their text readers cannot consume arbitrary
            # assets. This preserves legacy PCD/IM/TGA metadata with ordinary headers.
            stream.seek(0)
            prefix = stream.read(MEDIA_HEADER_BUDGET)
            generic = [name for name, (_, accept) in Image.OPEN.items() if accept is None]
            try:
                with Image.open(io.BytesIO(prefix), formats=generic) as image:
                    return (
                        PIL_MIME.get(image.format or "", "application/octet-stream"),
                        image.width,
                        image.height,
                    )
            except (UnidentifiedImageError, OSError):
                return (
                    "application/json"
                    if header[:1] in (b"{", b"[")
                    else "application/octet-stream",
                    None,
                    None,
                )
    try:
        with Image.open(_HeaderReader(stream), formats=formats) as image:
            return (
                PIL_MIME.get(image.format or "", "application/octet-stream"),
                image.width,
                image.height,
            )
    except (UnidentifiedImageError, OSError):
        if size > MEDIA_HEADER_BUDGET and formats:
            # A permissive accept predicate (for example CUR on a TGA header)
            # may match and then reject. Preserve the legacy generic fallback.
            stream.seek(0)
            prefix = stream.read(MEDIA_HEADER_BUDGET)
            generic = [name for name, (_, accept) in Image.OPEN.items() if accept is None]
            try:
                with Image.open(io.BytesIO(prefix), formats=generic) as image:
                    return (
                        PIL_MIME.get(image.format or "", "application/octet-stream"),
                        image.width,
                        image.height,
                    )
            except (UnidentifiedImageError, OSError):
                pass
        return (
            ("application/json" if header[:1] in (b"{", b"[") else "application/octet-stream"),
            None,
            None,
        )


def sniff(data: bytes) -> tuple[str, int | None, int | None]:
    return _sniff_file(io.BytesIO(data))


class AssetStore:
    def __init__(self, root: str | Path, store: SQLiteStore):
        self.root = Path(root)
        self.store = store
        self.root.mkdir(parents=True, exist_ok=True)
        self._lock = threading.Lock()
        self.retained_results = lambda: set()
        self.retained_guard = nullcontext
        with self.store.lock:
            self._recover_gc()

    def _recover_gc(self) -> None:
        """Finish or undo a byte deletion interrupted between file and SQLite commits."""
        regular_path_metadata(self.root, directory=True)
        registered = self.store.asset_ids()
        for backup in self.root.glob("[0-9a-f][0-9a-f]/.gc-*"):
            match = re.fullmatch(r"\.gc-([0-9a-f]{64})\.([a-z]+)(\.publishing)?", backup.name)
            if not match:
                continue
            regular_path_metadata(backup.parent, directory=True)
            metadata = regular_path_metadata(backup, directory=False)
            if metadata.st_nlink != 1:
                raise ValueError("GC recovery file must not be a hard link")
            asset_id = match[1]
            if match[3] or asset_id not in registered:
                backup.unlink()
                continue
            asset = self.manifest(self.store.get_asset(asset_id))
            target = self._safe_path(asset)
            if backup.name != ".gc-" + target.name:
                raise ValueError("GC recovery file does not match its asset manifest")
            if target.exists():
                backup.unlink()
            else:
                with backup.open("rb") as stream:
                    if hashlib.file_digest(stream, "sha256").hexdigest() != asset_id:
                        raise ValueError("GC recovery file checksum mismatch")
                os.replace(backup, target)
            _sync_directory(target.parent)

    def path(self, asset: Asset | str) -> Path:
        if isinstance(asset, str):
            asset = self.store.get_asset(asset)
        return self.root / asset.id[:2] / f"{asset.id}.{MIME_EXT.get(asset.mime, 'bin')}"

    @staticmethod
    def describe(data: bytes, source: str = "", filename: str = "") -> Asset:
        """Compute a publication manifest without writing bytes or metadata."""
        digest = hashlib.sha256(data).hexdigest()
        mime, width, height = sniff(data)
        return Asset(
            id=digest,
            mime=mime,
            size=len(data),
            width=width,
            height=height,
            source=source,
            filename=filename[:200],
        )

    @staticmethod
    def manifest(raw) -> Asset:
        asset = Asset.model_validate(raw)
        if (
            not re.fullmatch(r"[0-9a-f]{64}", asset.id)
            or asset.mime not in MIME_EXT
            or asset.size < 0
        ):
            raise ValueError("invalid result artifact manifest")
        return asset

    def _safe_path(self, asset: Asset) -> Path:
        target = self.path(asset)
        regular_path_metadata(self.root, directory=True)
        metadata = regular_path_metadata(target, directory=False, missing=True)
        if metadata and metadata.st_nlink != 1:
            raise ValueError("result artifact file must not be a hard link")
        return target

    def _verify(self, asset: Asset, *, decode=True) -> bool:
        target = self._safe_path(asset)
        if not target.exists():
            staging = target.with_name(f".{target.name}.publishing")
            metadata = regular_path_metadata(staging, directory=False, missing=True)
            if metadata and metadata.st_nlink != 1:
                raise ValueError("result staging file must not be a hard link")
            if not staging.exists() or not self._matches(staging, asset, decode=decode):
                return False
            os.replace(staging, target)
            _sync_directory(target.parent)
        if not self._matches(target, asset, decode=decode):
            raise ValueError("result artifact hash or size does not match its manifest")
        return True

    @staticmethod
    def _matches(target: Path, asset: Asset, *, decode=True) -> bool:
        digest = hashlib.sha256()
        size = 0
        with target.open("rb") as source:
            while chunk := source.read(1024 * 1024):
                size += len(chunk)
                digest.update(chunk)
        if size != asset.size or digest.hexdigest() != asset.id:
            return False
        if not decode:
            with target.open("rb") as source:
                actual = _sniff_file(source)
            if actual != (asset.mime, asset.width, asset.height):
                raise ValueError("result artifact media metadata does not match its bytes")
            return True
        try:
            with Image.open(target) as image:
                if decode:
                    if image.width * image.height > (Image.MAX_IMAGE_PIXELS or 89_478_485):
                        raise ValueError("result image exceeds the decoding pixel limit")
                    image.load()
                actual = (
                    PIL_MIME.get(image.format or "", "application/octet-stream"),
                    image.width,
                    image.height,
                )
        except (UnidentifiedImageError, OSError):
            with target.open("rb") as source:
                mime = (
                    "application/json"
                    if source.read(1) in (b"{", b"[")
                    else "application/octet-stream"
                )
            actual = (mime, None, None)
        if actual != (asset.mime, asset.width, asset.height):
            raise ValueError("result artifact media metadata does not match its bytes")
        return True

    def _register(self, asset: Asset) -> Asset:
        saved = self.store.put_asset(asset)
        if any(
            getattr(saved, key) != getattr(asset, key)
            for key in ("mime", "size", "width", "height")
        ):
            raise ValueError("existing result artifact metadata does not match its manifest")
        return saved

    def publish(self, raw, data: bytes, *, validate_image=True) -> Asset:
        """Publish only the bytes described by a previously recorded task intent."""
        asset = self.manifest(raw)
        actual = self.describe(data)
        if any(
            getattr(actual, key) != getattr(asset, key)
            for key in ("id", "mime", "size", "width", "height")
        ):
            raise ValueError("result bytes do not match their publication manifest")
        target = self._safe_path(asset)
        with self.store.lock, self._lock:
            if not self._verify(asset, decode=validate_image):
                self._write(target, data)
            self._verify(asset, decode=validate_image)
            return self._register(asset)

    def restore(self, raw) -> bool:
        """Validate saved local bytes and repair interrupted metadata registration."""
        asset = self.manifest(raw)
        with self.store.lock, self._lock:
            if not self._verify(asset):
                return False
            self._register(asset)
            return True

    def publication_status(self, raw) -> dict:
        asset = self.manifest(raw)
        target = self._safe_path(asset)
        staging = target.with_name(f".{target.name}.publishing")
        regular_path_metadata(staging, directory=False, missing=True)
        saved = target if target.exists() else staging
        return {
            "asset_id": asset.id,
            "location": "published"
            if target.exists()
            else "staging"
            if staging.exists()
            else "missing",
            "saved_bytes": saved.stat().st_size if saved.exists() else 0,
            "expected_bytes": asset.size,
        }

    def put(self, data: bytes, source: str = "", filename: str = "") -> Asset:
        return self.publish(self.describe(data, source, filename), data, validate_image=False)

    def put_file(self, stream, source: str = "", filename: str = "") -> Asset:
        """Publish a seekable binary file without retaining all bytes or decoding pixels.

        The caller owns the file. Hashing, safe staging, verification and registration
        follow the same publication chain as put(); the file must remain immutable.
        """
        stream.seek(0)
        digest, size = hashlib.sha256(), 0
        while chunk := stream.read(1024 * 1024):
            size += len(chunk)
            digest.update(chunk)
        mime, width, height = _sniff_file(stream)
        asset = self.manifest(
            Asset(
                id=digest.hexdigest(),
                mime=mime,
                size=size,
                width=width,
                height=height,
                source=source,
                filename=filename[:200],
            )
        )
        target = self._safe_path(asset)
        with self.store.lock, self._lock:
            if not self._verify(asset, decode=False):
                stream.seek(0)
                self._write(target, stream)
            self._verify(asset, decode=False)
            return self._register(asset)

    @staticmethod
    def _write(target: Path, data) -> None:
        regular_path_metadata(target, directory=False, missing=True)
        target.parent.mkdir(parents=True, exist_ok=True)
        staging = target.with_name(f".{target.name}.publishing")
        regular_path_metadata(staging, directory=False, missing=True)
        flags = os.O_WRONLY | getattr(os, "O_NOFOLLOW", 0)
        try:
            descriptor = os.open(staging, flags | os.O_CREAT | os.O_EXCL, 0o600)
        except FileExistsError:
            descriptor = os.open(staging, flags)
        try:
            opened = os.fstat(descriptor)
            current = regular_path_metadata(staging, directory=False)
            if (
                not stat.S_ISREG(opened.st_mode)
                or opened.st_nlink != 1
                or (opened.st_dev, opened.st_ino) != (current.st_dev, current.st_ino)
            ):
                raise ValueError("result staging file must be a single owned regular file")
            os.ftruncate(descriptor, 0)
            with os.fdopen(descriptor, "wb", closefd=False) as fh:
                if hasattr(data, "read"):
                    while chunk := data.read(1024 * 1024):
                        fh.write(chunk)
                else:
                    fh.write(data)
                fh.flush()
                os.fsync(fh.fileno())
        finally:
            os.close(descriptor)
        _sync_directory(target.parent)
        _sync_directory(target.parent.parent)
        try:
            os.replace(staging, target)
        except PermissionError:
            if not target.exists():
                raise
        _sync_directory(target.parent)
        _sync_directory(target.parent.parent)

    def read(self, asset_id: str) -> bytes:
        path = self.path(asset_id)
        if not path.exists():
            raise NotFound(f"asset file missing: {asset_id}")
        return path.read_bytes()

    def exists(self, asset_id: str) -> bool:
        try:
            return self.path(asset_id).exists()
        except NotFound:
            return False

    def collect_garbage(self, referenced: set[str]) -> list[str]:
        """Remove assets nobody references (after the trash is emptied)."""
        removed = []
        # Reject while only holding the store lock, before acquiring the engine
        # guard: an outer transaction already owns this lock in the caller.
        if self.store.in_transaction:
            raise ValueError("asset garbage collection requires a standalone transaction")
        with self.retained_guard(), self.store.lock, self._lock:
            if self.store.in_transaction:
                raise ValueError("asset garbage collection requires a standalone transaction")
            self._recover_gc()
            retained = self.retained_results()
            registered = self.store.asset_ids()
            for asset_id in sorted(registered - referenced - retained):
                asset = self.manifest(self.store.get_asset(asset_id))
                target = self._safe_path(asset)
                backup = target.with_name(".gc-" + target.name)
                staging = backup.with_suffix(backup.suffix + ".publishing")
                if target.exists():
                    regular_path_metadata(staging, directory=False, missing=True)
                    shutil.copyfile(target, staging)
                    with staging.open("r+b") as stream:
                        os.fsync(stream.fileno())
                    os.replace(staging, backup)
                    _sync_directory(target.parent)
                try:
                    target.unlink(missing_ok=True)
                    self.store.forget_asset(asset_id)
                except BaseException:
                    if backup.exists():
                        os.replace(backup, target)
                        _sync_directory(target.parent)
                    raise
                backup.unlink(missing_ok=True)
                _sync_directory(target.parent)
                removed.append(asset_id)
            # Failed writes can leave files before metadata registration. Only an explicit
            # GC may remove these, after the last journal owner has been deleted. The same
            # lock excludes publish/restore while ownership and metadata are checked.
            protected = registered | referenced | retained
            regular_path_metadata(self.root, directory=True)
            extensions = "|".join(sorted(set(MIME_EXT.values())))
            pattern = re.compile(
                rf"(?:([0-9a-f]{{64}})\.({extensions})|\.([0-9a-f]{{64}})\.({extensions})\.publishing)"
            )
            for directory in sorted(self.root.iterdir()):
                if not re.fullmatch(r"[0-9a-f]{2}", directory.name):
                    continue
                regular_path_metadata(directory, directory=True)
                for staging in sorted(directory.iterdir()):
                    match = pattern.fullmatch(staging.name)
                    if not match:
                        continue
                    asset_id = match[1] or match[3]
                    if asset_id[:2] != directory.name or asset_id in protected:
                        continue
                    metadata = regular_path_metadata(staging, directory=False)
                    if metadata.st_nlink != 1:
                        raise ValueError("result staging file must not be a hard link")
                    staging.unlink()
                    if asset_id not in removed:
                        removed.append(asset_id)
        return removed


def _sync_directory(directory: Path) -> bool:
    """Persist renames where supported; Windows has no directory fsync here."""
    if os.name == "nt":
        return False
    descriptor = os.open(directory, os.O_RDONLY | getattr(os, "O_DIRECTORY", 0))
    try:
        try:
            os.fsync(descriptor)
        except OSError as exc:
            if exc.errno not in (errno.EINVAL, errno.ENOTSUP, errno.EBADF):
                raise
            return False
    finally:
        os.close(descriptor)
    return True
