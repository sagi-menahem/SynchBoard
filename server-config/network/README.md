# Server Wi-Fi power saving

Disable NetworkManager's default Wi-Fi power saving on the server. Configuration
files are merged in alphabetical order: `99-wifi-powersave-off.conf` sorted before
`default-wifi-powersave-on.conf`, allowing the latter to restore power saving.
Keep the `zz-server-wifi-powersave-off.conf` filename so this setting takes priority.

## Install and apply

Run from the repository root on the server. Before replacing an existing target,
back it up:

```sh
target=/etc/NetworkManager/conf.d/zz-server-wifi-powersave-off.conf
if sudo test -f "$target"; then
  sudo cp -a "$target" "$target.bak.$(date +%Y%m%d%H%M%S)"
fi
sudo install -Dm644 server-config/network/zz-server-wifi-powersave-off.conf /etc/NetworkManager/conf.d/zz-server-wifi-powersave-off.conf
sudo nmcli general reload conf
sudo iw dev wlp3s0 set power_save off
```

`wlp3s0` is the server's Wi-Fi interface; check `iw dev` before using this runbook
on another machine. The reload applies the configuration defaults, while `iw`
disables power saving immediately on the current connection. Do not reconnect the
Wi-Fi profile or restart NetworkManager over a remote session.

## Verify

```sh
sudo NetworkManager --print-config
iw dev wlp3s0 get power_save
profile=$(nmcli -g GENERAL.CON-UUID device show wlp3s0)
nmcli -g 802-11-wireless.powersave connection show "$profile"
```

Confirm the merged `[connection]` setting is `wifi.powersave=2`, the interface
reports `Power save: off`, and the active profile uses `0` (default) or `2`
(disabled). A profile explicitly set to `3` (enabled) overrides the global
default; resolve that override before treating the setting as persistent.
Avoid sharing full configuration output without checking it for sensitive data.

The live server was verified with merged value `2` and runtime power saving off
after correcting the filename priority. This does not establish power saving as
the cause of historical carrier flaps or prove all downtime is resolved. Hardware,
the network path, and driver behavior remain unresolved investigation areas.
