#!/usr/bin/env python3
"""Verify the latest cloud backup in a disposable, network-isolated PostgreSQL."""
import importlib.machinery
import importlib.util
import json
import os
import shutil
import subprocess
import tarfile
import tempfile
import time
import uuid
from datetime import UTC, datetime
from pathlib import Path

loader = importlib.machinery.SourceFileLoader("backup", "/usr/local/sbin/synchboard-backup")
spec = importlib.util.spec_from_loader(loader.name, loader)
backup = importlib.util.module_from_spec(spec)
loader.exec_module(backup)


def main():
    config = backup.load_config()
    status = json.loads((backup.WORK / "status.json").read_text())
    if not status.get("lastSuccess") or not backup.NAME_RE.fullmatch(status.get("remote", "")):
        raise backup.BackupError("no verified backup")
    container = "synchboard-restore-check-" + uuid.uuid4().hex[:12]
    os.environ["GNUPGHOME"] = str(backup.WORK / "gnupg")
    with tempfile.TemporaryDirectory(prefix="restore-check-", dir=backup.WORK) as directory:
        root = Path(directory)
        encrypted, archive, dump = root / "backup.gpg", root / "backup.tar", root / "database.dump"
        backup.run(["rclone", "--config", str(backup.RCLONE_CONFIG), "copyto",
                    str(config["rclone_remote"]) + status["remote"], str(encrypted)])
        if backup.sha256(encrypted) != status["sha256"]:
            raise backup.BackupError("checksum mismatch")
        backup.run(["gpg", "--batch", "--yes", "--pinentry-mode", "loopback",
                    "--passphrase-file", str(backup.KEY), "--decrypt", "--output", str(archive), str(encrypted)])
        with tarfile.open(archive) as tar:
            with tar.extractfile("database.dump") as source, dump.open("wb") as output:
                shutil.copyfileobj(source, output)
            with tar.extractfile("uploads.tar") as source, tarfile.open(fileobj=source, mode="r|") as uploads:
                for member in uploads:
                    if member.isfile():
                        with uploads.extractfile(member) as content:
                            while content.read(1024 * 1024):
                                pass
        try:
            backup.run(["docker", "run", "--pull=never", "-d", "--name", container,
                        "--network", "none", "-e", "POSTGRES_HOST_AUTH_METHOD=trust",
                        "postgres:17-alpine"])
            for attempt in range(60):
                try:
                    backup.run(["docker", "exec", container, "pg_isready", "-U", "postgres"], timeout=10)
                    break
                except backup.BackupError:
                    time.sleep(1)
            else:
                raise backup.BackupError("restore database did not start")
            backup.run(["docker", "exec", container, "createdb", "-U", "postgres", "restore_check"])
            with dump.open("rb") as source:
                backup.run(["docker", "exec", "-i", container, "pg_restore", "-U", "postgres",
                            "-d", "restore_check", "--no-owner", "--no-privileges", "--exit-on-error"], stdin=source)
            result = backup.run(["docker", "exec", container, "psql", "-U", "postgres", "-d", "restore_check",
                                 "-Atc", "SELECT count(*) FROM information_schema.tables WHERE table_schema='public'"],
                                stdout=subprocess.PIPE)
            count = int(result.stdout.strip())
            if count < 1:
                raise backup.BackupError("restored database has no tables")
            proof = {"verifiedAt": datetime.now(UTC).isoformat(), "remote": status["remote"],
                     "sha256": status["sha256"], "publicTables": count, "uploadsReadable": True}
            (backup.WORK / "restore-status.json").write_text(json.dumps(proof) + "\n")
            print(json.dumps(proof))
        finally:
            backup.run(["docker", "rm", "-f", "-v", container])


if __name__ == "__main__":
    try:
        main()
    except Exception:
        raise SystemExit("Isolated restore verification failed") from None
