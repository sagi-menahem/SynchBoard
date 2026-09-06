# SynchBoard host monitor

This root-owned systemd monitor writes an atomic JSON snapshot to
`/var/lib/synchboard-monitor/status.json` each minute. It writes to the journal
only when an individual check changes health state.

Install these files from the repository root on the production host, then enable
the timer:

```bash
sudo install -Dm755 server-config/monitoring/synchboard-monitor.py /usr/local/lib/synchboard-monitor/synchboard-monitor.py
sudo install -Dm644 server-config/monitoring/synchboard-monitor.service /etc/systemd/system/synchboard-monitor.service
sudo install -Dm644 server-config/monitoring/synchboard-monitor.timer /etc/systemd/system/synchboard-monitor.timer
sudo systemctl daemon-reload
sudo systemctl enable --now synchboard-monitor.timer
```

The monitor checks the public frontend for an exact HTTP 200 (redirects fail),
the public feature-config JSON shape, backend aggregate health through its container
(exact HTTP 200 and only `{"status":"UP"}`), PostgreSQL through the existing container
environment, the four application containers, Docker, cloudflared, tailscaled,
cloudflared HA connections, the primary `enp2s0` route, and recent
NetworkManager disconnects. It is dependency monitoring, not an authenticated
end-to-end application-flow check.

No external notifications are configured. If the host itself is offline, this
local monitor cannot notify an external target.

When `/etc/synchboard-backup/config.json` exists, monitoring also requires the
backup timer to be active and the last attempt to have succeeded within 36 hours.
A failed attempt or a stale/missing status is unhealthy.
