#!/usr/bin/env python3
"""Write a bounded, local health snapshot for the SynchBoard host."""

from __future__ import annotations

import json
import os
import re
import subprocess
import tempfile
from dataclasses import asdict, dataclass
from datetime import UTC, datetime
from pathlib import Path
from typing import Callable
from urllib.error import HTTPError, URLError
from urllib.request import HTTPRedirectHandler, Request, build_opener

try:
    import syslog
except ModuleNotFoundError:  # pragma: no cover - systemd hosts provide syslog.
    syslog = None  # type: ignore[assignment]


STATUS_PATH = Path("/var/lib/synchboard-monitor/status.json")
BACKUP_CONFIG = Path("/etc/synchboard-backup/config.json")
BACKUP_STATUS = Path("/var/lib/synchboard-backup/status.json")
HTTP_TIMEOUT_SECONDS = 5
COMMAND_TIMEOUT_SECONDS = 5
CONTAINERS = (
    "synchboard-postgres",
    "synchboard-activemq",
    "synchboard-backend",
    "synchboard-frontend",
)
FEATURE_FLAGS = (
    "emailVerificationEnabled",
    "passwordResetEnabled",
    "googleLoginEnabled",
)


@dataclass(frozen=True)
class Check:
    ok: bool
    reason: str | None = None


class NoRedirect(HTTPRedirectHandler):
    """Return redirect responses to the caller instead of following them."""

    def redirect_request(self, request, fp, code, msg, headers, new_url):  # type: ignore[no-untyped-def]
        return None


def command(args: list[str]) -> tuple[bool, str]:
    """Run a fixed local command without exposing its output in a failure reason."""
    try:
        completed = subprocess.run(
            args,
            check=False,
            capture_output=True,
            text=True,
            timeout=COMMAND_TIMEOUT_SECONDS,
        )
    except FileNotFoundError:
        return False, "command_not_found"
    except subprocess.TimeoutExpired:
        return False, "command_timeout"

    if completed.returncode != 0:
        return False, f"command_exit_{completed.returncode}"
    return True, completed.stdout


def request_json(url: str) -> tuple[int | None, object | None, str | None]:
    status, payload, error = request_bytes(url)
    if error is not None:
        return status, None, error
    try:
        return status, json.loads(payload), None
    except (TypeError, UnicodeDecodeError, json.JSONDecodeError):
        return status, None, "invalid_json"


def request_bytes(url: str) -> tuple[int | None, bytes | None, str | None]:
    opener = build_opener(NoRedirect())
    request = Request(url, headers={"User-Agent": "synchboard-monitor/1"})
    try:
        with opener.open(request, timeout=HTTP_TIMEOUT_SECONDS) as response:
            status = response.status
            payload = response.read(1_000_000)
    except HTTPError as error:
        return error.code, None, None
    except (TimeoutError, URLError, OSError):
        return None, None, "request_failed"
    return status, payload, None


def check_frontend() -> Check:
    status, _payload, error = request_bytes("https://synchboard.com/")
    if error is not None:
        return Check(False, error)
    if status != 200:
        return Check(False, f"unexpected_http_status_{status}")
    return Check(True)


def check_feature_config() -> Check:
    status, payload, error = request_json("https://synchboard.com/api/config/features")
    if error is not None:
        return Check(False, error)
    if status != 200:
        return Check(False, f"unexpected_http_status_{status}")
    if not isinstance(payload, dict):
        return Check(False, "unexpected_json_shape")
    if not all(isinstance(payload.get(flag), bool) for flag in FEATURE_FLAGS):
        return Check(False, "missing_or_non_boolean_feature_flag")
    return Check(True)


def check_database() -> Check:
    ok, output = command(
        [
            "docker",
            "exec",
            "synchboard-postgres",
            "sh",
            "-c",
            'psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" -tAc "SELECT 1"',
        ]
    )
    if not ok:
        return Check(False, output)
    return Check(output.strip() == "1", None if output.strip() == "1" else "unexpected_query_result")


def check_containers() -> Check:
    ok, output = command(
        [
            "docker",
            "inspect",
            "--format",
            "{{.Name}} {{if .State.Health}}{{.State.Health.Status}}{{else}}missing-healthcheck{{end}}",
            *CONTAINERS,
        ]
    )
    if not ok:
        return Check(False, output)

    states = {
        line.split(maxsplit=1)[0].lstrip("/"): line.split(maxsplit=1)[1]
        for line in output.splitlines()
        if len(line.split(maxsplit=1)) == 2
    }
    unhealthy = [name for name in CONTAINERS if states.get(name) != "healthy"]
    return Check(not unhealthy, None if not unhealthy else "container_not_healthy")


def check_service(name: str) -> Check:
    ok, _output = command(["systemctl", "is-active", "--quiet", name])
    return Check(ok, None if ok else "service_not_active")


def check_cloudflared_connections() -> Check:
    status, payload, error = request_bytes("http://127.0.0.1:20241/metrics")
    if error is not None:
        return Check(False, error)
    if status != 200 or payload is None:
        return Check(False, f"unexpected_http_status_{status}")

    metrics = payload.decode("utf-8", errors="replace")

    values = re.findall(
        r"^cloudflared_tunnel_ha_connections(?:\{[^}]*\})?\s+([0-9]+(?:\.[0-9]+)?)\s*$",
        metrics,
        flags=re.MULTILINE,
    )
    if not values:
        return Check(False, "ha_connections_metric_missing")
    connected = sum(float(value) for value in values) >= 4
    return Check(connected, None if connected else "ha_connections_below_4")


def check_default_route() -> Check:
    ok, output = command(["ip", "route", "show", "default"])
    if not ok:
        return Check(False, output)
    routes = [line for line in output.splitlines() if line.startswith("default ")]
    if not routes:
        return Check(False, "default_route_missing")

    def metric(route: str) -> int:
        match = re.search(r"\bmetric\s+(\d+)\b", route)
        return int(match.group(1)) if match is not None else 0

    primary_route = min(routes, key=metric)
    primary_is_enp2s0 = re.search(r"\bdev\s+enp2s0\b", primary_route) is not None
    return Check(primary_is_enp2s0, None if primary_is_enp2s0 else "default_route_not_enp2s0")


def check_network_manager_disconnects() -> Check:
    ok, output = command(
        [
            "journalctl",
            "-u",
            "NetworkManager",
            "--since=-5 minutes",
            "--no-pager",
            "-o",
            "cat",
            "-n",
            "200",
        ]
    )
    if not ok:
        return Check(False, output)
    disconnected = (
        re.search(
            r"state change:\s+activated\s+->\s+(?:deactivating|unavailable|disconnected)|"
            r"supplicant interface state:\s+completed\s+->\s+disconnected|"
            r"carrier:\s+link disconnected|link is down",
            output,
            flags=re.IGNORECASE,
        )
        is not None
    )
    return Check(not disconnected, "recent_networkmanager_disconnect" if disconnected else None)


def check_backend_health() -> Check:
    ok, output = command([
        "docker", "exec", "synchboard-backend", "curl", "--silent", "--show-error",
        "--max-time", "4", "--write-out", "\n%{http_code}",
        "http://localhost:8080/actuator/health",
    ])
    if not ok:
        return Check(False, output)
    body, _, status = output.rpartition("\n")
    if status != "200":
        return Check(False, "backend_health_not_200")
    try:
        healthy = json.loads(body) == {"status": "UP"}
    except (ValueError, TypeError):
        healthy = False
    return Check(healthy, None if healthy else "backend_health_not_up_or_exposes_details")


def check_backup() -> Check:
    if not BACKUP_CONFIG.exists():
        return Check(True)
    if not check_service("synchboard-backup.timer").ok:
        return Check(False, "backup_timer_not_active")
    try:
        status = json.loads(BACKUP_STATUS.read_text(encoding="utf-8"))
        if status.get("lastSuccess") is not True:
            return Check(False, "last_backup_failed")
        completed = datetime.fromisoformat(status["lastSuccessful"])
        age = (datetime.now(UTC) - completed).total_seconds()
    except (OSError, ValueError, TypeError, KeyError, AttributeError):
        return Check(False, "backup_status_missing_or_invalid")
    if not -300 <= age <= 36 * 3600:
        return Check(False, "backup_not_fresh")
    return Check(True)


def run_checks() -> dict[str, Check]:
    checks: dict[str, Callable[[], Check]] = {
        "frontend": check_frontend,
        "featureConfig": check_feature_config,
        "backendHealth": check_backend_health,
        "database": check_database,
        "containers": check_containers,
        "cloudflared": lambda: check_service("cloudflared"),
        "tailscaled": lambda: check_service("tailscaled"),
        "docker": lambda: check_service("docker"),
        "cloudflaredHaConnections": check_cloudflared_connections,
        "defaultRoute": check_default_route,
        "networkManagerRecentDisconnects": check_network_manager_disconnects,
        "backup": check_backup,
    }
    results: dict[str, Check] = {}
    for name, check in checks.items():
        try:
            results[name] = check()
        except Exception:
            results[name] = Check(False, "unexpected_check_error")
    return results


def read_previous_status() -> dict[str, object] | None:
    try:
        status = json.loads(STATUS_PATH.read_text(encoding="utf-8"))
        return status if isinstance(status, dict) else None
    except (OSError, json.JSONDecodeError):
        return None


def write_status(checks: dict[str, Check]) -> bool:
    healthy = all(check.ok for check in checks.values())
    status = {
        "checkedAt": datetime.now(UTC).isoformat(),
        "healthy": healthy,
        "checks": {name: asdict(check) for name, check in checks.items()},
    }
    STATUS_PATH.parent.mkdir(mode=0o755, parents=True, exist_ok=True)
    descriptor, temporary_path = tempfile.mkstemp(prefix="status.", suffix=".tmp", dir=STATUS_PATH.parent)
    try:
        with os.fdopen(descriptor, "w", encoding="utf-8") as file:
            json.dump(status, file, separators=(",", ":"), sort_keys=True)
            file.write("\n")
            file.flush()
            os.fsync(file.fileno())
        os.chmod(temporary_path, 0o644)
        os.replace(temporary_path, STATUS_PATH)
    finally:
        if os.path.exists(temporary_path):
            os.unlink(temporary_path)
    return healthy


def main() -> int:
    try:
        previous_status = read_previous_status()
        checks = run_checks()
        healthy = write_status(checks)
    except Exception:
        return 1

    if previous_status is not None and syslog is not None:
        previous_checks = previous_status.get("checks")
        if isinstance(previous_checks, dict):
            for name, check in checks.items():
                previous_check = previous_checks.get(name)
                if isinstance(previous_check, dict) and isinstance(previous_check.get("ok"), bool):
                    if previous_check["ok"] != check.ok:
                        level = syslog.LOG_INFO if check.ok else syslog.LOG_WARNING
                        state = "healthy" if check.ok else "unhealthy"
                        syslog.syslog(level, f"synchboard-monitor {name} transitioned to {state}")
    return 0 if healthy else 1


if __name__ == "__main__":
    raise SystemExit(main())
