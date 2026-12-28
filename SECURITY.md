# Security notes

- Each Muse account uses a separate persistent Electron session.
- The app stores account names and avatar images in `accounts.json`. It does not store passwords.
- Deleting an account clears that account session's storage, cache, and auth cache.
- Muse pages run with `nodeIntegration: false`, `contextIsolation: true`, and `sandbox: true`.
- External links open in the system browser. Muse and known sign-in popups use the same account session.
- Permissions are denied by default. For `muse.ai` only, notifications, fullscreen, sanitized clipboard write, and microphone/camera media requests are allowed.
