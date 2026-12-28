from __future__ import annotations

import base64
import ctypes
import io
import os
import sys
import time
from ctypes import wintypes
from typing import Any

if sys.platform != "win32":
    raise OSError("windows_backend can only be imported on Windows")

from PIL import Image


user32 = ctypes.windll.user32
gdi32 = ctypes.windll.gdi32
kernel32 = ctypes.windll.kernel32
psapi = ctypes.windll.psapi

# Constants
SM_XVIRTUALSCREEN = 76
SM_YVIRTUALSCREEN = 77
SM_CXVIRTUALSCREEN = 78
SM_CYVIRTUALSCREEN = 79
SW_RESTORE = 9
SRCCOPY = 0x00CC0020
CAPTUREBLT = 0x40000000
DIB_RGB_COLORS = 0
BI_RGB = 0
INPUT_MOUSE = 0
INPUT_KEYBOARD = 1
MOUSEEVENTF_MOVE = 0x0001
MOUSEEVENTF_LEFTDOWN = 0x0002
MOUSEEVENTF_LEFTUP = 0x0004
MOUSEEVENTF_RIGHTDOWN = 0x0008
MOUSEEVENTF_RIGHTUP = 0x0010
MOUSEEVENTF_MIDDLEDOWN = 0x0020
MOUSEEVENTF_MIDDLEUP = 0x0040
MOUSEEVENTF_WHEEL = 0x0800
MOUSEEVENTF_HWHEEL = 0x1000
MOUSEEVENTF_ABSOLUTE = 0x8000
MOUSEEVENTF_VIRTUALDESK = 0x4000
KEYEVENTF_KEYUP = 0x0002
KEYEVENTF_UNICODE = 0x0004
KEYEVENTF_EXTENDEDKEY = 0x0001
PROCESS_QUERY_LIMITED_INFORMATION = 0x1000


class RECT(ctypes.Structure):
    _fields_ = [
        ("left", wintypes.LONG),
        ("top", wintypes.LONG),
        ("right", wintypes.LONG),
        ("bottom", wintypes.LONG),
    ]

    def as_dict(self) -> dict[str, int]:
        return {
            "left": int(self.left),
            "top": int(self.top),
            "right": int(self.right),
            "bottom": int(self.bottom),
            "width": int(self.right - self.left),
            "height": int(self.bottom - self.top),
        }


class BITMAPINFOHEADER(ctypes.Structure):
    _fields_ = [
        ("biSize", wintypes.DWORD),
        ("biWidth", wintypes.LONG),
        ("biHeight", wintypes.LONG),
        ("biPlanes", wintypes.WORD),
        ("biBitCount", wintypes.WORD),
        ("biCompression", wintypes.DWORD),
        ("biSizeImage", wintypes.DWORD),
        ("biXPelsPerMeter", wintypes.LONG),
        ("biYPelsPerMeter", wintypes.LONG),
        ("biClrUsed", wintypes.DWORD),
        ("biClrImportant", wintypes.DWORD),
    ]


class BITMAPINFO(ctypes.Structure):
    _fields_ = [("bmiHeader", BITMAPINFOHEADER), ("bmiColors", wintypes.DWORD * 3)]


class MOUSEINPUT(ctypes.Structure):
    _fields_ = [
        ("dx", wintypes.LONG),
        ("dy", wintypes.LONG),
        ("mouseData", wintypes.DWORD),
        ("dwFlags", wintypes.DWORD),
        ("time", wintypes.DWORD),
        ("dwExtraInfo", ctypes.c_void_p),
    ]


class KEYBDINPUT(ctypes.Structure):
    _fields_ = [
        ("wVk", wintypes.WORD),
        ("wScan", wintypes.WORD),
        ("dwFlags", wintypes.DWORD),
        ("time", wintypes.DWORD),
        ("dwExtraInfo", ctypes.c_void_p),
    ]


class _InputUnion(ctypes.Union):
    _fields_ = [("mi", MOUSEINPUT), ("ki", KEYBDINPUT)]


class INPUT(ctypes.Structure):
    _fields_ = [("type", wintypes.DWORD), ("union", _InputUnion)]


WNDENUMPROC = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)
MONITORENUMPROC = ctypes.WINFUNCTYPE(
    wintypes.BOOL,
    wintypes.HMONITOR,
    wintypes.HDC,
    ctypes.POINTER(RECT),
    wintypes.LPARAM,
)


def enable_dpi_awareness() -> str:
    """Use physical pixels so screenshot and click coordinates agree."""
    try:
        # DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2 = -4
        if user32.SetProcessDpiAwarenessContext(ctypes.c_void_p(-4)):
            return "per-monitor-v2"
    except Exception:
        pass
    try:
        shcore = ctypes.windll.shcore
        # PROCESS_PER_MONITOR_DPI_AWARE = 2
        if shcore.SetProcessDpiAwareness(2) == 0:
            return "per-monitor"
    except Exception:
        pass
    try:
        if user32.SetProcessDPIAware():
            return "system"
    except Exception:
        pass
    return "unknown"


def _window_text(hwnd: int) -> str:
    length = user32.GetWindowTextLengthW(hwnd)
    if length <= 0:
        return ""
    buffer = ctypes.create_unicode_buffer(length + 1)
    user32.GetWindowTextW(hwnd, buffer, length + 1)
    return buffer.value


def _class_name(hwnd: int) -> str:
    buffer = ctypes.create_unicode_buffer(256)
    user32.GetClassNameW(hwnd, buffer, 256)
    return buffer.value


def _process_name(pid: int) -> str:
    handle = kernel32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, False, pid)
    if not handle:
        return ""
    try:
        size = wintypes.DWORD(32768)
        buffer = ctypes.create_unicode_buffer(size.value)
        if kernel32.QueryFullProcessImageNameW(handle, 0, buffer, ctypes.byref(size)):
            return os.path.basename(buffer.value)
    finally:
        kernel32.CloseHandle(handle)
    return ""


def _is_elevated_process() -> bool:
    try:
        token = wintypes.HANDLE()
        if not ctypes.windll.advapi32.OpenProcessToken(
            kernel32.GetCurrentProcess(), 0x0008, ctypes.byref(token)
        ):
            return False
        try:
            elevation = wintypes.DWORD()
            returned = wintypes.DWORD()
            # TokenElevation = 20
            ok = ctypes.windll.advapi32.GetTokenInformation(
                token,
                20,
                ctypes.byref(elevation),
                ctypes.sizeof(elevation),
                ctypes.byref(returned),
            )
            return bool(ok and elevation.value)
        finally:
            kernel32.CloseHandle(token)
    except Exception:
        return False


class WindowsBackend:
    def __init__(self) -> None:
        self.dpi_mode = enable_dpi_awareness()

    def status(self) -> dict[str, Any]:
        foreground = int(user32.GetForegroundWindow() or 0)
        return {
            "platform": "windows",
            "dpi_mode": self.dpi_mode,
            "elevated": _is_elevated_process(),
            "virtual_screen": self._virtual_screen(),
            "monitors": self._monitors(),
            "foreground_window": self._window_info(foreground) if foreground else None,
            "cursor": self._cursor_pos(),
        }

    def _virtual_screen(self) -> dict[str, int]:
        left = user32.GetSystemMetrics(SM_XVIRTUALSCREEN)
        top = user32.GetSystemMetrics(SM_YVIRTUALSCREEN)
        width = user32.GetSystemMetrics(SM_CXVIRTUALSCREEN)
        height = user32.GetSystemMetrics(SM_CYVIRTUALSCREEN)
        return {
            "left": int(left),
            "top": int(top),
            "right": int(left + width),
            "bottom": int(top + height),
            "width": int(width),
            "height": int(height),
        }

    def _monitors(self) -> list[dict[str, int]]:
        monitors: list[dict[str, int]] = []

        def callback(_monitor, _dc, rect_ptr, _lparam):
            monitors.append(rect_ptr.contents.as_dict())
            return True

        user32.EnumDisplayMonitors(None, None, MONITORENUMPROC(callback), 0)
        return monitors

    def _cursor_pos(self) -> dict[str, int]:
        point = wintypes.POINT()
        user32.GetCursorPos(ctypes.byref(point))
        return {"x": int(point.x), "y": int(point.y)}

    def _window_info(self, hwnd: int) -> dict[str, Any] | None:
        if not hwnd or not user32.IsWindow(hwnd):
            return None
        rect = RECT()
        user32.GetWindowRect(hwnd, ctypes.byref(rect))
        pid = wintypes.DWORD()
        user32.GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
        return {
            "handle": int(hwnd),
            "title": _window_text(hwnd),
            "class_name": _class_name(hwnd),
            "process_id": int(pid.value),
            "process_name": _process_name(int(pid.value)),
            "rect": rect.as_dict(),
            "visible": bool(user32.IsWindowVisible(hwnd)),
            "minimized": bool(user32.IsIconic(hwnd)),
            "foreground": int(user32.GetForegroundWindow() or 0) == int(hwnd),
        }

    def list_windows(self, include_untitled: bool = False) -> list[dict[str, Any]]:
        windows: list[dict[str, Any]] = []

        def callback(hwnd, _lparam):
            if user32.IsWindowVisible(hwnd):
                info = self._window_info(int(hwnd))
                if info and (include_untitled or info["title"].strip()):
                    # Skip tiny shell/helper windows unless explicitly requested.
                    if include_untitled or (
                        info["rect"]["width"] >= 80 and info["rect"]["height"] >= 40
                    ):
                        windows.append(info)
            return True

        user32.EnumWindows(WNDENUMPROC(callback), 0)
        windows.sort(key=lambda item: (not item["foreground"], item["title"].lower()))
        return windows

    def _find_window(self, handle: int | None, title_contains: str | None) -> dict[str, Any]:
        if handle:
            info = self._window_info(int(handle))
            if not info:
                raise ValueError(f"Window handle {handle} no longer exists")
            return info
        if title_contains:
            needle = title_contains.casefold()
            matches = [
                item
                for item in self.list_windows(include_untitled=True)
                if needle in item["title"].casefold()
            ]
            if not matches:
                raise ValueError(f"No visible window title contains: {title_contains}")
            if len(matches) > 1:
                exact = [m for m in matches if m["title"].casefold() == needle]
                if len(exact) == 1:
                    return exact[0]
                titles = "; ".join(m["title"] for m in matches[:8])
                raise ValueError(f"Multiple windows match '{title_contains}': {titles}")
            return matches[0]
        foreground = int(user32.GetForegroundWindow() or 0)
        info = self._window_info(foreground)
        if not info:
            raise ValueError("No foreground window is available")
        return info

    def focus_window(
        self, handle: int | None = None, title_contains: str | None = None
    ) -> dict[str, Any]:
        info = self._find_window(handle, title_contains)
        hwnd = int(info["handle"])
        if user32.IsIconic(hwnd):
            user32.ShowWindow(hwnd, SW_RESTORE)
        # AttachThreadInput improves SetForegroundWindow reliability.
        foreground = int(user32.GetForegroundWindow() or 0)
        current_thread = kernel32.GetCurrentThreadId()
        foreground_thread = user32.GetWindowThreadProcessId(foreground, None) if foreground else 0
        target_thread = user32.GetWindowThreadProcessId(hwnd, None)
        attached: list[int] = []
        try:
            for thread_id in {foreground_thread, target_thread}:
                if thread_id and thread_id != current_thread:
                    if user32.AttachThreadInput(current_thread, thread_id, True):
                        attached.append(thread_id)
            user32.BringWindowToTop(hwnd)
            user32.SetForegroundWindow(hwnd)
            user32.SetFocus(hwnd)
        finally:
            for thread_id in attached:
                user32.AttachThreadInput(current_thread, thread_id, False)
        time.sleep(0.15)
        return self._window_info(hwnd) or info

    def get_ui_tree(
        self,
        handle: int | None = None,
        title_contains: str | None = None,
        max_depth: int = 6,
        max_nodes: int = 500,
        include_offscreen: bool = False,
    ) -> dict[str, Any]:
        info = self._find_window(handle, title_contains)
        try:
            import uiautomation as auto
        except Exception as exc:
            return {
                "window": info,
                "ui_tree_available": False,
                "error": f"uiautomation is unavailable: {exc}",
                "nodes": [],
            }

        root = auto.GetRootControl()
        target = None
        for child in root.GetChildren():
            try:
                if int(child.NativeWindowHandle or 0) == int(info["handle"]):
                    target = child
                    break
            except Exception:
                continue
        if target is None:
            # Fall back to the foreground control's top-level ancestor.
            try:
                target = auto.ControlFromHandle(int(info["handle"]))
            except Exception:
                target = None
        if target is None:
            return {
                "window": info,
                "ui_tree_available": False,
                "error": "Could not find the window in the UI Automation tree",
                "nodes": [],
            }

        nodes: list[dict[str, Any]] = []
        truncated = False

        def visit(control: Any, depth: int) -> None:
            nonlocal truncated
            if len(nodes) >= max_nodes:
                truncated = True
                return
            try:
                is_offscreen = bool(control.IsOffscreen)
            except Exception:
                is_offscreen = False
            if is_offscreen and not include_offscreen and depth > 0:
                return
            try:
                rect = control.BoundingRectangle
                rect_dict = {
                    "left": int(rect.left),
                    "top": int(rect.top),
                    "right": int(rect.right),
                    "bottom": int(rect.bottom),
                    "width": int(rect.right - rect.left),
                    "height": int(rect.bottom - rect.top),
                    "center_x": int((rect.left + rect.right) / 2),
                    "center_y": int((rect.top + rect.bottom) / 2),
                }
            except Exception:
                rect_dict = None
            node: dict[str, Any] = {
                "depth": depth,
                "name": str(getattr(control, "Name", "") or "")[:500],
                "control_type": str(getattr(control, "ControlTypeName", "") or ""),
                "class_name": str(getattr(control, "ClassName", "") or ""),
                "automation_id": str(getattr(control, "AutomationId", "") or ""),
                "rect": rect_dict,
            }
            for attr, key in [
                ("IsEnabled", "enabled"),
                ("IsKeyboardFocusable", "keyboard_focusable"),
                ("HasKeyboardFocus", "has_keyboard_focus"),
                ("IsPassword", "is_password"),
            ]:
                try:
                    node[key] = bool(getattr(control, attr))
                except Exception:
                    pass
            # Never read password values. Other values can still be sensitive,
            # so only include short values from edit/document-like controls.
            if not node.get("is_password") and node["control_type"] in {
                "EditControl",
                "DocumentControl",
                "TextControl",
            }:
                try:
                    value = control.GetValuePattern().Value
                    if value:
                        node["value"] = str(value)[:1000]
                except Exception:
                    pass
            nodes.append(node)
            if depth >= max_depth:
                return
            try:
                children = control.GetChildren()
            except Exception:
                return
            for child in children:
                visit(child, depth + 1)
                if truncated:
                    return

        visit(target, 0)
        return {
            "window": info,
            "ui_tree_available": True,
            "node_count": len(nodes),
            "truncated": truncated,
            "nodes": nodes,
        }

    def capture_screen(
        self,
        monitor: int = 0,
        region: dict[str, int] | None = None,
        max_dimension: int = 1600,
        quality: int = 82,
    ) -> dict[str, Any]:
        if region:
            left = int(region["left"])
            top = int(region["top"])
            width = int(region["width"])
            height = int(region["height"])
        elif monitor == 0:
            screen = self._virtual_screen()
            left, top, width, height = (
                screen["left"],
                screen["top"],
                screen["width"],
                screen["height"],
            )
        else:
            monitors = self._monitors()
            if monitor < 1 or monitor > len(monitors):
                raise ValueError(f"Monitor {monitor} does not exist; found {len(monitors)}")
            item = monitors[monitor - 1]
            left, top, width, height = item["left"], item["top"], item["width"], item["height"]
        if width <= 0 or height <= 0 or width > 16384 or height > 16384:
            raise ValueError("Invalid capture size")

        screen_dc = user32.GetDC(None)
        if not screen_dc:
            raise OSError("GetDC failed")
        memory_dc = gdi32.CreateCompatibleDC(screen_dc)
        bitmap = gdi32.CreateCompatibleBitmap(screen_dc, width, height)
        old_bitmap = None
        try:
            if not memory_dc or not bitmap:
                raise OSError("Could not create capture bitmap")
            old_bitmap = gdi32.SelectObject(memory_dc, bitmap)
            if not gdi32.BitBlt(
                memory_dc, 0, 0, width, height, screen_dc, left, top, SRCCOPY | CAPTUREBLT
            ):
                raise ctypes.WinError()
            # GetDIBits requires the bitmap not to be selected into a DC.
            gdi32.SelectObject(memory_dc, old_bitmap)
            old_bitmap = None
            info = BITMAPINFO()
            info.bmiHeader.biSize = ctypes.sizeof(BITMAPINFOHEADER)
            info.bmiHeader.biWidth = width
            info.bmiHeader.biHeight = -height  # top-down
            info.bmiHeader.biPlanes = 1
            info.bmiHeader.biBitCount = 32
            info.bmiHeader.biCompression = BI_RGB
            buffer = ctypes.create_string_buffer(width * height * 4)
            lines = gdi32.GetDIBits(
                screen_dc,
                bitmap,
                0,
                height,
                buffer,
                ctypes.byref(info),
                DIB_RGB_COLORS,
            )
            if lines != height:
                raise OSError(f"GetDIBits returned {lines} of {height} lines")
            image = Image.frombuffer("RGBA", (width, height), buffer.raw, "raw", "BGRA", 0, 1)
            image = image.convert("RGB")
        finally:
            if old_bitmap:
                gdi32.SelectObject(memory_dc, old_bitmap)
            if bitmap:
                gdi32.DeleteObject(bitmap)
            if memory_dc:
                gdi32.DeleteDC(memory_dc)
            user32.ReleaseDC(None, screen_dc)

        original_size = image.size
        if max(image.size) > max_dimension:
            image.thumbnail((max_dimension, max_dimension), Image.Resampling.LANCZOS)
        output = io.BytesIO()
        image.save(output, format="JPEG", quality=quality, optimize=True)
        return {
            "mime_type": "image/jpeg",
            "data_base64": base64.b64encode(output.getvalue()).decode("ascii"),
            "capture_rect": {"left": left, "top": top, "width": width, "height": height},
            "original_size": {"width": original_size[0], "height": original_size[1]},
            "returned_size": {"width": image.width, "height": image.height},
            "coordinate_note": (
                "Click coordinates are physical screen pixels. If returned_size differs "
                "from original_size, scale image coordinates by original/returned and add "
                "capture_rect left/top."
            ),
        }

    def _absolute_mouse(self, x: int, y: int) -> tuple[int, int]:
        screen = self._virtual_screen()
        if not (
            screen["left"] <= x < screen["right"] and screen["top"] <= y < screen["bottom"]
        ):
            raise ValueError(f"Coordinates ({x}, {y}) are outside the virtual screen {screen}")
        dx = round((x - screen["left"]) * 65535 / max(1, screen["width"] - 1))
        dy = round((y - screen["top"]) * 65535 / max(1, screen["height"] - 1))
        return dx, dy

    def _send_inputs(self, inputs: list[INPUT]) -> None:
        if not inputs:
            return
        array = (INPUT * len(inputs))(*inputs)
        sent = user32.SendInput(len(inputs), array, ctypes.sizeof(INPUT))
        if sent != len(inputs):
            raise ctypes.WinError()

    def _mouse_input(
        self, flags: int, x: int | None = None, y: int | None = None, data: int = 0
    ) -> INPUT:
        dx = dy = 0
        if x is not None and y is not None:
            dx, dy = self._absolute_mouse(int(x), int(y))
            flags |= MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK
        return INPUT(
            INPUT_MOUSE,
            _InputUnion(mi=MOUSEINPUT(dx, dy, data & 0xFFFFFFFF, flags, 0, None)),
        )

    def click(
        self,
        x: int,
        y: int,
        button: str = "left",
        double: bool = False,
    ) -> dict[str, Any]:
        flags = {
            "left": (MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP),
            "right": (MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP),
            "middle": (MOUSEEVENTF_MIDDLEDOWN, MOUSEEVENTF_MIDDLEUP),
        }.get(button)
        if not flags:
            raise ValueError("button must be left, right, or middle")
        self._send_inputs([self._mouse_input(MOUSEEVENTF_MOVE, x, y)])
        time.sleep(0.05)
        for _ in range(2 if double else 1):
            self._send_inputs(
                [self._mouse_input(flags[0], x, y), self._mouse_input(flags[1], x, y)]
            )
            time.sleep(0.08)
        return {"clicked": {"x": x, "y": y, "button": button, "double": double}}

    def drag(
        self,
        start_x: int,
        start_y: int,
        end_x: int,
        end_y: int,
        duration_ms: int = 500,
        button: str = "left",
    ) -> dict[str, Any]:
        flags = {
            "left": (MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP),
            "right": (MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP),
            "middle": (MOUSEEVENTF_MIDDLEDOWN, MOUSEEVENTF_MIDDLEUP),
        }.get(button)
        if not flags:
            raise ValueError("button must be left, right, or middle")
        self._send_inputs([self._mouse_input(MOUSEEVENTF_MOVE, start_x, start_y)])
        self._send_inputs([self._mouse_input(flags[0], start_x, start_y)])
        steps = max(5, min(60, duration_ms // 16))
        try:
            for step in range(1, steps + 1):
                x = round(start_x + (end_x - start_x) * step / steps)
                y = round(start_y + (end_y - start_y) * step / steps)
                self._send_inputs([self._mouse_input(MOUSEEVENTF_MOVE, x, y)])
                time.sleep(duration_ms / 1000 / steps)
        finally:
            self._send_inputs([self._mouse_input(flags[1], end_x, end_y)])
        return {
            "dragged": {
                "start": {"x": start_x, "y": start_y},
                "end": {"x": end_x, "y": end_y},
                "button": button,
            }
        }

    def scroll(
        self,
        x: int,
        y: int,
        delta_y: int = -600,
        delta_x: int = 0,
    ) -> dict[str, Any]:
        inputs = [self._mouse_input(MOUSEEVENTF_MOVE, x, y)]
        if delta_y:
            inputs.append(self._mouse_input(MOUSEEVENTF_WHEEL, x, y, delta_y))
        if delta_x:
            inputs.append(self._mouse_input(MOUSEEVENTF_HWHEEL, x, y, delta_x))
        self._send_inputs(inputs)
        return {"scrolled": {"x": x, "y": y, "delta_x": delta_x, "delta_y": delta_y}}

    def type_text(self, text: str, press_enter: bool = False) -> dict[str, Any]:
        inputs: list[INPUT] = []
        # Send UTF-16 code units; this preserves Chinese and surrogate pairs.
        encoded = text.encode("utf-16-le")
        for offset in range(0, len(encoded), 2):
            unit = int.from_bytes(encoded[offset : offset + 2], "little")
            inputs.append(
                INPUT(
                    INPUT_KEYBOARD,
                    _InputUnion(ki=KEYBDINPUT(0, unit, KEYEVENTF_UNICODE, 0, None)),
                )
            )
            inputs.append(
                INPUT(
                    INPUT_KEYBOARD,
                    _InputUnion(
                        ki=KEYBDINPUT(
                            0, unit, KEYEVENTF_UNICODE | KEYEVENTF_KEYUP, 0, None
                        )
                    ),
                )
            )
            if len(inputs) >= 200:
                self._send_inputs(inputs)
                inputs.clear()
                time.sleep(0.01)
        if inputs:
            self._send_inputs(inputs)
        if press_enter:
            self.hotkey(["enter"])
        return {"typed_characters": len(text), "press_enter": press_enter}

    def hotkey(self, keys: list[str]) -> dict[str, Any]:
        virtual_keys = [_virtual_key(key) for key in keys]
        inputs: list[INPUT] = []
        for vk, extended in virtual_keys:
            flags = KEYEVENTF_EXTENDEDKEY if extended else 0
            inputs.append(
                INPUT(INPUT_KEYBOARD, _InputUnion(ki=KEYBDINPUT(vk, 0, flags, 0, None)))
            )
        for vk, extended in reversed(virtual_keys):
            flags = KEYEVENTF_KEYUP | (KEYEVENTF_EXTENDEDKEY if extended else 0)
            inputs.append(
                INPUT(INPUT_KEYBOARD, _InputUnion(ki=KEYBDINPUT(vk, 0, flags, 0, None)))
            )
        self._send_inputs(inputs)
        return {"hotkey": keys}

    def wait(self, seconds: float = 0.8) -> dict[str, Any]:
        time.sleep(seconds)
        return {"waited_seconds": seconds, "status": self.status()}


def _virtual_key(key: str) -> tuple[int, bool]:
    normalized = key.strip().lower().replace(" ", "")
    aliases = {
        "ctrl": "control",
        "ctl": "control",
        "alt": "menu",
        "win": "lwin",
        "windows": "lwin",
        "cmd": "lwin",
        "esc": "escape",
        "return": "enter",
        "del": "delete",
        "pgup": "prior",
        "pgdn": "next",
        "pageup": "prior",
        "pagedown": "next",
        "spacebar": "space",
    }
    normalized = aliases.get(normalized, normalized)
    extended = normalized in {
        "rcontrol",
        "rmenu",
        "lwin",
        "rwin",
        "insert",
        "delete",
        "home",
        "end",
        "prior",
        "next",
        "left",
        "up",
        "right",
        "down",
        "divide",
        "numlock",
    }
    special = {
        "backspace": 0x08,
        "tab": 0x09,
        "clear": 0x0C,
        "enter": 0x0D,
        "shift": 0x10,
        "control": 0x11,
        "menu": 0x12,
        "pause": 0x13,
        "capital": 0x14,
        "capslock": 0x14,
        "escape": 0x1B,
        "space": 0x20,
        "prior": 0x21,
        "next": 0x22,
        "end": 0x23,
        "home": 0x24,
        "left": 0x25,
        "up": 0x26,
        "right": 0x27,
        "down": 0x28,
        "select": 0x29,
        "print": 0x2A,
        "execute": 0x2B,
        "snapshot": 0x2C,
        "printscreen": 0x2C,
        "insert": 0x2D,
        "delete": 0x2E,
        "help": 0x2F,
        "lwin": 0x5B,
        "rwin": 0x5C,
        "apps": 0x5D,
        "multiply": 0x6A,
        "add": 0x6B,
        "separator": 0x6C,
        "subtract": 0x6D,
        "decimal": 0x6E,
        "divide": 0x6F,
        "numlock": 0x90,
        "scroll": 0x91,
        "lshift": 0xA0,
        "rshift": 0xA1,
        "lcontrol": 0xA2,
        "rcontrol": 0xA3,
        "lmenu": 0xA4,
        "rmenu": 0xA5,
        ";": 0xBA,
        "=": 0xBB,
        ",": 0xBC,
        "-": 0xBD,
        ".": 0xBE,
        "/": 0xBF,
        "`": 0xC0,
        "[": 0xDB,
        "\\": 0xDC,
        "]": 0xDD,
        "'": 0xDE,
    }
    if normalized in special:
        return special[normalized], extended
    if len(normalized) == 1 and normalized.isalnum():
        return ord(normalized.upper()), False
    if normalized.startswith("f") and normalized[1:].isdigit():
        number = int(normalized[1:])
        if 1 <= number <= 24:
            return 0x70 + number - 1, False
    if normalized.startswith("numpad") and normalized[6:].isdigit():
        number = int(normalized[6:])
        if 0 <= number <= 9:
            return 0x60 + number, False
    raise ValueError(f"Unsupported key: {key}")
