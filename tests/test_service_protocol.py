from __future__ import annotations

import json
import os
import subprocess
import sys
import tempfile
import unittest
import urllib.request
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]


class ServiceProtocolTests(unittest.TestCase):
    def test_sidecar_commands_and_confirmation(self):
        with tempfile.TemporaryDirectory() as temp:
            env = {
                **os.environ,
                "XDG_CONFIG_HOME": temp,
                "RIME_DESKTOP_FAKE_BACKEND": "1",
                "RIME_DESKTOP_PORT": "18765",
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
                        raise AssertionError(
                            f"sidecar exited early: {process.stderr.read() if process.stderr else ''}"
                        )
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
                    lambda item: item.get("type") == "response" and item.get("id") == command_id
                )

            try:
                status = command(1, "status")
                self.assertTrue(status["ok"])
                self.assertFalse(status["result"]["status"]["running"])

                started = command(2, "start")
                self.assertTrue(started["result"]["status"]["running"])

                token_result = command(3, "copy_token")
                token = token_result["result"]["token"]
                self.assertGreater(len(token), 20)

                command(4, "set_allow_control", {"value": True})
                command(5, "set_confirm", {"value": True})

                # Call the MCP click tool in a thread because it waits for the
                # Electron confirmation response on the sidecar stdin.
                import threading

                outcome = {}

                def call_click():
                    request = urllib.request.Request(
                        "http://127.0.0.1:18765/mcp",
                        data=json.dumps(
                            {
                                "jsonrpc": "2.0",
                                "id": 1,
                                "method": "tools/call",
                                "params": {
                                    "name": "click",
                                    "arguments": {"x": 10, "y": 20},
                                },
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
                        outcome["payload"] = json.loads(response.read())

                thread = threading.Thread(target=call_click)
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

                rotated = command(6, "rotate_token")
                self.assertTrue(rotated["result"]["rotated"])
                self.assertNotIn("token", rotated["result"])

                shutdown = command(7, "shutdown")
                self.assertTrue(shutdown["ok"])
                process.wait(timeout=10)
                self.assertEqual(process.returncode, 0)
                process.stdin.close()
                process.stdout.close()
                if process.stderr:
                    process.stderr.close()

                log_messages = [
                    item.get("message", "")
                    for item in messages
                    if item.get("type") == "event" and item.get("event") == "log"
                ]
                self.assertFalse(any(token in message for message in log_messages))
            finally:
                if process.poll() is None:
                    process.kill()
                    process.wait(timeout=10)


if __name__ == "__main__":
    unittest.main()
