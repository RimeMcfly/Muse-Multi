# Security notes

## Accounts

- Each Muse account uses a separate persistent Electron session.
- The app stores account names and avatar images in `accounts.json`. It does not store passwords.
- Deleting an account clears that account session's storage, cache, and auth cache.
- Muse pages run with `nodeIntegration: false`, `contextIsolation: true`, and `sandbox: true`.
- External links open in the system browser. Muse and known sign-in popups use the same account session.
- Permissions are denied by default. For `muse.ai` only, notifications, fullscreen, sanitized clipboard write, and microphone/camera media requests are allowed.

## Desktop control

- The desktop-control service binds to `127.0.0.1:8765` only. It is not
  reachable from the network unless you explicitly open the Tailscale Serve
  channel in the panel, which exposes it over HTTPS inside your own tailnet.
- Every MCP request must carry the connection token as a Bearer credential.
  The token is generated locally, encrypted at rest with Electron
  `safeStorage` (DPAPI on Windows), passed to the service process over stdin,
  and never written to logs or shown in the UI. Copying it puts it on the
  clipboard only when you click the button. Rotating it invalidates the old
  token immediately.
- Read tools (status, window list, UI tree, screenshot) work while the
  service runs. Control tools (focus, click, drag, scroll, type, hotkey)
  additionally require the local **Allow control** switch in the panel.
  The switch is persisted; the emergency hotkey `Ctrl+Alt+Shift+F12` turns
  it off immediately. An optional confirm-each-action mode asks locally
  before every control action.
- UI tree reads never return password field values. Typed text is logged by
  character count only, never by content.
- Requests with a non-local `Origin` header are rejected, and request bodies
  are size-capped.
