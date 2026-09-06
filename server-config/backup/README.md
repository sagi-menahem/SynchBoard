# SynchBoard server backups

`synchboard-backup.py` creates an online, encrypted daily backup. It deliberately does not pause production: the PostgreSQL dump and uploads-volume snapshot are separate live snapshots, so they are not a single atomic application snapshot.

The archive contains a PostgreSQL custom dump, globals dump, uploads-volume tarball, Git bundle, root/backend/frontend `.env` files, Compose files, and the explicit server paths in the configuration (including the Cloudflare token and service/network profiles). The recovery key and rclone configuration are never included. Encryption uses the existing GPG symmetric AES-256 recovery key before any upload.

## Install

Install `gpg`, `rclone` and Docker on the server; PostgreSQL dump/restore tools run inside the existing PostgreSQL container. Copy this directory's script to `/usr/local/sbin/synchboard-backup`, then install the service and timer in `/etc/systemd/system/`. Create `/etc/synchboard-backup/` with mode `0700`; copy `config.example.json` to `config.json`, and place the existing `recovery.key` and rclone configuration there. All three files must be root-owned and mode `0600`.

Configure rclone remote `synchboard-backups:` as a Google Drive remote restricted to its dedicated Drive folder. Keep its name exactly as shown: the script refuses a remote path so that retention only operates at that folder root.

Set `drive_folder_id` to the verified dedicated folder ID. It must match the
rclone remote's `root_folder_id`; Drive root and the example placeholder are rejected.
Uploads first use a `.pending` suffix. They are renamed to the final backup name
only after download, checksum, decryption and archive validation succeed. Interrupted
uploads may leave encrypted `.pending` files, which never count toward retention.

Set every production system file or directory to preserve in `system_paths`; use the custom systemd directory and the active network-profile directory. Required paths cause a failed backup if missing. Create `/var/lib/synchboard-backup` with mode `0700`. Then run `systemctl daemon-reload` and validate once with `systemctl start synchboard-backup.service`. After success, enable scheduling with `systemctl enable --now synchboard-backup.timer`. The service maintains a private writable GPG home under the backup state directory.

The script uploads `synchboard-backup-YYYYmmddTHHMMSSZ.tar.gpg`, downloads that same object, compares SHA-256, and decrypts/list-checks its tar before considering it successful. On success it retains the 30 newest exact backup names remotely (using rclone `deletefile`, allowing the Drive trash) and seven local encrypted archives. It records sanitized state in `/var/lib/synchboard-backup/status.json` and uses a non-blocking lock to prevent overlap.

Do not place passwords, tokens, or a recovery key in this repository or command-line arguments.

## Isolated restore check

Run `python3 verify-restore.py` as root on the configured server. It downloads the latest successful cloud archive, compares its recorded SHA-256, decrypts it, reads the uploads archive and restores the database into a disposable `postgres:17-alpine` container. The image must already exist locally. This container has no network or published ports, and its anonymous volume is removed afterward. The check never targets the production database. Proof is saved to `/var/lib/synchboard-backup/restore-status.json`. This is a database restore check, not a full application recovery exercise.
