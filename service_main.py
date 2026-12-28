#!/usr/bin/env python3
"""Desktop-control sidecar used by the Electron app.

Protocol: one JSON object per line on stdin/stdout.
The Electron main process owns the connection token (encrypted at rest with
safeStorage/DPAPI) and the persisted switches. It sends them once in the
`init` command over stdin, so the token never appears in command-line
arguments, environment variables, files, or logs.

Commands: init, start, stop, set_allow_control, set_confirm, set_token,
status, emergency_stop, shutdown.
Events: log, status, confirm_request, emergency_stop.
"""

from __future__ import annotations

import json
import os
import sys
import threading
import time
import uuid

from desktop_link.mcp_server import DesktopMcpServer
from desktop_link.state import ServiceState


class FakeBackend:
    """Only for protocol tests on non-Windows machines."""

    def status(self):
        return {"platform": "fake", "foreground_window": None}

    def list_windows(self, include_untitled=False):
        return [{"handle": 1, "title": "Fake window"}]

    def get_ui_tree(self, **kwargs):
        return {"window": {"title": "Fake window"}, "nodes": []}

    def capture_screen(self, **kwargs):
        return {
            "mime_type": "image/jpeg",
            "data_base64": "/9j/2Q==",
            "capture_rect": {"left": 0, "top": 0, "width": 10, "height": 10},
            "original_size": {"width": 10, "height": 10},
            "returned_size": {"width": 10, "height": 10},
        }

    def focus_window(self, handle=None, title_contains=None):
        return {"handle": handle or 1, "title": title_contains or "Fake window"}

    def click(self, x, y, button="left", double=False):
        return {"clicked": {"x": x, "y": y, "button": button, "double": double}}

    def drag(self, *args):
        return {"dragged": True}

    def scroll(self, *args):
        return {"scrolled": True}

    def type_text(self, text, press_enter=False):
        return {"typed_characters": len(text), "press_enter": press_enter}

    def hotkey(self, keys):
        return {"hotkey": keys}

    def wait(self, seconds=0.8):
        return {"waited_seconds": seconds, "status": self.status()}


class Sidecar:
    def __init__(self) -> None:
        self.port = int(os.environ.get("MUSE_DESKTOP_PORT", "8765"))
        self.state = ServiceState()
        self.state.set_log_callback(self.log)
        self.state.set_confirm_callback(self.confirm)
        if os.environ.get("MUSE_DESKTOP_FAKE_BACKEND") == "1":
            backend = FakeBackend()
        else:
            from desktop_link.windows_backend import WindowsBackend

            backend = WindowsBackend()
        # Token arrives with the init command; until then the server cannot
        # start, so nothing is reachable without the Electron app.
        self.server = DesktopMcpServer(backend, self.state, "", self.port)
        self._initialized = False
        self._stdout_lock = threading.Lock()
        self._confirm_waiters: dict[str, tuple[threading.Event, dict]] = {}
        self._confirm_lock = threading.Lock()
        self._shutdown = threading.Event()
        self._hotkey_was_down = False

    def emit(self, payload: dict) -> None:
        line = json.dumps(payload, ensure_ascii=False, separators=(",", ":"))
        with self._stdout_lock:
            sys.stdout.write(line + "\n")
            sys.stdout.flush()

    def event(self, event: str, **payload) -> None:
        self.emit({"type": "event", "event": event, **payload})

    def log(self, message: str) -> None:
        # Never log the token. Tool logging already redacts typed text.
        self.event("log", message=message)

    def status(self) -> dict:
        snapshot = self.state.snapshot()
        return {
            "running": self.server.running,
            "port": self.server.actual_port,
            "allow_control": snapshot["allow_control"],
            "confirm_each_action": snapshot["confirm_each_action"],
            "emergency_stopped": snapshot["emergency_stopped"],
        }

    def emit_status(self) -> None:
        self.event("status", status=self.status())

    def confirm(self, action: str, arguments: dict) -> bool:
        request_id = str(uuid.uuid4())
        waiter = threading.Event()
        result: dict[str, bool] = {"approved": False}
        with self._confirm_lock:
            self._confirm_waiters[request_id] = (waiter, result)
        self.event(
            "confirm_request",
            id=request_id,
            action=action,
            arguments=arguments,
        )
        waiter.wait(timeout=60)
        with self._confirm_lock:
            self._confirm_waiters.pop(request_id, None)
        return bool(result["approved"])

    def handle_confirm_response(self, message: dict) -> None:
        with self._confirm_lock:
            item = self._confirm_waiters.get(str(message.get("id")))
        if item:
            waiter, result = item
            result["approved"] = bool(message.get("approved"))
            waiter.set()

    def emergency_stop(self) -> None:
        # Immediately revoke control. The read-only service stays up so the
        # panel and status checks keep working; re-enabling the switch in
        # the panel is the only way back.
        self.state.emergency_stop()
        self.log("Emergency stop: desktop control is off.")
        self.event("emergency_stop", status=self.status())
        self.emit_status()

    def handle_command(self, message: dict) -> bool:
        command = message.get("command")
        params = message.get("params") or {}
        request_id = message.get("id")
        try:
            if command == "init":
                token = str(params.get("token") or "")
                if len(token) < 16:
                    raise ValueError("init requires a connection token")
                self.server.set_token(token)
                self.state.set_allow_control(bool(params.get("allow_control")))
                self.state.set_confirm_each_action(
                    bool(params.get("confirm_each_action"))
                )
                self._initialized = True
                result = {"status": self.status()}
            elif command == "start":
                if not self._initialized:
                    raise ValueError("init must be sent before start")
                self.server.start()
                result = {"status": self.status()}
            elif command == "stop":
                self.server.stop()
                result = {"status": self.status()}
            elif command == "set_allow_control":
                self.state.set_allow_control(bool(params.get("value")))
                self.log(
                    "Desktop control enabled."
                    if self.state.allow_control
                    else "Desktop control disabled; read-only."
                )
                result = {"status": self.status()}
            elif command == "set_confirm":
                self.state.set_confirm_each_action(bool(params.get("value")))
                result = {"status": self.status()}
            elif command == "set_token":
                token = str(params.get("token") or "")
                if len(token) < 16:
                    raise ValueError("set_token requires a connection token")
                self.server.set_token(token)
                self.log("Connection token updated.")
                result = {"status": self.status()}
            elif command == "status":
                result = {"status": self.status()}
            elif command == "emergency_stop":
                self.emergency_stop()
                result = {"status": self.status()}
            elif command == "shutdown":
                if self.server.running:
                    self.server.stop()
                result = {"status": self.status()}
                self.emit(
                    {"type": "response", "id": request_id, "ok": True, "result": result}
                )
                self._shutdown.set()
                return False
            else:
                raise ValueError(f"Unknown command: {command}")
            self.emit({"type": "response", "id": request_id, "ok": True, "result": result})
            self.emit_status()
            return True
        except Exception as exc:
            self.emit(
                {"type": "response", "id": request_id, "ok": False, "error": str(exc)}
            )
            self.emit_status()
            return True

    def poll_emergency_hotkey(self) -> None:
        if sys.platform != "win32":
            return
        import ctypes

        user32 = ctypes.windll.user32
        while not self._shutdown.is_set():
            down = all(
                user32.GetAsyncKeyState(key) & 0x8000
                for key in (0x11, 0x12, 0x10, 0x7B)  # Ctrl, Alt, Shift, F12
            )
            if down and not self._hotkey_was_down:
                self.emergency_stop()
            self._hotkey_was_down = bool(down)
            time.sleep(0.12)

    def run(self) -> int:
        threading.Thread(target=self.poll_emergency_hotkey, daemon=True).start()
        self.emit_status()
        for line in sys.stdin:
            line = line.strip()
            if not line:
                continue
            try:
                message = json.loads(line)
            except json.JSONDecodeError:
                self.log("Ignored invalid sidecar message.")
                continue
            if message.get("type") == "confirm_response":
                self.handle_confirm_response(message)
            elif message.get("type") == "command":
                if not self.handle_command(message):
                    break
        self._shutdown.set()
        if self.server.running:
            self.server.stop()
        return 0


def main() -> int:
    if sys.platform != "win32" and os.environ.get("MUSE_DESKTOP_FAKE_BACKEND") != "1":
        print("Muse Multi-Account Desktop service only runs on Windows.", file=sys.stderr)
        return 2
    return Sidecar().run()


if __name__ == "__main__":
    raise SystemExit(main())
