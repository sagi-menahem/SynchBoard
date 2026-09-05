"""Focused unit tests for monitor HTTP success and redirect handling."""

from __future__ import annotations

import importlib.util
import sys
import unittest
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
