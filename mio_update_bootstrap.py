"""Stable, standard-library-only release installation and crash recovery host.

This file and start.bat/start.sh are installation infrastructure, not application
payload. They survive application upgrades and downgrades. Journal schema 1 is
owned by this host; recovery restores local backups and never executes a package.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import shutil
import signal
import stat
import subprocess
import sys
import tempfile
import threading
import time
import uuid
import zipfile
from contextlib import contextmanager
from pathlib import Path, PurePosixPath, PureWindowsPath

PRESERVE = {
    "data",
    "server/data",
    ".git",
    ".venv",
    "releases",
    ".mio-update",
    "mio_update_bootstrap.py",
    "start.bat",
    "start.sh",
}
_owners: dict[str, tuple[int, int, object]] = {}
_idle_owners: dict[str, tuple[int, int, object]] = {}
_owners_guard = threading.Lock()
_serving: dict[str, object] = {}
PROGRAM_ENTRIES = {"web", "clients", "extensions", "themes", "README.md", "LICENSE"}
SERVER_ENTRIES = {
    "mio_server",
    "bootstrap.py",
    "requirements.txt",
    "requirements-dev.txt",
    "pyproject.toml",
    "fixtures",
}


class InstallError(ValueError):
    pass


class RecoveryError(InstallError):
    pass


class BusyError(RecoveryError):
    pass


class DependencyUncertainError(RecoveryError):
    pass


def _dependency_record(root):
    return _plain(root / ".mio-update/dependency-active.json", root)


def _assert_dependencies_idle(root):
    if _dependency_record(root).exists():
        raise DependencyUncertainError("上次依赖安装尚未确认结束，已停止启动并保留恢复记录")


def _finish_dependencies(root, expected):
    path = _dependency_record(root)
    try:
        record = json.loads(path.read_text("utf-8"))
    except FileNotFoundError:
        return  # The guardian may have completed while its host was exiting.
    if record != expected:
        raise DependencyUncertainError("依赖安装记录不匹配，已保留恢复记录")
    path.unlink()
    _sync(path.parent)


def _linked(path: Path) -> bool:
    try:
        return path.is_symlink() or bool(
            getattr(path.lstat(), "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT
        )
    except FileNotFoundError:
        return False


def _workspace(data: Path) -> Path:
    if not data.is_absolute() or any(_linked(p) for p in (data, *data.parents)):
        raise RecoveryError("工作区路径不能包含链接或相对路径")
    # Check the supplied path for links before canonicalizing it. Root and program
    # entries already use resolved paths; compare the workspace in the same form
    # so Windows 8.3 names and '..' cannot hide an overlapping program directory.
    return data.resolve()


def _path_identity(path: Path):
    resolved = path.resolve()
    if os.name != "nt":
        return resolved
    name = str(resolved)
    if name[:8].lower() == "\\\\?\\unc\\":
        name = "\\\\" + name[8:]
    elif re.match(r"^\\\\\?\\[a-z]:\\", name, re.IGNORECASE):
        name = name[4:]
    elif name.startswith(("\\\\?\\", "\\\\.\\")):
        raise RecoveryError("更新路径不支持设备命名空间")
    # Identity only: keep the original extended path for all filesystem I/O so
    # genuine long paths remain supported. WindowsPath compares case-insensitively.
    return PureWindowsPath(name)


def workspace_updates(data: Path) -> Path:
    data = _workspace(Path(data).absolute())
    updates = _plain(data / "updates", data)
    if updates.exists():
        for child in updates.iterdir():
            _plain(child, data)
    return updates


def _plain(path: Path, root: Path) -> Path:
    """Reject links/reparse points and paths escaping their recorded owner."""
    if not path.is_relative_to(root):
        raise RecoveryError("更新路径超出安装目录")
    for part in (path, *path.parents):
        if _linked(part):
            raise RecoveryError("更新路径不能包含链接")
        if part == root:
            break
    if not _path_identity(path).is_relative_to(_path_identity(root)):
        raise RecoveryError("更新路径归属不正确")
    return path


def _lease_stream(path: Path, *, readonly=False, shared=False):
    if os.name == "nt":
        import ctypes
        import msvcrt
        from ctypes import wintypes

        kernel = ctypes.WinDLL("kernel32", use_last_error=True)
        kernel.CreateFileW.argtypes = [
            wintypes.LPCWSTR,
            wintypes.DWORD,
            wintypes.DWORD,
            ctypes.c_void_p,
            wintypes.DWORD,
            wintypes.DWORD,
            wintypes.HANDLE,
        ]
        kernel.CreateFileW.restype = wintypes.HANDLE
        kernel.CloseHandle.argtypes = [wintypes.HANDLE]
        # Share denial belongs to the open handle, including inherited copies. A
        # process-owned byte lock would disappear while its bootstrap still ran.
        handle = kernel.CreateFileW(
            str(path),
            0x80000000 if readonly else 0xC0000000,
            1 if shared else 0,
            None,
            3 if readonly else 4,
            0x80,
            None,
        )
        if handle == wintypes.HANDLE(-1).value:
            raise ctypes.WinError(ctypes.get_last_error())
        try:
            fd = msvcrt.open_osfhandle(
                handle, (os.O_RDONLY if readonly else os.O_RDWR) | os.O_BINARY
            )
        except BaseException:
            kernel.CloseHandle(handle)
            raise
        try:
            return os.fdopen(fd, "rb" if readonly else "r+b")
        except BaseException:
            os.close(fd)
            raise
    import fcntl

    stream = path.open("rb" if readonly else "a+b")
    try:
        fcntl.flock(
            stream.fileno(),
            (fcntl.LOCK_SH if shared else fcntl.LOCK_EX) | fcntl.LOCK_NB,
        )
    except BaseException:
        stream.close()
        raise
    return stream


@contextmanager
def installation_lease(root: Path):
    root = Path(root).resolve()
    key, owner = os.path.normcase(str(_path_identity(root))), threading.get_ident()
    with _owners_guard:
        previous = _owners.get(key)
        if previous:
            if previous[0] != owner:
                raise BusyError("已有更新操作正在进行")
            _owners[key] = (owner, previous[1] + 1, previous[2])
        else:
            directory = _plain(root / ".mio-update", root)
            directory.mkdir(exist_ok=True)
            path = _plain(directory / "lock", root)
            try:
                stream = _lease_stream(path)
            except OSError:
                raise BusyError("已有更新操作正在进行") from None
            _owners[key] = (owner, 1, stream)
    try:
        _assert_dependencies_idle(root)
        yield
    finally:
        with _owners_guard:
            _, depth, stream = _owners[key]
            if depth > 1:
                _owners[key] = (owner, depth - 1, stream)
            else:
                # Closing releases the OS lease even on abrupt process exit. Never unlink
                # the lock: a waiter may still hold its inode/Windows file handle.
                stream.close()
                del _owners[key]


def runtime_lease(root: Path):
    """Register one live application before it initializes mutable services."""
    try:
        # Both launchers are preserved installation infrastructure. On Windows,
        # lock the POSIX launcher so another Python host can still load and report
        # BusyError; denying reads on its own source would fail before startup.
        root = Path(root).resolve()
        stream = _lease_stream(root / "start.sh", readonly=True, shared=True)
    except OSError as exc:
        raise BusyError("安装目录正在切换，暂时无法启动服务") from exc
    try:
        _assert_dependencies_idle(root)
        return stream
    except BaseException:
        stream.close()
        raise


def serving(root: Path) -> bool:
    """Only the stable host's live lease permits an entry point to import the app."""
    lease = _serving.get(os.path.normcase(str(Path(root).resolve())))
    return lease is not None and not lease.closed


def serve(root: Path, argv: list[str]) -> int:
    import runpy

    key = os.path.normcase(str(Path(root).resolve()))
    with runtime_lease(root) as lease:
        _serving[key] = lease
        try:
            sys.path.insert(0, str(root / "server"))
            arguments = sys.argv
            try:
                sys.argv = ["mio_server", *argv]
                runpy.run_module("mio_server", run_name="__main__")
            finally:
                sys.argv = arguments
        finally:
            _serving.pop(key, None)
    return 0


@contextmanager
def _runtime_exclusive(root: Path):
    key, owner = os.path.normcase(str(_path_identity(root))), threading.get_ident()
    with _owners_guard:
        previous = _idle_owners.get(key)
        if previous:
            if previous[0] != owner:
                raise BusyError("已有更新操作正在进行")
            _idle_owners[key] = (owner, previous[1] + 1, previous[2])
        else:
            try:
                stream = _lease_stream(root / "start.sh", readonly=True)
            except OSError:
                raise BusyError("程序仍在运行，请关闭所有 Mio 服务后再安装更新") from None
            _idle_owners[key] = (owner, 1, stream)
    try:
        yield
    finally:
        with _owners_guard:
            _, depth, stream = _idle_owners[key]
            if depth > 1:
                _idle_owners[key] = (owner, depth - 1, stream)
            else:
                stream.close()
                del _idle_owners[key]


def _sync(directory: Path) -> None:
    if os.name != "nt":
        fd = os.open(directory, os.O_RDONLY)
        try:
            os.fsync(fd)
        finally:
            os.close(fd)


def atomic_json(path: Path, value: dict) -> None:
    fd, name = tempfile.mkstemp(prefix="write-", dir=path.parent)
    temporary = Path(name)
    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as stream:
            json.dump(value, stream, ensure_ascii=False, sort_keys=True)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temporary, path)
        _sync(path.parent)
    finally:
        temporary.unlink(missing_ok=True)


def _move(source: Path, target: Path) -> None:
    target.parent.mkdir(parents=True, exist_ok=True)
    source.replace(target)
    _sync(source.parent)
    _sync(target.parent)


def _remove(path: Path) -> None:
    if path.is_dir() and not path.is_symlink():
        shutil.rmtree(path)
    else:
        path.unlink(missing_ok=True)


def sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for block in iter(lambda: stream.read(1 << 20), b""):
            digest.update(block)
    return digest.hexdigest()


def _entry(rel: str) -> bool:
    if not isinstance(rel, str):
        return False
    parts = PurePosixPath(rel).parts
    return (
        "\\" not in rel
        and ":" not in rel
        and all(p not in {".", ".."} for p in parts)
        and not rel.startswith("/")
        and rel not in PRESERVE
        and (
            len(parts) == 1
            and parts[0] in PROGRAM_ENTRIES
            or len(parts) == 2
            and parts[0] == "server"
            and parts[1] in SERVER_ENTRIES
        )
    )


def entries(source: Path) -> list[str]:
    result = []
    for item in sorted(source.iterdir()):
        if item.name == "server" and item.is_dir():
            result.extend(f"server/{c.name}" for c in sorted(item.iterdir()) if c.name != "data")
        elif item.name not in PRESERVE:
            result.append(item.name)
    if any(not _entry(rel) for rel in result):
        raise InstallError("更新包包含不支持的程序路径")
    return result


def safe_extract(archive: Path, destination: Path) -> None:
    destination.mkdir(parents=True)
    with zipfile.ZipFile(archive) as zf:
        for info in zf.infolist():
            name = PurePosixPath(info.filename.replace("\\", "/"))
            if name.is_absolute() or ".." in name.parts or ":" in str(name):
                raise InstallError("更新包包含越界路径")
            if (info.external_attr >> 16) & 0o170000 == 0o120000:
                raise InstallError("更新包包含符号链接")
        zf.extractall(destination)


def package_root(staged: Path) -> Path:
    for candidate in [staged, *[p for p in staged.iterdir() if p.is_dir()]]:
        if (candidate / "server/mio_server/__init__.py").is_file():
            return candidate
    raise InstallError("更新包里没有找到 server/mio_server")


def _journal(root: Path) -> tuple[Path, dict] | None:
    path = _plain(root / ".mio-update/journal.json", root)
    if not path.exists():
        return None
    try:
        value = json.loads(path.read_text("utf-8"))
        valid = (
            value["schema"] == 1
            and Path(value["root"]).is_absolute()
            and _path_identity(Path(value["root"])) == _path_identity(root)
            and re.fullmatch(r"tx-[a-f0-9]{32}", value["transaction"])
            and value["phase"] in {"installing", "committed"}
            and isinstance(value["entries"], list)
            and type(value["started"]) is int
            and 0 <= value["started"] <= len(value["entries"])
            and Path(value["data"]).is_absolute()
            and re.fullmatch(r"[a-f0-9]{64}", value["pending_sha256"])
        )
        if not valid:
            raise ValueError("invalid journal")
        seen = set()
        for item in value["entries"]:
            rel = item["path"]
            if not _entry(rel) or rel in seen or type(item["existed"]) is not bool:
                raise ValueError("invalid entry")
            seen.add(rel)
            _plain(root / rel, root)
            data = _workspace(Path(value["data"]))
            if _path_identity(data).is_relative_to(_path_identity(root / rel)):
                raise ValueError("workspace overlaps program")
        transaction = _plain(root / ".mio-update" / value["transaction"], root)
        for item in value["entries"]:
            _plain(transaction / "backup" / item["path"], root)
        return path, value
    except (OSError, KeyError, TypeError, ValueError) as exc:
        raise RecoveryError("安装恢复日志无效，已停止启动并保留恢复文件") from exc


def _recover(root: Path) -> bool:
    """Idempotently restore a whole old app, or finalize a committed whole new app."""
    root = Path(root).resolve()
    _assert_dependencies_idle(root)
    # An ordinary start without an unfinished transaction must not write to the root.
    if _journal(root) is None:
        return False
    with installation_lease(root), _runtime_exclusive(root):
        record = _journal(root)
        if record is None:
            return False
        path, value = record
        transaction = root / ".mio-update" / value["transaction"]
        if value["phase"] == "installing":
            for item in reversed(value["entries"][: value["started"]]):
                target = _plain(root / item["path"], root)
                backup = _plain(transaction / "backup" / item["path"], root)
                if backup.exists():
                    _remove(target)
                    _move(backup, target)
                elif not item["existed"]:
                    _remove(target)
                # An existing entry with no backup was never moved, or has already
                # been restored before a second crash. Keep it in either case.
        else:
            updates = workspace_updates(Path(value["data"]))
            pending = updates / "pending.json"
            if pending.is_file() and sha256(pending) == value["pending_sha256"]:
                pending.unlink()
                shutil.rmtree(updates / "staged", ignore_errors=True)
        path.unlink()
        _sync(path.parent)
        shutil.rmtree(transaction / "verified", ignore_errors=True)
        return value["phase"] == "installing"


def recover(root: Path) -> bool:
    try:
        return _recover(root)
    except RecoveryError:
        raise
    except Exception as exc:
        raise RecoveryError("更新恢复未完成，已停止启动并保留恢复文件") from exc


def apply_pending(root: Path, data: Path, verify, validate=None) -> dict | None:
    root = Path(root).resolve()
    with installation_lease(root):
        recover(root)
        if not (workspace_updates(Path(data).absolute()) / "pending.json").is_file():
            return None
        with _runtime_exclusive(root):
            return _apply_pending(root, data, verify, validate)


def _apply_pending(root: Path, data: Path, verify, validate=None) -> dict | None:
    root, data = Path(root).resolve(), _workspace(Path(data).absolute())
    with installation_lease(root):
        recover(root)
        updates = workspace_updates(data)
        path = updates / "pending.json"
        if not path.is_file():
            return None
        if (root / ".git").exists():
            raise InstallError("这是 git 开发目录，拒绝覆盖；已保留待安装的更新")
        raw = path.read_bytes()
        pending = json.loads(raw)
        manifest = verify(json.dumps(pending.get("manifest", {})).encode())
        if manifest.version != pending["version"]:
            raise InstallError("待安装版本与签名清单不一致")
        archive = updates / manifest.package.name
        if (
            not archive.is_file()
            or archive.stat().st_size != manifest.package.size
            or sha256(archive) != manifest.package.sha256
        ):
            raise InstallError("待安装包校验失败，未改动当前版本")
        transaction = root / ".mio-update" / f"tx-{uuid.uuid4().hex}"
        verified = transaction / "verified"
        safe_extract(archive, verified)
        source = package_root(verified)
        items = []
        for rel in entries(source):
            target = _plain(root / rel, root)
            if _path_identity(data).is_relative_to(_path_identity(target)):
                raise InstallError("工作区不能位于待替换的程序目录中")
            items.append({"path": rel, "existed": target.exists()})
        value = {
            "schema": 1,
            "root": str(root),
            "data": str(data),
            "transaction": transaction.name,
            "phase": "installing",
            "started": 0,
            "entries": items,
            "pending_sha256": hashlib.sha256(raw).hexdigest(),
        }
        journal = root / ".mio-update/journal.json"
        atomic_json(journal, value)
        dependencies_started = False
        try:
            for index, item in enumerate(items):
                value["started"] = index + 1
                atomic_json(journal, value)
                rel = item["path"]
                target = root / rel
                if item["existed"]:
                    _move(target, transaction / "backup" / rel)
                _move(source / rel, target)
            if validate:
                # Invalidate before pip can mutate the shared environment. A killed
                # installer must not leave an old matching stamp after file rollback.
                (root / ".venv/.mio-requirements").unlink(missing_ok=True)
                dependencies_started = True
                validate()
            value["phase"] = "committed"
            atomic_json(journal, value)
        except DependencyUncertainError:
            raise  # Do not roll files back while an installation writer may survive.
        except Exception as failure:
            record = _journal(root)
            if record is not None and record[1]["phase"] == "committed":
                # The commit rename happened, but its durability check failed. Keep
                # the validated whole new program and journal; never release startup
                # until a subsequent recovery has completed the committed cleanup.
                raise RecoveryError("更新提交尚未完成，请重新启动以完成恢复") from failure
            try:
                recover(root)
                if dependencies_started:
                    validate()
            except Exception as exc:
                raise RecoveryError("已保留安装恢复文件，请重新启动以恢复原程序和依赖") from exc
            raise
        recover(root)
        return {**pending, "backup": str(transaction / "backup")}


def launch_data(argv: list[str], root: Path) -> Path:
    parser = argparse.ArgumentParser(add_help=False, allow_abbrev=False)
    parser.add_argument("--data", default=os.environ.get("MIO_V3_DATA", "data/runtime/v3"))
    args, _ = parser.parse_known_args(argv)
    path = Path(args.data)
    return (path if path.is_absolute() else root / "server" / path).absolute()


def _windows_install(command, root, env):
    """Assign a suspended installer to a Job before it can create descendants."""
    import ctypes
    from ctypes import wintypes as w

    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    size = ctypes.c_size_t

    class Limits(ctypes.Structure):
        _fields_ = [
            ("process_time", ctypes.c_int64),
            ("job_time", ctypes.c_int64),
            ("flags", w.DWORD),
            ("minimum", size),
            ("maximum", size),
            ("active_limit", w.DWORD),
            ("affinity", size),
            ("priority", w.DWORD),
            ("scheduling", w.DWORD),
        ]

    class ExtendedLimits(ctypes.Structure):
        _fields_ = [
            ("basic", Limits),
            ("io", ctypes.c_uint64 * 6),
            ("process_memory", size),
            ("job_memory", size),
            ("peak_process", size),
            ("peak_job", size),
        ]

    class Accounting(ctypes.Structure):
        _fields_ = [
            ("times", ctypes.c_int64 * 4),
            ("faults", w.DWORD),
            ("total", w.DWORD),
            ("active", w.DWORD),
            ("terminated", w.DWORD),
        ]

    class Startup(ctypes.Structure):
        _fields_ = [
            ("cb", w.DWORD),
            ("reserved", w.LPWSTR),
            ("desktop", w.LPWSTR),
            ("title", w.LPWSTR),
            ("geometry", w.DWORD * 8),
            ("show", w.WORD),
            ("reserved_size", w.WORD),
            ("reserved_bytes", ctypes.POINTER(ctypes.c_byte)),
            ("stdin", w.HANDLE),
            ("stdout", w.HANDLE),
            ("stderr", w.HANDLE),
        ]

    class Process(ctypes.Structure):
        _fields_ = [("process", w.HANDLE), ("thread", w.HANDLE), ("pid", w.DWORD), ("tid", w.DWORD)]

    signatures = {
        "CreateJobObjectW": ([ctypes.c_void_p, w.LPCWSTR], w.HANDLE),
        "SetInformationJobObject": ([w.HANDLE, ctypes.c_int, ctypes.c_void_p, w.DWORD], w.BOOL),
        "QueryInformationJobObject": (
            [w.HANDLE, ctypes.c_int, ctypes.c_void_p, w.DWORD, ctypes.c_void_p],
            w.BOOL,
        ),
        "AssignProcessToJobObject": ([w.HANDLE, w.HANDLE], w.BOOL),
        "TerminateJobObject": ([w.HANDLE, w.UINT], w.BOOL),
        "TerminateProcess": ([w.HANDLE, w.UINT], w.BOOL),
        "ResumeThread": ([w.HANDLE], w.DWORD),
        "WaitForSingleObject": ([w.HANDLE, w.DWORD], w.DWORD),
        "GetExitCodeProcess": ([w.HANDLE, ctypes.POINTER(w.DWORD)], w.BOOL),
        "CloseHandle": ([w.HANDLE], w.BOOL),
        "CreateProcessW": (
            [
                w.LPCWSTR,
                w.LPWSTR,
                ctypes.c_void_p,
                ctypes.c_void_p,
                w.BOOL,
                w.DWORD,
                ctypes.c_void_p,
                w.LPCWSTR,
                ctypes.POINTER(Startup),
                ctypes.POINTER(Process),
            ],
            w.BOOL,
        ),
    }
    for name, (arguments, result) in signatures.items():
        function = getattr(kernel, name)
        function.argtypes, function.restype = arguments, result

    def checked(value):
        if not value:
            raise ctypes.WinError(ctypes.get_last_error())
        return value

    def active(job):
        accounting = Accounting()
        checked(
            kernel.QueryInformationJobObject(
                job, 1, ctypes.byref(accounting), ctypes.sizeof(accounting), None
            )
        )
        return accounting.active

    job = checked(kernel.CreateJobObjectW(None, None))
    process = Process()
    try:
        limits = ExtendedLimits()
        limits.basic.flags = 0x2000  # JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
        checked(kernel.SetInformationJobObject(job, 9, ctypes.byref(limits), ctypes.sizeof(limits)))
        startup = Startup()
        startup.cb = ctypes.sizeof(startup)
        environment = ctypes.create_unicode_buffer(
            "\0".join(
                f"{key}={value}" for key, value in sorted(env.items(), key=lambda p: p[0].upper())
            )
            + "\0\0"
        )
        checked(
            kernel.CreateProcessW(
                command[0],
                ctypes.create_unicode_buffer(subprocess.list2cmdline(command)),
                None,
                None,
                False,
                0x4 | 0x400,
                environment,
                str(root),
                ctypes.byref(startup),
                ctypes.byref(process),
            )
        )
        try:
            checked(kernel.AssignProcessToJobObject(job, process.process))
            if kernel.ResumeThread(process.thread) == 0xFFFFFFFF:
                raise ctypes.WinError(ctypes.get_last_error())
            while True:
                state = kernel.WaitForSingleObject(process.process, 100)
                if state == 0:
                    break
                if state != 258:
                    raise ctypes.WinError(ctypes.get_last_error())
            code = w.DWORD()
            checked(kernel.GetExitCodeProcess(process.process, ctypes.byref(code)))
        finally:
            # Also terminate writers left after a failed or prematurely exited bootstrap.
            checked(kernel.TerminateJobObject(job, 1))
            if kernel.WaitForSingleObject(process.process, 0) == 258:
                if not kernel.TerminateProcess(process.process, 1):
                    # A concurrent natural exit is fine, but an unconfirmed handle
                    # state must keep the active marker rather than being released.
                    if kernel.WaitForSingleObject(process.process, 0) != 0:
                        raise DependencyUncertainError("无法终止安装入口进程，已保留恢复记录")
                if kernel.WaitForSingleObject(process.process, 15000) != 0:
                    raise DependencyUncertainError("安装入口进程未确认退出，已保留恢复记录")
            deadline = time.monotonic() + 15
            while active(job):
                if time.monotonic() >= deadline:
                    raise DependencyUncertainError("安装子进程未确认退出，已保留恢复记录")
                time.sleep(0.01)
        return code.value
    finally:
        for handle in (process.thread, process.process, job):
            if handle:
                kernel.CloseHandle(handle)


def _linux_install(command, root, env):
    """A dedicated single-threaded subreaper retains and reaps orphaned writers."""
    import ctypes

    libc = ctypes.CDLL(None, use_errno=True)
    if libc.prctl(36, 1, 0, 0, 0) != 0:  # PR_SET_CHILD_SUBREAPER
        raise OSError(ctypes.get_errno(), "cannot supervise installation descendants")
    process = subprocess.Popen(command, cwd=root, env=env, start_new_session=True)
    try:
        code = process.wait()
    finally:
        # Never use a reaped PID/PGID as a target. Direct children retain their PIDs
        # until this sole reaper collects them; killed intermediates yield new children.
        deadline = time.monotonic() + 15
        children = Path(f"/proc/{os.getpid()}/task/{os.getpid()}/children")
        while True:
            for child in children.read_text("ascii").split():
                try:
                    os.kill(int(child), signal.SIGKILL)
                except ProcessLookupError:
                    pass
            try:
                pid, status = os.waitpid(-1, os.WNOHANG)
            except ChildProcessError:
                break  # ECHILD, including descendants adopted since the preceding pass.
            if pid == process.pid:
                process.returncode = os.waitstatus_to_exitcode(status)
            if time.monotonic() >= deadline:
                raise DependencyUncertainError("安装子进程未确认退出，已保留恢复记录")
            if pid == 0:
                time.sleep(0.01)
    return code


def _mac_install(command, root, env):
    """Drain the ordinary pip process group while its unreaped leader pins the id.

    macOS has no subreaper. libproc proves the dedicated group is empty before
    release; deliberately detached installers are outside this synchronous contract.
    """
    import ctypes

    libc = ctypes.CDLL(None, use_errno=True)
    libproc = ctypes.CDLL("/usr/lib/libproc.dylib", use_errno=True)
    libc.waitid.argtypes = [ctypes.c_int, ctypes.c_uint, ctypes.c_void_p, ctypes.c_int]
    libc.waitid.restype = ctypes.c_int
    libproc.proc_listpids.argtypes = [ctypes.c_uint, ctypes.c_uint, ctypes.c_void_p, ctypes.c_int]
    libproc.proc_listpids.restype = ctypes.c_int
    process = subprocess.Popen(command, cwd=root, env=env, start_new_session=True)
    try:
        # CPython does not expose Darwin waitid. WNOWAIT leaves the leader's PID
        # allocated, so repeated group signals cannot target a reused process group.
        information = (ctypes.c_uint64 * 32)()
        while libc.waitid(1, process.pid, information, 0x4 | 0x20) != 0:
            error = ctypes.get_errno()
            if error != 4:  # EINTR
                raise OSError(error, "cannot observe installer exit")
    finally:
        deadline = time.monotonic() + 15
        while True:
            try:
                os.killpg(process.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            needed = libproc.proc_listpids(2, process.pid, None, 0)  # PROC_PGRP_ONLY
            if needed <= 0:
                raise DependencyUncertainError("无法确认安装进程组状态，已保留恢复记录")
            buffer = (ctypes.c_int * (needed // ctypes.sizeof(ctypes.c_int) + 64))()
            count = libproc.proc_listpids(2, process.pid, buffer, ctypes.sizeof(buffer))
            if count <= 0 or count >= ctypes.sizeof(buffer):
                raise DependencyUncertainError("无法确认完整安装进程组，已保留恢复记录")
            members = buffer[: count // ctypes.sizeof(ctypes.c_int)]
            if all(pid in (0, process.pid) for pid in members):
                break
            if time.monotonic() >= deadline:
                raise DependencyUncertainError("安装进程组尚未退出，已保留恢复记录")
            time.sleep(0.01)
        process.wait()
    return process.returncode


def _dependency_guardian(root, attempt, kind):
    record = _dependency_record(root)
    try:
        value = json.loads(record.read_text("utf-8"))
    except (FileNotFoundError, json.JSONDecodeError) as exc:
        raise DependencyUncertainError("缺少有效的依赖安装记录，已停止安装") from exc
    authorization = value.get("authorization") if isinstance(value, dict) else None
    if (
        not isinstance(authorization, str)
        or len(authorization) != 64
        or value
        != {
            "schema": 2,
            "attempt": attempt,
            "root": str(root),
            "kind": kind,
            "authorization": authorization,
        }
    ):
        raise DependencyUncertainError("依赖安装记录不匹配，已停止安装")
    # Only the leased parent receives this one-use secret. The public marker and
    # command line cannot authorize another guardian for the same active attempt.
    if sys.stdin.isatty():
        raise DependencyUncertainError("缺少父进程安装授权，已停止安装")
    secret = sys.stdin.buffer.read(33)
    if len(secret) != 32 or hashlib.sha256(secret).hexdigest() != authorization:
        raise DependencyUncertainError("父进程安装授权不匹配，已停止安装")
    if kind == "venv":
        command = [sys.executable, "-m", "venv", str(root / ".venv")]
    elif kind == "bootstrap":
        command = [sys.executable, str(root / "server/bootstrap.py")]
    else:
        raise DependencyUncertainError("未知安装操作")
    if os.name == "nt":
        code = _windows_install(command, root, os.environ)
    elif sys.platform.startswith("linux"):
        code = _linux_install(command, root, os.environ)
    elif sys.platform == "darwin":
        code = _mac_install(command, root, os.environ)
    else:
        raise DependencyUncertainError("当前平台无法确认安装子进程退出，已停止安装")
    _finish_dependencies(root, value)
    return 0 if code == 0 else 1


def _run_installation(root: Path, kind: str, *, build_web: bool = False) -> None:
    root = Path(root).resolve()
    with installation_lease(root), _runtime_exclusive(root):
        attempt = uuid.uuid4().hex
        secret = os.urandom(32)
        atomic_json(
            _dependency_record(root),
            {
                "schema": 2,
                "attempt": attempt,
                "root": str(root),
                "kind": kind,
                "authorization": hashlib.sha256(secret).hexdigest(),
            },
        )
        key = os.path.normcase(str(_path_identity(root)))
        with _owners_guard:
            streams = [_owners[key][2], _idle_owners[key][2]]
        options = {}
        if os.name == "nt":
            import msvcrt

            handles = [msvcrt.get_osfhandle(stream.fileno()) for stream in streams]
            was_inheritable = [os.get_handle_inheritable(handle) for handle in handles]
            for handle in handles:
                os.set_handle_inheritable(handle, True)
            info = subprocess.STARTUPINFO()
            info.lpAttributeList = {"handle_list": handles}
            options["startupinfo"] = info
        else:
            options["pass_fds"] = tuple(stream.fileno() for stream in streams)
        try:
            result = subprocess.run(
                [
                    sys.executable,
                    str(root / "mio_update_bootstrap.py"),
                    "__dependency_guardian",
                    attempt,
                    kind,
                ],
                cwd=root,
                env={
                    **os.environ,
                    **({} if build_web else {"MIO_SKIP_WEB_BUILD": "1"}),
                    "PYTHONUTF8": "1",
                },
                check=False,
                input=secret,
                **options,
            )
        finally:
            if os.name == "nt":
                for handle, inheritable in zip(handles, was_inheritable, strict=True):
                    os.set_handle_inheritable(handle, inheritable)
    if result.returncode:
        _assert_dependencies_idle(root)
        raise RuntimeError("版本依赖安装失败")
    _assert_dependencies_idle(root)


def prepare_dependencies(root: Path, *, build_web: bool = False) -> None:
    _run_installation(root, "bootstrap", build_web=build_web)


def ensure_venv(root: Path) -> None:
    root = Path(root).resolve()
    environment = _plain(root / ".venv", root)
    interpreter = environment / ("Scripts/python.exe" if os.name == "nt" else "bin/python")
    if interpreter.is_file():
        return
    with installation_lease(root), _runtime_exclusive(root):
        if not interpreter.is_file():
            _run_installation(root, "venv")


def main(argv: list[str] | None = None) -> int:
    argv = list(sys.argv[1:] if argv is None else argv)
    root = Path(__file__).resolve().parent
    if len(argv) == 3 and argv[0] == "__dependency_guardian":
        return _dependency_guardian(root, argv[1], argv[2])
    try:
        if argv == ["venv"]:
            ensure_venv(root)
            return 0
        if argv and argv[0] == "serve":
            try:
                return serve(root, argv[1:])
            except Exception as exc:
                raise RecoveryError("服务启动失败，已停止启动") from exc
        if argv == ["bootstrap"]:
            try:
                with installation_lease(root):
                    recover(root)
                    prepare_dependencies(root, build_web=True)
            except Exception as exc:
                raise RecoveryError("依赖准备失败，已停止启动") from exc
            return 0
        if argv == ["recover"]:
            try:
                recover(root)
            except Exception as exc:
                raise RecoveryError("更新恢复未完成，已停止启动并保留恢复文件") from exc
            return 0
        if not argv or argv.pop(0) != "apply":
            raise InstallError("expected recover, bootstrap or apply")
        data = launch_data(argv, root)
        with installation_lease(root):
            recover(root)
            # Lock before importing mutable modules: another installer may have
            # moved the entire package while this launcher was bootstrapping.
            sys.path.insert(0, str(root / "server"))
            from mio_server.update.keys import TRUSTED_KEYS
            from mio_server.update.manifest import verify_manifest

            applied = apply_pending(
                root,
                data,
                lambda raw: verify_manifest(raw, TRUSTED_KEYS),
                lambda: prepare_dependencies(root),
            )
        if applied:
            print(f"[mio] 已更新到 {applied['version']}（旧版本备份在 {applied['backup']}）")
        return 0
    except RecoveryError as exc:
        print(f"[mio] {exc}", file=sys.stderr)
        return 1
    except Exception as exc:
        print(f"[mio] 更新安装失败，继续使用当前版本：{exc}", file=sys.stderr)
        return 0


if __name__ == "__main__":
    sys.modules["mio_update_bootstrap"] = sys.modules[__name__]
    raise SystemExit(main())
