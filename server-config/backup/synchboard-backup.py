#!/usr/bin/env python3
"""Create and verify encrypted SynchBoard backups. Run as root only."""
from __future__ import annotations

import hashlib
import json
import os
import re
import signal
import shutil
import subprocess
import sys
import tarfile
import tempfile
from datetime import UTC, datetime
from pathlib import Path
from typing import Iterable

try:
    import fcntl
except ModuleNotFoundError:  # Windows supports source-level tests but not execution.
    fcntl = None  # type: ignore[assignment]

CONFIG = Path("/etc/synchboard-backup/config.json")
KEY = Path("/etc/synchboard-backup/recovery.key")
RCLONE_CONFIG = Path("/etc/synchboard-backup/rclone.conf")
WORK = Path("/var/lib/synchboard-backup")
NAME_RE = re.compile(r"^synchboard-backup-\d{8}T\d{6}Z\.tar\.gpg$")
TIMEOUT = 900
os.umask(0o077)


class BackupError(RuntimeError):
    pass


def run(args: list[str], *, timeout: int = TIMEOUT, stdin=None, stdout=None) -> subprocess.CompletedProcess[bytes]:
    try:
        return subprocess.run(args, check=True, stdin=stdin if stdin is not None else subprocess.DEVNULL,
                              stdout=stdout if stdout is not None else subprocess.DEVNULL,
                              stderr=subprocess.DEVNULL, timeout=timeout)
    except (OSError, subprocess.SubprocessError, subprocess.TimeoutExpired) as exc:
        raise BackupError("required backup command failed") from exc


def load_config() -> dict[str, object]:
    if os.geteuid() != 0:
        raise BackupError("backup must run as root")
    for path in (CONFIG, KEY, RCLONE_CONFIG):
        if not path.is_file() or path.stat().st_uid != 0 or path.stat().st_mode & 0o077:
            raise BackupError("backup configuration is missing or permissions are unsafe")
    try:
        config = json.loads(CONFIG.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        raise BackupError("backup configuration is invalid") from exc
    required = ("repo_dir", "postgres_container", "uploads_volume", "rclone_remote", "system_paths")
    if not isinstance(config, dict) or any(not config.get(key) for key in required):
        raise BackupError("backup configuration has required fields missing")
    if not isinstance(config["system_paths"], list) or not all(isinstance(p, str) for p in config["system_paths"]):
        raise BackupError("backup configuration has invalid system paths")
    remote = config["rclone_remote"]
    if not isinstance(remote, str) or not remote.endswith(":") or "/" in remote[:-1]:
        raise BackupError("backup remote must be a dedicated rclone remote root")
    expected_folder = config.get("drive_folder_id")
    if (not isinstance(expected_folder, str)
            or not re.fullmatch(r"[A-Za-z0-9_-]{10,}", expected_folder)
            or expected_folder.startswith("REPLACE_")):
        raise BackupError("dedicated Drive folder ID is missing")
    validate_rclone_remote(remote, expected_folder)
    return config


def validate_rclone_remote(remote: str, expected_folder: str) -> None:
    import configparser

    parser = configparser.ConfigParser(interpolation=None)
    try:
        parser.read(RCLONE_CONFIG, encoding="utf-8")
        section = parser[remote[:-1]]
    except (OSError, KeyError, configparser.Error) as exc:
        raise BackupError("backup rclone remote configuration is invalid") from exc
    if (section.get("type") != "drive" or section.get("scope") != "drive.file"
            or section.get("root_folder_id", "").strip() != expected_folder
            or expected_folder in ("root", "appDataFolder")):
        raise BackupError("backup rclone remote is not a restricted Drive folder")


def sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as source:
        for block in iter(lambda: source.read(1024 * 1024), b""):
            digest.update(block)
    return digest.hexdigest()


def copy_required(paths: Iterable[Path], destination: Path) -> None:
    for source in paths:
        if not source.exists():
            raise BackupError("a required backup input is missing")
        target = destination / source.as_posix().lstrip("/")
        target.parent.mkdir(parents=True, exist_ok=True)
        if source.is_file():
            shutil.copy2(source, target)
        elif source.is_dir():
            shutil.copytree(source, target, symlinks=True, dirs_exist_ok=True)
        else:
            raise BackupError("a required backup input is unsupported")


def command_dump(config: dict[str, object], staging: Path) -> None:
    container = str(config["postgres_container"])
    dump = staging / "database.dump"
    globals_dump = staging / "globals.sql"
    shell_dump = 'exec pg_dump -Fc -U "$POSTGRES_USER" -d "$POSTGRES_DB"'
    shell_globals = 'exec pg_dumpall -g -U "$POSTGRES_USER"'
    with dump.open("wb") as output:
        run(["docker", "exec", container, "sh", "-c", shell_dump], stdout=output)
    with globals_dump.open("wb") as output:
        run(["docker", "exec", container, "sh", "-c", shell_globals], stdout=output)
    with dump.open("rb") as source:
        run(["docker", "exec", "-i", container, "pg_restore", "--list"], stdin=source)


def snapshot_uploads(config: dict[str, object], staging: Path) -> None:
    volume = str(config["uploads_volume"])
    result = run(["docker", "volume", "inspect", "--format", "{{.Mountpoint}}", volume],
                 timeout=120, stdout=subprocess.PIPE)
    source = Path(result.stdout.decode("utf-8", "replace").strip())
    if not source.is_dir():
        raise BackupError("uploads volume is missing or inaccessible")
    with tarfile.open(staging / "uploads.tar", "w") as tar:
        tar.add(source, arcname=".", recursive=True)


def bundle_repo(repo: Path, staging: Path) -> None:
    run(["git", "-c", f"safe.directory={repo}", "-C", str(repo), "bundle", "create",
         str(staging / "repository.bundle"), "--all"])


def make_archive(staging: Path, archive: Path) -> None:
    with tarfile.open(archive, "w") as tar:
        for item in staging.iterdir():
            tar.add(item, arcname=item.name, recursive=True)


def encrypt(archive: Path, encrypted: Path) -> None:
    run(["gpg", "--batch", "--yes", "--pinentry-mode", "loopback", "--passphrase-file", str(KEY),
         "--cipher-algo", "AES256", "--symmetric", "--output", str(encrypted), str(archive)])


def verify_remote(encrypted: Path, remote_object: str, downloaded: Path, extracted: Path) -> str:
    pending_object = remote_object + ".pending"
    run(["rclone", "--config", str(RCLONE_CONFIG), "copyto", str(encrypted), pending_object])
    run(["rclone", "--config", str(RCLONE_CONFIG), "copyto", pending_object, str(downloaded)])
    expected = sha256(encrypted)
    if sha256(downloaded) != expected:
        raise BackupError("remote backup verification failed")
    run(["gpg", "--batch", "--yes", "--pinentry-mode", "loopback", "--passphrase-file", str(KEY),
         "--decrypt", "--output", str(extracted), str(downloaded)])
    try:
        with tarfile.open(extracted, "r") as tar:
            tar.getmembers()
    except (tarfile.TarError, OSError) as exc:
        raise BackupError("remote backup archive verification failed") from exc
    run(["rclone", "--config", str(RCLONE_CONFIG), "moveto", pending_object, remote_object])
    return expected


def retained(names: Iterable[str], count: int) -> list[str]:
    return sorted((name for name in names if NAME_RE.fullmatch(name)), reverse=True)[count:]


def trim_remote(remote: str) -> None:
    result = run(["rclone", "--config", str(RCLONE_CONFIG), "lsf", remote], timeout=120,
                 stdout=subprocess.PIPE)
    for name in retained(result.stdout.decode("utf-8", "replace").splitlines(), 30):
        run(["rclone", "--config", str(RCLONE_CONFIG), "deletefile", remote + name], timeout=120)


def trim_local() -> None:
    for name in retained((path.name for path in WORK.glob("synchboard-backup-*.tar.gpg")), 7):
        (WORK / name).unlink(missing_ok=True)


def write_status(success: bool, **details: str) -> None:
    WORK.mkdir(parents=True, exist_ok=True, mode=0o700)
    old: dict[str, object] = {}
    status = WORK / "status.json"
    try:
        loaded = json.loads(status.read_text(encoding="utf-8"))
        old = loaded if isinstance(loaded, dict) else {}
    except (OSError, json.JSONDecodeError):
        pass
    data: dict[str, object] = {"lastSuccess": success, "lastRun": datetime.now(UTC).isoformat()}
    if success:
        data.update(details)
    else:
        data["lastSuccessful"] = old.get("lastSuccessful", old.get("time"))
    temporary = status.with_suffix(".tmp")
    temporary.write_text(json.dumps(data, sort_keys=True) + "\n", encoding="utf-8")
    os.chmod(temporary, 0o600)
    os.replace(temporary, status)


def record_failure() -> None:
    try:
        write_status(False)
    except OSError:
        pass


def interrupted(_signum: int, _frame: object) -> None:
    raise BackupError("backup interrupted")


def backup() -> None:
    lock = None
    encrypted: Path | None = None
    uploaded_verified = False
    try:
        config = load_config()
        if fcntl is None:
            raise BackupError("backup requires a Linux host")
        repo = Path(str(config["repo_dir"])).resolve()
        required = [repo / ".env", repo / "backend" / ".env", repo / "frontend" / ".env",
                    repo / "docker-compose.yml", repo / "docker-compose.prod.yml"]
        required.extend(Path(path) for path in config["system_paths"] if isinstance(path, str))
        if not repo.is_dir():
            raise BackupError("repository directory is missing")
        WORK.mkdir(parents=True, exist_ok=True, mode=0o700)
        lock = (WORK / "backup.lock").open("w")
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError as exc:
            raise BackupError("another backup is already running") from exc
        now = datetime.now(UTC).strftime("%Y%m%dT%H%M%SZ")
        name = f"synchboard-backup-{now}.tar.gpg"
        encrypted = WORK / name
        with tempfile.TemporaryDirectory(prefix="synchboard-backup-", dir=WORK) as temporary:
            staging = Path(temporary) / "staging"
            staging.mkdir(mode=0o700)
            archive = Path(temporary) / "backup.tar"
            downloaded = Path(temporary) / "downloaded.gpg"
            extracted = Path(temporary) / "verified.tar"
            command_dump(config, staging)
            snapshot_uploads(config, staging)
            bundle_repo(repo, staging)
            copy_required(required, staging / "configuration")
            make_archive(staging, archive)
            encrypt(archive, encrypted)
            checksum = verify_remote(encrypted, str(config["rclone_remote"]) + name, downloaded, extracted)
            uploaded_verified = True
        write_status(True, time=datetime.now(UTC).isoformat(), sha256=checksum, remote=name,
                     lastSuccessful=datetime.now(UTC).isoformat())
        trim_remote(str(config["rclone_remote"]))
        trim_local()
    except Exception as exc:
        if encrypted is not None and not uploaded_verified:
            encrypted.unlink(missing_ok=True)
        record_failure()
        if isinstance(exc, BackupError):
            raise
        raise BackupError("backup failed") from exc
    finally:
        if lock is not None:
            lock.close()


def main() -> int:
    signal.signal(signal.SIGTERM, interrupted)
    try:
        backup()
        return 0
    except BackupError:
        print("SynchBoard backup failed; see the service journal.", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
