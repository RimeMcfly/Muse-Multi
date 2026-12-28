from __future__ import annotations

import json
import threading
import time
from typing import Any

from .state import ServiceState


CONTROL_TOOLS = {
    "focus_window",
    "click",
    "drag",
    "scroll",
    "type_text",
    "hotkey",
}


def _schema(properties: dict, required: list[str] | None = None) -> dict:
    return {
        "type": "object",
        "properties": properties,
        "required": required or [],
        "additionalProperties": False,
    }


TOOL_DEFINITIONS: list[dict[str, Any]] = [
    {
        "name": "get_status",
        "description": "Read desktop status: monitors, virtual screen, foreground window, cursor, DPI mode, and whether local control is enabled.",
        "inputSchema": _schema({}),
    },
    {
        "name": "list_windows",
        "description": "List visible top-level Windows windows with title, process, handle, and physical-pixel rectangle.",
        "inputSchema": _schema(
            {"include_untitled": {"type": "boolean", "default": False}}
        ),
    },
    {
        "name": "get_ui_tree",
        "description": "Read the UI Automation tree for a window. Prefer this over screenshots for buttons, edits, menus, and exact control centers. Password values are never returned.",
        "inputSchema": _schema(
            {
                "handle": {"type": "integer"},
                "title_contains": {"type": "string"},
                "max_depth": {"type": "integer", "minimum": 0, "maximum": 12, "default": 6},
                "max_nodes": {"type": "integer", "minimum": 1, "maximum": 1500, "default": 500},
                "include_offscreen": {"type": "boolean", "default": False},
            }
        ),
    },
    {
        "name": "capture_screen",
        "description": "Capture all monitors (monitor=0), one monitor (1-based), or a physical-pixel region. Returns a JPEG image plus coordinate scaling metadata.",
        "inputSchema": _schema(
            {
                "monitor": {"type": "integer", "minimum": 0, "maximum": 16, "default": 0},
                "region": {
                    "type": "object",
                    "properties": {
                        "left": {"type": "integer"},
                        "top": {"type": "integer"},
                        "width": {"type": "integer", "minimum": 1},
                        "height": {"type": "integer", "minimum": 1},
                    },
                    "required": ["left", "top", "width", "height"],
                    "additionalProperties": False,
                },
                "max_dimension": {
                    "type": "integer",
                    "minimum": 320,
                    "maximum": 2560,
                    "default": 1600,
                },
                "quality": {"type": "integer", "minimum": 35, "maximum": 95, "default": 82},
            }
        ),
    },
    {
        "name": "focus_window",
        "description": "Restore and focus a window by handle or unique title substring. Requires local control to be enabled.",
        "inputSchema": _schema(
            {
                "handle": {"type": "integer"},
                "title_contains": {"type": "string"},
            }
        ),
    },
    {
        "name": "click",
        "description": "Click at physical screen coordinates. Requires local control to be enabled.",
        "inputSchema": _schema(
            {
                "x": {"type": "integer"},
                "y": {"type": "integer"},
                "button": {"type": "string", "enum": ["left", "right", "middle"], "default": "left"},
                "double": {"type": "boolean", "default": False},
            },
            ["x", "y"],
        ),
    },
    {
        "name": "drag",
        "description": "Drag between physical screen coordinates. Requires local control to be enabled.",
        "inputSchema": _schema(
            {
                "start_x": {"type": "integer"},
                "start_y": {"type": "integer"},
                "end_x": {"type": "integer"},
                "end_y": {"type": "integer"},
                "duration_ms": {"type": "integer", "minimum": 50, "maximum": 5000, "default": 500},
                "button": {"type": "string", "enum": ["left", "right", "middle"], "default": "left"},
            },
            ["start_x", "start_y", "end_x", "end_y"],
        ),
    },
    {
        "name": "scroll",
        "description": "Scroll at physical screen coordinates. Negative delta_y scrolls down in most Windows apps. Requires local control.",
        "inputSchema": _schema(
            {
                "x": {"type": "integer"},
                "y": {"type": "integer"},
                "delta_y": {"type": "integer", "minimum": -10000, "maximum": 10000, "default": -600},
                "delta_x": {"type": "integer", "minimum": -10000, "maximum": 10000, "default": 0},
            },
            ["x", "y"],
        ),
    },
    {
        "name": "type_text",
        "description": "Type Unicode text into the focused control. Requires local control. The local audit log records only character count, not text.",
        "inputSchema": _schema(
            {
                "text": {"type": "string", "maxLength": 10000},
                "press_enter": {"type": "boolean", "default": False},
            },
            ["text"],
        ),
    },
    {
        "name": "hotkey",
        "description": "Press a key combination such as ['ctrl','s'], ['alt','tab'], or ['enter']. Requires local control.",
        "inputSchema": _schema(
            {
                "keys": {
                    "type": "array",
                    "items": {"type": "string"},
                    "minItems": 1,
                    "maxItems": 6,
                }
            },
            ["keys"],
        ),
    },
    {
        "name": "wait",
        "description": "Wait briefly, then return current desktop status. Use after actions before verifying with UI tree or screenshot.",
        "inputSchema": _schema(
            {"seconds": {"type": "number", "minimum": 0, "maximum": 10, "default": 0.8}}
        ),
    },
]


class ToolDispatcher:
    def __init__(self, backend: Any, state: ServiceState):
        self.backend = backend
        self.state = state
        self._action_lock = threading.Lock()

    def call(self, name: str, arguments: dict[str, Any]) -> dict[str, Any]:
        if not isinstance(arguments, dict):
            raise ValueError("Tool arguments must be a JSON object")
        known = {tool["name"] for tool in TOOL_DEFINITIONS}
        if name not in known:
            raise ValueError(f"Unknown tool: {name}")
        self._validate(name, arguments)

        started = time.monotonic()
        safe_arguments = dict(arguments)
        if name == "type_text":
            safe_arguments = {
                "text_length": len(str(arguments.get("text", ""))),
                "press_enter": bool(arguments.get("press_enter", False)),
            }
        self.state.log(f"Tool {name} {json.dumps(safe_arguments, ensure_ascii=False)}")

        if name in CONTROL_TOOLS:
            self.state.require_control(name, safe_arguments)

        # Serialize actions and reads that depend on a stable desktop.
        with self._action_lock:
            result = self._dispatch(name, arguments)
        elapsed_ms = round((time.monotonic() - started) * 1000)
        self.state.log(f"Tool {name} completed in {elapsed_ms} ms")
        return self._mcp_result(name, result)

    def _dispatch(self, name: str, args: dict[str, Any]) -> Any:
        if name == "get_status":
            result = self.backend.status()
            result["service"] = self.state.snapshot()
            return result
        if name == "list_windows":
            return {"windows": self.backend.list_windows(bool(args.get("include_untitled", False)))}
        if name == "get_ui_tree":
            return self.backend.get_ui_tree(
                handle=args.get("handle"),
                title_contains=args.get("title_contains"),
                max_depth=int(args.get("max_depth", 6)),
                max_nodes=int(args.get("max_nodes", 500)),
                include_offscreen=bool(args.get("include_offscreen", False)),
            )
        if name == "capture_screen":
            return self.backend.capture_screen(
                monitor=int(args.get("monitor", 0)),
                region=args.get("region"),
                max_dimension=int(args.get("max_dimension", 1600)),
                quality=int(args.get("quality", 82)),
            )
        if name == "focus_window":
            return {"focused": self.backend.focus_window(args.get("handle"), args.get("title_contains"))}
        if name == "click":
            return self.backend.click(
                int(args["x"]),
                int(args["y"]),
                str(args.get("button", "left")),
                bool(args.get("double", False)),
            )
        if name == "drag":
            return self.backend.drag(
                int(args["start_x"]),
                int(args["start_y"]),
                int(args["end_x"]),
                int(args["end_y"]),
                int(args.get("duration_ms", 500)),
                str(args.get("button", "left")),
            )
        if name == "scroll":
            return self.backend.scroll(
                int(args["x"]),
                int(args["y"]),
                int(args.get("delta_y", -600)),
                int(args.get("delta_x", 0)),
            )
        if name == "type_text":
            return self.backend.type_text(
                str(args["text"]), bool(args.get("press_enter", False))
            )
        if name == "hotkey":
            return self.backend.hotkey([str(key) for key in args["keys"]])
        if name == "wait":
            return self.backend.wait(float(args.get("seconds", 0.8)))
        raise ValueError(f"Unknown tool: {name}")

    @staticmethod
    def _mcp_result(name: str, result: Any) -> dict[str, Any]:
        if name == "capture_screen" and isinstance(result, dict) and result.get("data_base64"):
            metadata = {key: value for key, value in result.items() if key != "data_base64"}
            return {
                "content": [
                    {
                        "type": "image",
                        "data": result["data_base64"],
                        "mimeType": result.get("mime_type", "image/jpeg"),
                    },
                    {
                        "type": "text",
                        "text": json.dumps(metadata, ensure_ascii=False),
                    },
                ],
                "isError": False,
            }
        return {
            "content": [
                {"type": "text", "text": json.dumps(result, ensure_ascii=False)}
            ],
            "structuredContent": result if isinstance(result, dict) else {"result": result},
            "isError": False,
        }

    @staticmethod
    def _validate(name: str, args: dict[str, Any]) -> None:
        definition = next(tool for tool in TOOL_DEFINITIONS if tool["name"] == name)
        schema = definition["inputSchema"]
        allowed = set(schema["properties"])
        unknown = set(args) - allowed
        if unknown:
            raise ValueError(f"Unknown argument(s) for {name}: {', '.join(sorted(unknown))}")
        for required in schema.get("required", []):
            if required not in args:
                raise ValueError(f"Missing required argument for {name}: {required}")
        # Range checks that matter for safety/resource use. Types are also
        # checked by conversion in dispatch, but bool is an int subclass.
        numeric_ranges = {
            "max_depth": (0, 12),
            "max_nodes": (1, 1500),
            "monitor": (0, 16),
            "max_dimension": (320, 2560),
            "quality": (35, 95),
            "duration_ms": (50, 5000),
            "delta_x": (-10000, 10000),
            "delta_y": (-10000, 10000),
            "seconds": (0, 10),
        }
        for key, (low, high) in numeric_ranges.items():
            if key in args:
                value = args[key]
                if isinstance(value, bool) or not isinstance(value, (int, float)):
                    raise ValueError(f"{key} must be a number")
                if not low <= value <= high:
                    raise ValueError(f"{key} must be between {low} and {high}")
        if name == "type_text" and len(str(args.get("text", ""))) > 10000:
            raise ValueError("text is too long; maximum is 10000 characters")
        if name == "hotkey":
            keys = args.get("keys")
            if not isinstance(keys, list) or not 1 <= len(keys) <= 6:
                raise ValueError("keys must contain 1 to 6 items")
