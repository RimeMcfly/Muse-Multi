from __future__ import annotations

import json
import sys
import unittest
import urllib.error
import urllib.request
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from desktop_link.mcp_server import DesktopMcpServer
from desktop_link.state import ServiceState


class FakeBackend:
    def status(self):
        return {"platform": "fake", "foreground_window": None}

    def list_windows(self, include_untitled=False):
        return [{"handle": 1, "title": "Notepad"}]

    def get_ui_tree(self, **kwargs):
        return {"window": {"title": "Notepad"}, "nodes": []}

    def capture_screen(self, **kwargs):
        return {
            "mime_type": "image/jpeg",
            "data_base64": "/9j/2Q==",
            "capture_rect": {"left": 0, "top": 0, "width": 10, "height": 10},
        }

    def focus_window(self, handle=None, title_contains=None):
        return {"handle": handle or 1, "title": title_contains or "Notepad"}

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


class McpServerTests(unittest.TestCase):
    def setUp(self):
        self.state = ServiceState()
        self.server = DesktopMcpServer(FakeBackend(), self.state, "test-token", port=0)
        self.server.start()
        self.url = f"http://127.0.0.1:{self.server.actual_port}/mcp"

    def tearDown(self):
        self.server.stop()

    def post(self, payload, token="test-token"):
        request = urllib.request.Request(
            self.url,
            data=json.dumps(payload).encode(),
            headers={
                "Content-Type": "application/json",
                "Accept": "application/json, text/event-stream",
                "Authorization": f"Bearer {token}",
            },
            method="POST",
        )
        with urllib.request.urlopen(request, timeout=5) as response:
            body = response.read()
            return response.status, json.loads(body) if body else None

    def test_auth_required(self):
        with self.assertRaises(urllib.error.HTTPError) as caught:
            self.post(
                {"jsonrpc": "2.0", "id": 1, "method": "ping", "params": {}},
                token="wrong",
            )
        self.assertEqual(caught.exception.code, 401)

    def test_initialize_and_tools_list(self):
        status, payload = self.post(
            {
                "jsonrpc": "2.0",
                "id": 1,
                "method": "initialize",
                "params": {"protocolVersion": "2025-06-18"},
            }
        )
        self.assertEqual(status, 200)
        self.assertEqual(payload["result"]["protocolVersion"], "2025-06-18")

        _, payload = self.post(
            {"jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": {}}
        )
        names = {tool["name"] for tool in payload["result"]["tools"]}
        self.assertEqual(
            names,
            {
                "get_status", "list_windows", "get_ui_tree", "capture_screen",
                "focus_window", "click", "drag", "scroll", "type_text",
                "hotkey", "wait",
            },
        )

    def test_health_and_wait(self):
        with urllib.request.urlopen(
            f"http://127.0.0.1:{self.server.actual_port}/health", timeout=5
        ) as response:
            body = json.loads(response.read())
        self.assertTrue(body["ok"])
        self.assertFalse(body["allow_control"])
        _, payload = self.post(
            {
                "jsonrpc": "2.0",
                "id": 9,
                "method": "tools/call",
                "params": {"name": "wait", "arguments": {"seconds": 0}},
            }
        )
        self.assertFalse(payload["result"]["isError"])

    def test_control_gate_and_screenshot(self):
        _, payload = self.post(
            {
                "jsonrpc": "2.0",
                "id": 3,
                "method": "tools/call",
                "params": {"name": "click", "arguments": {"x": 1, "y": 2}},
            }
        )
        self.assertTrue(payload["result"]["isError"])
        self.assertIn("disabled", payload["result"]["content"][0]["text"])

        self.state.set_allow_control(True)
        _, payload = self.post(
            {
                "jsonrpc": "2.0",
                "id": 4,
                "method": "tools/call",
                "params": {"name": "click", "arguments": {"x": 1, "y": 2}},
            }
        )
        self.assertFalse(payload["result"]["isError"])

        _, payload = self.post(
            {
                "jsonrpc": "2.0",
                "id": 5,
                "method": "tools/call",
                "params": {"name": "capture_screen", "arguments": {}},
            }
        )
        self.assertEqual(payload["result"]["content"][0]["type"], "image")
        self.assertEqual(payload["result"]["content"][0]["mimeType"], "image/jpeg")


if __name__ == "__main__":
    unittest.main()
