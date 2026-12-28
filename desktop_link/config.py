from __future__ import annotations

import base64
import ctypes
import json
import os
import secrets
import sys
from ctypes import wintypes
from dataclasses import dataclass
from pathlib import Path


APP_NAME = "MuseMultiAccountDesktop"
DEFAULT_PORT = 8765


def app_data_dir() -> Path:
    if sys.platform == "win32":
        base = Path(os.environ.get("APPDATA", Path.home() / "AppData" / "Roaming"))
    else:
        base = Path(os.environ.get("XDG_CONFIG_HOME", Path.home() / ".config"))
    path = base / APP_NAME
    path.mkdir(parents=True, exist_ok=True)
    return path


class _DataBlob(ctypes.Structure):
    _fields_ = [("cbData", wintypes.DWORD), ("pbData", ctypes.POINTER(ctypes.c_ubyte))]


def _dpapi(data: bytes, *, protect: bool) -> bytes:
    if sys.platform != "win32":
        raise OSError("DPAPI is only available on Windows")
    crypt32 = ctypes.windll.crypt32
    kernel32 = ctypes.windll.kernel32
    buffer = (ctypes.c_ubyte * len(data)).from_buffer_copy(data)
    source = _DataBlob(len(data), ctypes.cast(buffer, ctypes.POINTER(ctypes.c_ubyte)))
    destination = _DataBlob()
    func = crypt32.CryptProtectData if protect else crypt32.CryptUnprotectData
    # CRYPTPROTECT_UI_FORBIDDEN = 0x1
    ok = func(
        ctypes.byref(source),
        None,
        None,
        None,
        None,
        0x1,
        ctypes.byref(destination),
    )
    if not ok:
        raise ctypes.WinError()
    try:
        return ctypes.string_at(destination.pbData, destination.cbData)
    finally:
        kernel32.LocalFree(destination.pbData)


def _encode_token(token: str) -> dict:
    raw = token.encode("utf-8")
    if sys.platform == "win32":
        return {
            "token_dpapi_b64": base64.b64encode(_dpapi(raw, protect=True)).decode("ascii")
        }
    # Development/test fallback only. The shipped app is Windows-only.
    return {"token_plain_dev": token}


def _decode_token(payload: dict) -> str | None:
    encoded = payload.get("token_dpapi_b64")
    if encoded:
        return _dpapi(base64.b64decode(encoded), protect=False).decode("utf-8")
    plain = payload.get("token_plain_dev")
    return plain if isinstance(plain, str) and plain else None


@dataclass
class AppConfig:
    port: int = DEFAULT_PORT
    token: str = ""

    @classmethod
    def load(cls) -> "AppConfig":
        path = app_data_dir() / "config.json"
        payload: dict = {}
        if path.exists():
            try:
                payload = json.loads(path.read_text(encoding="utf-8"))
            except (OSError, json.JSONDecodeError):
                payload = {}
        port = payload.get("port", DEFAULT_PORT)
        if not isinstance(port, int) or not 1024 <= port <= 65535:
            port = DEFAULT_PORT
        token = None
        try:
            token = _decode_token(payload)
        except Exception:
            token = None
        config = cls(port=port, token=token or secrets.token_urlsafe(32))
        if not token:
            config.save()
        return config

    def rotate_token(self) -> str:
        self.token = secrets.token_urlsafe(32)
        self.save()
        return self.token

    def save(self) -> None:
        path = app_data_dir() / "config.json"
        payload = {"port": self.port, **_encode_token(self.token)}
        temp = path.with_suffix(".tmp")
        temp.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
        temp.replace(path)
