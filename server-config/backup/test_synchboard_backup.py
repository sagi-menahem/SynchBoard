import importlib.util
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

SPEC = importlib.util.spec_from_file_location("backup", Path(__file__).with_name("synchboard-backup.py"))
assert SPEC and SPEC.loader
backup = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(backup)


class BackupTests(unittest.TestCase):
    def test_retention_only_matches_our_timestamped_archives(self):
        names = [
            "synchboard-backup-20260905T033000Z.tar.gpg",
            "synchboard-backup-20260904T033000Z.tar.gpg",
            "maintenance-snapshot.tar.gpg",
            "synchboard-backup-bad.tar.gpg",
            "synchboard-backup-20260906T033000Z.tar.gpg.pending",
        ]
        self.assertEqual(backup.retained(names, 1), ["synchboard-backup-20260904T033000Z.tar.gpg"])

    def test_remote_must_match_dedicated_folder(self):
        with tempfile.TemporaryDirectory() as directory:
            config = Path(directory) / "rclone.conf"
            with patch.object(backup, "RCLONE_CONFIG", config):
                for folder, expected, allowed in (
                    ("dedicated123", "dedicated123", True),
                    ("different123", "dedicated123", False),
                    ("root", "root", False),
                    ("appDataFolder", "appDataFolder", False),
                ):
                    config.write_text(
                        "[backups]\ntype = drive\nscope = drive.file\nroot_folder_id = " + folder,
                        encoding="utf-8",
                    )
                    with self.subTest(folder=folder):
                        if allowed:
                            backup.validate_rclone_remote("backups:", expected)
                        else:
                            with self.assertRaises(backup.BackupError):
                                backup.validate_rclone_remote("backups:", expected)

    def test_remote_promoted_only_after_archive_validation(self):
        import shutil
        import tarfile

        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            encrypted = root / "encrypted"
            encrypted.write_bytes(b"ciphertext")
            downloaded, extracted = root / "downloaded", root / "extracted"
            remote = "backups:synchboard-backup-20260906T033000Z.tar.gpg"
            for valid_archive in (False, True):
                commands = []

                def fake_run(args, **_kwargs):
                    commands.append(args)
                    if "copyto" in args and args[-2] == remote + ".pending":
                        shutil.copyfile(encrypted, downloaded)
                    if args[0] == "gpg":
                        if valid_archive:
                            with tarfile.open(extracted, "w"):
                                pass
                        else:
                            extracted.write_bytes(b"invalid tar")

                with self.subTest(valid_archive=valid_archive), patch.object(backup, "run", fake_run):
                    if valid_archive:
                        backup.verify_remote(encrypted, remote, downloaded, extracted)
                    else:
                        with self.assertRaises(backup.BackupError):
                            backup.verify_remote(encrypted, remote, downloaded, extracted)
                promotions = [args for args in commands if "moveto" in args]
                self.assertEqual(len(promotions), int(valid_archive))
                self.assertEqual(commands[0][-1], remote + ".pending")
                if valid_archive:
                    self.assertEqual(promotions[0][-2:], [remote + ".pending", remote])

    def test_failed_status_preserves_last_success_without_error_detail(self):
        with tempfile.TemporaryDirectory() as directory:
            original = backup.WORK
            backup.WORK = Path(directory)
            try:
                (backup.WORK / "status.json").write_text(json.dumps({"time": "old", "sha256": "abc"}))
                backup.write_status(False)
                state = json.loads((backup.WORK / "status.json").read_text())
                self.assertFalse(state["lastSuccess"])
                self.assertEqual(state["lastSuccessful"], "old")
                self.assertNotIn("error", state)
            finally:
                backup.WORK = original

    def test_configuration_failure_records_sanitized_failure_status(self):
        with tempfile.TemporaryDirectory() as directory:
            original = backup.WORK
            backup.WORK = Path(directory)
            try:
                with patch.object(backup, "load_config", side_effect=backup.BackupError("bad config")):
                    with self.assertRaises(backup.BackupError):
                        backup.backup()
                state = json.loads((backup.WORK / "status.json").read_text())
                self.assertFalse(state["lastSuccess"])
                self.assertNotIn("error", state)
            finally:
                backup.WORK = original

    def test_failure_before_verification_never_runs_retention(self):
        class FakeFcntl:
            LOCK_EX = 1
            LOCK_NB = 2

            @staticmethod
            def flock(_lock, _flags):
                return None

        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            repo = root / "repo"
            (repo / "backend").mkdir(parents=True)
            (repo / "frontend").mkdir()
            for relative in (".env", "backend/.env", "frontend/.env", "docker-compose.yml", "docker-compose.prod.yml"):
                (repo / relative).write_text("x")
            original = backup.WORK
            backup.WORK = root / "work"
            config = {"repo_dir": str(repo), "postgres_container": "db", "uploads_volume": "uploads",
                      "rclone_remote": "synchboard-backups:", "system_paths": []}
            try:
                with (patch.object(backup, "load_config", return_value=config),
                      patch.object(backup, "fcntl", FakeFcntl),
                      patch.object(backup, "command_dump"), patch.object(backup, "snapshot_uploads"),
                      patch.object(backup, "bundle_repo"), patch.object(backup, "copy_required"),
                      patch.object(backup, "make_archive"), patch.object(backup, "encrypt"),
                      patch.object(backup, "verify_remote", side_effect=backup.BackupError("verify failed")),
                      patch.object(backup, "trim_remote") as remote_trim,
                      patch.object(backup, "trim_local") as local_trim):
                    with self.assertRaises(backup.BackupError):
                        backup.backup()
                remote_trim.assert_not_called()
                local_trim.assert_not_called()
            finally:
                backup.WORK = original


if __name__ == "__main__":
    unittest.main()
