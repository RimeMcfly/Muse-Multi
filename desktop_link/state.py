from __future__ import annotations

import threading
import time
from dataclasses import dataclass, field
from typing import Callable


@dataclass
class ServiceState:
    """Thread-safe switches controlled from the local GUI.

    The Electron app owns persistence of the switches and pushes the saved
    values to the sidecar on startup. Emergency stop always wins.
    """

    allow_control: bool = False
    confirm_each_action: bool = False
    emergency_stopped: bool = False
    started_at: float | None = None
    _lock: threading.RLock = field(default_factory=threading.RLock, repr=False)
    _log_callback: Callable[[str], None] | None = field(default=None, repr=False)
    _confirm_callback: Callable[[str, dict], bool] | None = field(default=None, repr=False)

    def set_log_callback(self, callback: Callable[[str], None] | None) -> None:
        with self._lock:
            self._log_callback = callback

    def set_confirm_callback(self, callback: Callable[[str, dict], bool] | None) -> None:
        with self._lock:
            self._confirm_callback = callback

    def log(self, message: str) -> None:
        callback = self._log_callback
        if callback:
            try:
                callback(message)
            except Exception:
                pass

    def set_allow_control(self, value: bool) -> None:
        with self._lock:
            self.allow_control = bool(value)
            if value:
                self.emergency_stopped = False

    def set_confirm_each_action(self, value: bool) -> None:
        with self._lock:
            self.confirm_each_action = bool(value)

    def emergency_stop(self) -> None:
        with self._lock:
            self.allow_control = False
            self.emergency_stopped = True

    def mark_started(self) -> None:
        with self._lock:
            self.started_at = time.time()
            self.emergency_stopped = False

    def mark_stopped(self) -> None:
        with self._lock:
            self.started_at = None
            self.allow_control = False

    def require_control(self, action: str, arguments: dict) -> None:
        with self._lock:
            if self.emergency_stopped:
                raise PermissionError("Emergency stop is active. Turn Allow control back on in the desktop-control panel.")
            if not self.allow_control:
                raise PermissionError(
                    "Desktop control is disabled. Turn on Allow control in the desktop-control panel first."
                )
            confirm = self.confirm_each_action
            callback = self._confirm_callback
        if confirm:
            if callback is None or not callback(action, arguments):
                raise PermissionError(f"Action '{action}' was not confirmed locally.")

    def snapshot(self) -> dict:
        with self._lock:
            return {
                "allow_control": self.allow_control,
                "confirm_each_action": self.confirm_each_action,
                "emergency_stopped": self.emergency_stopped,
                "started_at": self.started_at,
            }
