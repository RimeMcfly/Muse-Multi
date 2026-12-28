# Security notes

Muse Multi-Account Desktop keeps several Muse accounts signed in and can optionally let Muse read and control the Windows desktop. Treat the app data and desktop-control token as sensitive.

## Accounts

- Each account uses a separate persistent Electron session partition.
- The app stores account names and avatar images in `accounts.json` under Electron user data. It does not store passwords.
- Deleting an account clears that session's storage, cache, and auth cache.
- Remote Muse pages run with `nodeIntegration: false`, `contextIsolation: true`, and `sandbox: true`.
- External links open in the system browser. Muse and known sign-in popups open in a child window using the same account session.
- Permissions are denied by default. For `muse.ai` only, notifications, fullscreen, sanitized clipboard write, and microphone/camera media requests are allowed. Geolocation, MIDI, pointer lock, display capture, and other permissions are denied.

## Desktop control

- The MCP service binds only to `127.0.0.1:8765`.
- Use Tailscale Serve inside a private tailnet. Do not use Tailscale Funnel or a public tunnel.
- The bearer token is generated locally and encrypted with Windows DPAPI. It is sent only from the Python sidecar to the Electron main process when you click **Copy token**; it is not exposed to the renderer or written to logs.
- Never paste the token into chat, source code, GitHub, screenshots, or logs. Rotate it if it may have leaked.
- Control is off by default and resets to read-only on each launch.
- Optional per-action confirmation uses a native dialog.
- Emergency stop: `Ctrl + Alt + Shift + F12`.
- Run as administrator only when a target app requires it.
- Review `%APPDATA%\MuseMultiAccountDesktop\logs\service.log` after sessions. Typed text is logged only by character count.
