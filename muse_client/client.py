#!/usr/bin/env python3
"""Muse-side client for Muse Multi-Account Desktop.

Copy this file to:
  ~/workspace/custom-connectors/custom.windows-desktop/bin/client.py

Then set ENDPOINT to the user's Tailscale Serve HTTPS URL + /mcp.
The bearer token is supplied by Muse's Secure Vault surrogate; never put
the real token in this file, arguments, environment, or logs.
"""

import argparse
import base64
import json
import os
import sys
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime
from pathlib import Path

sys.path.insert(0, "/opt/muse/skills/custom-connector-setup/bin")
from dynamic_credentials import DynamicCredentialError, add_surrogate_to_request


PROVIDER = "custom.windows-desktop"
ENDPOINT = ""  # Example: https://desktop.tail1234.ts.net/mcp
ALLOWED_TOOLS = {
    "get_status",
    "list_windows",
    "get_ui_tree",
    "capture_screen",
    "focus_window",
    "click",
    "drag",
    "scroll",
    "type_text",
    "hotkey",
    "wait",
}
PROTOCOLS = {"2025-11-25", "2025-06-18", "2025-03-26"}


class McpError(RuntimeError):
    pass


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        raise McpError("MCP endpoint redirected; verify the endpoint before continuing")


class Client:
    def __init__(self):
        endpoint = urllib.parse.urlsplit(ENDPOINT)
        if (
            endpoint.scheme != "https"
            or not endpoint.hostname
            or not endpoint.hostname.endswith(".ts.net")
            or endpoint.username
            or endpoint.password
            or endpoint.query
            or endpoint.fragment
            or endpoint.port not in (None, 443)
            or endpoint.path != "/mcp"
        ):
            raise McpError("Set ENDPOINT to the verified https://...ts.net/mcp URL")
        self.host = endpoint.hostname
        proxy = os.environ.get("HTTPS_PROXY", "")
        if not proxy:
            raise McpError("HTTPS_PROXY is unavailable; cannot reach the tailnet")
        tailscale_proxy = proxy.rsplit(":", 1)[0] + ":3130"
        self.opener = urllib.request.build_opener(
            NoRedirect(),
            urllib.request.ProxyHandler({"https": tailscale_proxy}),
        )
        self.session = None
        self.protocol = "2025-06-18"
        self.sequence = 0

    def send(self, method, params, *, notification=False):
        self.sequence += 1
        request_id = None if notification else self.sequence
        body = {"jsonrpc": "2.0", "method": method, "params": params}
        if request_id is not None:
            body["id"] = request_id
        headers = {
            "Content-Type": "application/json",
            "Accept": "application/json, text/event-stream",
            "MCP-Protocol-Version": self.protocol,
        }
        if self.session:
            headers["Mcp-Session-Id"] = self.session
        request = urllib.request.Request(
            ENDPOINT,
            data=json.dumps(body).encode(),
            headers=headers,
            method="POST",
        )
        add_surrogate_to_request(request, PROVIDER, allowed_hosts=[self.host])
        try:
            with self.opener.open(request, timeout=45) as response:
                session = response.headers.get("Mcp-Session-Id")
                if session:
                    if not all(33 <= ord(char) <= 126 for char in session):
                        raise McpError("MCP server returned an invalid session header")
                    self.session = session
                if notification:
                    if response.status != 202:
                        raise McpError("MCP server did not accept initialization")
                    return None
                return self.read_result(response, request_id)
        except urllib.error.HTTPError as error:
            raise McpError(
                f"MCP returned HTTP {error.code}; the operation was not replayed"
            ) from None
        except (urllib.error.URLError, TimeoutError, OSError) as error:
            raise McpError(
                "MCP request did not complete; check any write before retrying"
            ) from error

    @staticmethod
    def decode(payload, request_id):
        message = json.loads(payload)
        if not isinstance(message, dict) or message.get("jsonrpc") != "2.0":
            raise McpError("MCP returned an invalid JSON-RPC message")
        if type(message.get("id")) is not int or message["id"] != request_id:
            return None
        if "error" in message:
            raise McpError("MCP returned a JSON-RPC error; the operation was not replayed")
        if not isinstance(message.get("result"), dict):
            raise McpError("MCP returned no result object")
        return message["result"]

    @classmethod
    def read_result(cls, response, request_id):
        content_type = response.headers.get_content_type()
        if content_type == "application/json":
            result = cls.decode(response.read(), request_id)
            if result is None:
                raise McpError("MCP returned the wrong request ID")
            return result
        if content_type != "text/event-stream":
            raise McpError("MCP returned an unsupported content type")
        data = []
        while True:
            line = response.readline()
            if not line:
                raise McpError("MCP event stream ended before the matching result")
            line = line.rstrip(b"\r\n")
            if line.startswith(b"data:"):
                data.append(line[5:].lstrip(b" "))
            elif not line and data:
                result = cls.decode(b"\n".join(data), request_id)
                data.clear()
                if result is not None:
                    return result

    def initialize(self):
        result = self.send(
            "initialize",
            {
                "protocolVersion": self.protocol,
                "capabilities": {},
                "clientInfo": {"name": "muse-windows-desktop", "version": "1"},
            },
        )
        protocol = result.get("protocolVersion")
        capabilities = result.get("capabilities")
        if (
            protocol not in PROTOCOLS
            or not isinstance(capabilities, dict)
            or not isinstance(capabilities.get("tools"), dict)
        ):
            raise McpError("MCP server did not negotiate a supported tool protocol")
        self.protocol = protocol
        self.send("notifications/initialized", {}, notification=True)


def save_images(result: dict) -> dict:
    """Replace inline screenshot base64 with a local file path for Muse."""
    content = result.get("content")
    if not isinstance(content, list):
        return result
    output_dir = Path.home() / "workspace" / "your_files" / "desktop-screenshots"
    for item in content:
        if not isinstance(item, dict) or item.get("type") != "image":
            continue
        data = item.pop("data", None)
        if not isinstance(data, str):
            continue
        output_dir.mkdir(parents=True, exist_ok=True)
        stamp = datetime.now().strftime("%Y%m%d-%H%M%S-%f")
        path = output_dir / f"desktop-{stamp}.jpg"
        path.write_bytes(base64.b64decode(data))
        item["path"] = str(path)
        item["note"] = "Screenshot saved locally; read this image file to inspect it."
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    subparsers = parser.add_subparsers(dest="command", required=True)
    listing = subparsers.add_parser("list-tools")
    listing.add_argument("--cursor")
    calling = subparsers.add_parser("call-tool")
    calling.add_argument("--name", required=True)
    calling.add_argument("--arguments-file", type=Path, required=True)
    args = parser.parse_args()

    arguments = {}
    if args.command == "call-tool":
        if args.name not in ALLOWED_TOOLS:
            parser.error("Tool is not in ALLOWED_TOOLS")
        arguments = json.loads(args.arguments_file.read_bytes())
        if not isinstance(arguments, dict):
            parser.error("arguments must be a JSON object")

    client = Client()
    client.initialize()
    if args.command == "list-tools":
        result = client.send(
            "tools/list", {"cursor": args.cursor} if args.cursor else {}
        )
    else:
        result = save_images(
            client.send("tools/call", {"name": args.name, "arguments": arguments})
        )
    print(json.dumps(result, ensure_ascii=False))
    return 1 if result.get("isError") else 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except (McpError, DynamicCredentialError, ValueError, OSError) as error:
        print(f"error: {error}", file=sys.stderr)
        raise SystemExit(1)
