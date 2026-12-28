from __future__ import annotations

import json
import os
import subprocess
import sys
import threading
import unittest
import urllib.error
import urllib.request
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]
PORT = 18765
TOKEN = "protocol-test-token-0123456789"
NEW_TOKEN = "protocol-test-token-9876543210"


class ServiceProtocolTests(unittest.TestCase):
    def test_sidecar_init_gate_emergency_and_token_rotation(self):
        env = {
            **os.environ,
            "MUSE_DESKTOP_FAKE_BACKEND": "1",
            "MUSE_DESKTOP_PORT": str(PORT),
            "PYTHONUNBUFFERED": "1",
        }
        process = subprocess.Popen(
            [sys.executable, str(ROOT / "service_main.py")],
            cwd=ROOT,
            env=env,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            encoding="utf-8",
        )
        assert process.stdin and process.stdout
        messages = []

        def read_until(predicate):
            while True:
                line = process.stdout.readline()
                if not line:
                    raise AssertionError("sidecar exited early")
                message = json.loads(line)
                messages.append(message)
                if predicate(message):
                    return message

        def command(command_id, name, params=None):
            process.stdin.write(
                json.dumps(
                    {
                        "type": "command",
                        "id": command_id,
                        "command": name,
                        "params": params or {},
                    }
                )
                + "\n"
            )
            process.stdin.flush()
            return read_until(
                lambda item: item.get("type") == "response"
                and item.get("id") == command_id
            )

        def call_tool(name, arguments, token=TOKEN):
            request = urllib.request.Request(
                f"http://127.0.0.1:{PORT}/mcp",
                data=json.dumps(
                    {
                        "jsonrpc": "2.0",
                        "id": 1,
                        "method": "tools/call",
                        "params": {"name": name, "arguments": arguments},
                    }
                ).encode(),
                headers={
                    "Content-Type": "application/json",
                    "Accept": "application/json, text/event-stream",
                    "Authorization": f"Bearer {token}",
                },
                method="POST",
            )
            with urllib.request.urlopen(request, timeout=10) as response:
                return json.loads(response.read())

        try:
            # Start before init must fail: no token, no service.
            refused = command(1, "start")
            self.assertFalse(refused["ok"])

            inited = command(
                2,
                "init",
                {"token": TOKEN, "allow_control": False, "confirm_each_action": True},
            )
            self.assertTrue(inited["ok"])
            self.assertNotIn(TOKEN, json.dumps(inited))

            started = command(3, "start")
            self.assertTrue(started["result"]["status"]["running"])

            # Read tools work; control is gated while the switch is off.
            windows = call_tool("list_windows", {})
            self.assertFalse(windows["result"]["isError"])
            gated = call_tool("click", {"x": 10, "y": 20})
            self.assertTrue(gated["result"]["isError"])

            command(4, "set_allow_control", {"value": True})

            # Confirm-each-action round trip through sidecar stdin.
            outcome = {}

            def click_in_thread():
                outcome["payload"] = call_tool("click", {"x": 10, "y": 20})

            thread = threading.Thread(target=click_in_thread)
            thread.start()
            confirm = read_until(
                lambda item: item.get("type") == "event"
                and item.get("event") == "confirm_request"
            )
            self.assertEqual(confirm["action"], "click")
            process.stdin.write(
                json.dumps(
                    {
                        "type": "confirm_response",
                        "id": confirm["id"],
                        "approved": True,
                    }
                )
                + "\n"
            )
            process.stdin.flush()
            thread.join(timeout=10)
            self.assertFalse(outcome["payload"]["result"]["isError"])

            # Emergency stop revokes control immediately.
            command(5, "set_confirm", {"value": False})
            stopped = command(6, "emergency_stop")
            self.assertFalse(stopped["result"]["status"]["allow_control"])
            self.assertTrue(stopped["result"]["status"]["emergency_stopped"])
            after_stop = call_tool("click", {"x": 10, "y": 20})
            self.assertTrue(after_stop["result"]["isError"])

            # Token rotation: old token rejected, new token accepted.
            command(7, "set_token", {"token": NEW_TOKEN})
            with self.assertRaises(urllib.error.HTTPError) as caught:
                call_tool("list_windows", {}, token=TOKEN)
            self.assertEqual(caught.exception.code, 401)
            rotated = call_tool("list_windows", {}, token=NEW_TOKEN)
            self.assertFalse(rotated["result"]["isError"])

            shutdown = command(8, "shutdown")
            self.assertTrue(shutdown["ok"])
            process.wait(timeout=10)
            self.assertEqual(process.returncode, 0)

            log_messages = [
                item.get("message", "")
                for item in messages
                if item.get("type") == "event" and item.get("event") == "log"
            ]
            self.assertFalse(any(TOKEN in message for message in log_messages))
            self.assertFalse(any(NEW_TOKEN in message for message in log_messages))
        finally:
            if process.poll() is None:
                process.kill()
                process.wait(timeout=10)


if __name__ == "__main__":
    unittest.main()
