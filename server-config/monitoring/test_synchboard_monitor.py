"""Focused unit tests for monitor HTTP success and redirect handling."""

from __future__ import annotations

import importlib.util
import sys
import unittest
import json
import tempfile
from datetime import UTC, datetime, timedelta
from pathlib import Path
from unittest.mock import patch
from urllib.error import HTTPError


MODULE_PATH = Path(__file__).with_name("synchboard-monitor.py")
SPEC = importlib.util.spec_from_file_location("synchboard_monitor", MODULE_PATH)
assert SPEC is not None and SPEC.loader is not None
monitor = importlib.util.module_from_spec(SPEC)
sys.modules["synchboard_monitor"] = monitor
SPEC.loader.exec_module(monitor)


class Response:
    status = 200

    def __enter__(self):
        return self

    def __exit__(self, exception_type, exception, traceback):
        return False

    def read(self, _limit: int) -> bytes:
        return b'{"emailVerificationEnabled":true,"passwordResetEnabled":false,"googleLoginEnabled":true}'


class MonitorHttpTests(unittest.TestCase):
    def test_backend_health_requires_exact_200_and_status_only_up(self):
        for response, expected in [
            ('{"status":"UP"}\n200', True),
            ('\n302', False),
            ('{"status":"DOWN"}\n503', False),
            ('{"status":"DOWN"}\n200', False),
            ('{"status":"UP","components":{}}\n200', False),
            ('<html>login</html>\n200', False),
        ]:
            with self.subTest(response=response), patch.object(monitor, "command", return_value=(True, response)):
                self.assertEqual(monitor.check_backend_health().ok, expected)

    def test_configured_backup_requires_fresh_success_and_active_timer(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            config = Path(directory) / "config.json"
            status = Path(directory) / "status.json"
            config.write_text("{}", encoding="utf-8")
            with patch.object(monitor, "BACKUP_CONFIG", config), patch.object(
                monitor, "BACKUP_STATUS", status
            ), patch.object(monitor, "check_service", return_value=monitor.Check(True)) as service:
                self.assertFalse(monitor.check_backup().ok)
                for hours, success, expected in [(1, True, True), (40, True, False), (1, False, False)]:
                    status.write_text(json.dumps({
                        "lastSuccess": success,
                        "lastSuccessful": (datetime.now(UTC) - timedelta(hours=hours)).isoformat(),
                    }), encoding="utf-8")
                    self.assertEqual(monitor.check_backup().ok, expected)
                service.return_value = monitor.Check(False)
                self.assertEqual(monitor.check_backup().reason, "backup_timer_not_active")

    def test_healthy_frontend_and_feature_config(self) -> None:
        with patch.object(monitor, "build_opener") as build_opener:
            build_opener.return_value.open.return_value = Response()
            self.assertTrue(monitor.check_frontend().ok)
            self.assertTrue(monitor.check_feature_config().ok)

    def test_redirect_is_unhealthy(self) -> None:
        redirect = HTTPError("https://synchboard.com/", 301, "Moved", {}, None)
        with patch.object(monitor, "build_opener") as build_opener:
            build_opener.return_value.open.side_effect = redirect
            check = monitor.check_frontend()
        self.assertFalse(check.ok)
        self.assertEqual(check.reason, "unexpected_http_status_301")

    def test_networkmanager_detects_real_disconnect_but_not_startup_state(self) -> None:
        with patch.object(
            monitor,
            "command",
            return_value=(True, "supplicant interface state: completed -> disconnected"),
        ):
            self.assertFalse(monitor.check_network_manager_disconnects().ok)
        with patch.object(
            monitor,
            "command",
            return_value=(True, "device state change: disconnected -> prepare"),
        ):
            self.assertTrue(monitor.check_network_manager_disconnects().ok)


if __name__ == "__main__":
    unittest.main()
