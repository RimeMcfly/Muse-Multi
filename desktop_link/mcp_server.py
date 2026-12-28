from __future__ import annotations

import hmac
import json
import secrets
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any
from urllib.parse import urlsplit

from . import __version__
from .state import ServiceState
from .tools import TOOL_DEFINITIONS, ToolDispatcher


SUPPORTED_PROTOCOLS = {"2025-11-25", "2025-06-18", "2025-03-26"}
DEFAULT_PROTOCOL = "2025-06-18"
MAX_BODY_BYTES = 1024 * 1024


class DesktopMcpServer:
    """Small stateless Streamable HTTP MCP server bound to localhost only."""

    def __init__(
        self,
        backend: Any,
        state: ServiceState,
        token: str,
        port: int = 8765,
    ):
        self.backend = backend
        self.state = state
        self.token = token
        self.port = int(port)
        self.dispatcher = ToolDispatcher(backend, state)
        self._httpd: ThreadingHTTPServer | None = None
        self._thread: threading.Thread | None = None

    @property
    def running(self) -> bool:
        return self._httpd is not None

    @property
    def actual_port(self) -> int:
        if self._httpd:
            return int(self._httpd.server_address[1])
        return self.port

    def set_token(self, token: str) -> None:
        self.token = token

    def start(self) -> None:
        if self._httpd:
            return
        handler = self._handler_class()
        self._httpd = ThreadingHTTPServer(("127.0.0.1", self.port), handler)
        self._httpd.daemon_threads = True
        self._thread = threading.Thread(
            target=self._httpd.serve_forever,
            name="muse-desktop-control-http",
            daemon=True,
        )
        self._thread.start()
        self.state.mark_started()
        self.state.log(f"MCP service started on http://127.0.0.1:{self.actual_port}/mcp")

    def stop(self) -> None:
        httpd = self._httpd
        self._httpd = None
        if httpd:
            httpd.shutdown()
            httpd.server_close()
        if self._thread:
            self._thread.join(timeout=2)
            self._thread = None
        self.state.mark_stopped()
        self.state.log("MCP service stopped")

    def _handler_class(self):
        owner = self

        class Handler(BaseHTTPRequestHandler):
            server_version = f"MuseMultiAccountDesktop/{__version__}"
            protocol_version = "HTTP/1.1"

            def log_message(self, format: str, *args: Any) -> None:
                # Avoid logging headers/tokens. Tool logs are emitted separately.
                owner.state.log(f"HTTP {self.command} {urlsplit(self.path).path} {format % args}")

            def do_GET(self) -> None:
                path = urlsplit(self.path).path
                if path == "/health":
                    self._send_json(
                        200,
                        {
                            "ok": True,
                            "service": "MuseMultiAccountDesktop",
                            "version": __version__,
                            "allow_control": owner.state.snapshot()["allow_control"],
                            "emergency_stopped": owner.state.snapshot()["emergency_stopped"],
                        },
                    )
                    return
                if path == "/mcp":
                    self._send_json(
                        405,
                        {"error": "This MCP endpoint accepts POST requests only"},
                        {"Allow": "POST"},
                    )
                    return
                self._send_json(404, {"error": "not found"})

            def do_POST(self) -> None:
                path = urlsplit(self.path).path
                if path != "/mcp":
                    self._send_json(404, {"error": "not found"})
                    return
                if not self._origin_allowed():
                    self._send_json(403, {"error": "origin not allowed"})
                    return
                if not self._authorized():
                    self._send_json(
                        401,
                        {"error": "unauthorized"},
                        {"WWW-Authenticate": 'Bearer realm="MuseMultiAccountDesktop"'},
                    )
                    return
                try:
                    length = int(self.headers.get("Content-Length", "0"))
                except ValueError:
                    length = -1
                if length <= 0 or length > MAX_BODY_BYTES:
                    self._send_json(413, {"error": "invalid request body size"})
                    return
                try:
                    payload = json.loads(self.rfile.read(length).decode("utf-8"))
                except (UnicodeDecodeError, json.JSONDecodeError):
                    self._send_json(400, self._rpc_error(None, -32700, "Parse error"))
                    return
                if not isinstance(payload, dict) or payload.get("jsonrpc") != "2.0":
                    self._send_json(
                        400, self._rpc_error(None, -32600, "Invalid Request")
                    )
                    return

                method = payload.get("method")
                request_id = payload.get("id")
                params = payload.get("params") or {}
                if not isinstance(params, dict):
                    self._send_json(
                        400, self._rpc_error(request_id, -32602, "Invalid params")
                    )
                    return

                if method == "notifications/initialized":
                    self._send_empty(202)
                    return
                if request_id is None:
                    # Other notifications need no response.
                    self._send_empty(202)
                    return

                try:
                    result, headers = owner._handle_rpc(method, params)
                except _RpcError as exc:
                    self._send_json(
                        200, self._rpc_error(request_id, exc.code, str(exc))
                    )
                    return
                except Exception as exc:
                    owner.state.log(f"RPC error in {method}: {exc}")
                    self._send_json(
                        200, self._rpc_error(request_id, -32603, str(exc))
                    )
                    return
                self._send_json(
                    200,
                    {"jsonrpc": "2.0", "id": request_id, "result": result},
                    headers,
                )

            def _authorized(self) -> bool:
                header = self.headers.get("Authorization", "")
                scheme, _, value = header.partition(" ")
                return scheme.lower() == "bearer" and hmac.compare_digest(
                    value.strip(), owner.token
                )

            def _origin_allowed(self) -> bool:
                origin = self.headers.get("Origin")
                if not origin:
                    return True
                parsed = urlsplit(origin)
                return parsed.hostname in {"127.0.0.1", "localhost", "::1"}

            @staticmethod
            def _rpc_error(request_id: Any, code: int, message: str) -> dict:
                return {
                    "jsonrpc": "2.0",
                    "id": request_id,
                    "error": {"code": code, "message": message},
                }

            def _send_empty(self, status: int) -> None:
                self.send_response(status)
                self.send_header("Content-Length", "0")
                self.end_headers()

            def _send_json(
                self,
                status: int,
                payload: dict,
                headers: dict[str, str] | None = None,
            ) -> None:
                body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
                self.send_response(status)
                self.send_header("Content-Type", "application/json; charset=utf-8")
                self.send_header("Content-Length", str(len(body)))
                self.send_header("Cache-Control", "no-store")
                for key, value in (headers or {}).items():
                    self.send_header(key, value)
                self.end_headers()
                self.wfile.write(body)

        return Handler

    def _handle_rpc(
        self, method: str, params: dict[str, Any]
    ) -> tuple[dict[str, Any], dict[str, str]]:
        if method == "initialize":
            requested = params.get("protocolVersion")
            protocol = requested if requested in SUPPORTED_PROTOCOLS else DEFAULT_PROTOCOL
            return (
                {
                    "protocolVersion": protocol,
                    "capabilities": {"tools": {"listChanged": False}},
                    "serverInfo": {
                        "name": "muse-multi-account-desktop",
                        "title": "Muse 多账号桌面版",
                        "version": __version__,
                    },
                    "instructions": (
                        "Observe before acting. Prefer get_ui_tree for exact controls; "
                        "use capture_screen for visual layout. After a control action, "
                        "wait briefly and verify with get_ui_tree or capture_screen. "
                        "Control actions fail unless the user enabled Allow control locally."
                    ),
                },
                {"Mcp-Session-Id": secrets.token_urlsafe(24)},
            )
        if method == "ping":
            return {}, {}
        if method == "tools/list":
            return {"tools": TOOL_DEFINITIONS}, {}
        if method == "tools/call":
            name = params.get("name")
            arguments = params.get("arguments") or {}
            if not isinstance(name, str):
                raise _RpcError(-32602, "Tool name is required")
            try:
                return self.dispatcher.call(name, arguments), {}
            except Exception as exc:
                self.state.log(f"Tool {name} failed: {exc}")
                return (
                    {
                        "content": [{"type": "text", "text": str(exc)}],
                        "isError": True,
                    },
                    {},
                )
        raise _RpcError(-32601, f"Method not found: {method}")


class _RpcError(RuntimeError):
    def __init__(self, code: int, message: str):
        super().__init__(message)
        self.code = code
