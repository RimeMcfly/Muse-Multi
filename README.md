# Muse Multi-Account Desktop

**Muse 多账号桌面版**

A Windows desktop app for using several Muse accounts side by side, with an optional local desktop-control service.

## Download and install

1. Open the repository's **Releases** page.
2. Download `Muse-Multi-Account-Desktop-Setup-1.0.0.exe`.
3. Run the installer. It installs for the current user and creates desktop and Start menu shortcuts.

The installer is not code-signed yet, so Windows SmartScreen may ask for confirmation.

The app icon has light and dark versions and follows the Windows theme.

## Multiple Muse accounts

- Account avatars are stacked vertically on the left. Click an avatar to switch accounts.
- Every account has its own persistent Electron session, so accounts stay signed in at the same time.
- Click **+** to add an account, then sign in inside that account's page.
- Right-click an avatar to rename it, choose a local avatar, restore the automatic avatar, reload, or delete the account.
- Use the back, forward, and reload buttons at the bottom of the account rail. Shortcuts: `Ctrl+R` reload, `Alt+←/→` back/forward, `Ctrl+Tab` next account, and `Ctrl+1`–`Ctrl+9` switch accounts.
- After sign-in, the app tries to detect the Muse avatar from the page. If detection fails, it shows an initial-letter placeholder.

Account names and avatar images are stored in the app's user-data folder. Passwords are not stored by this app; sign-in state is kept by each account's Electron session.

## Desktop control

The bottom-left button opens the desktop-control panel.

1. Click **启动服务 / Start service**. The MCP service listens only on `127.0.0.1:8765`.
2. Install and sign in to Tailscale on Windows.
3. Click **启用 Serve / Enable Serve**. This publishes the local port only inside your tailnet over HTTPS. It does not use Funnel or expose the service to the public internet.
4. Send the `https://...ts.net` address to Muse. Do not send the connection token in chat.
5. Copy the token from the panel and paste it only into Muse's secure credential card.
6. Leave control off for read-only checks. Turn on **允许 Muse 操控** only when you want clicks, typing, and shortcuts.

Emergency stop: `Ctrl + Alt + Shift + F12`.

Desktop tools include window listing, UI Automation trees, screenshots, focus, click, drag, scroll, Unicode typing, hotkeys, and wait/verify.

## Development

Requirements: Node.js 24, Python 3.12, Windows 10/11 for real desktop-control testing.

```powershell
npm ci
python -m pip install -r requirements-build.txt
npm start
```

Build the sidecar and installer on Windows:

```powershell
python -m PyInstaller --noconfirm --clean --onefile --name MuseMultiAccountDesktopService --distpath backend --workpath build/pyinstaller --specpath build --collect-all uiautomation --collect-all comtypes service_main.py
python scripts/generate_icon.py
npm run dist:win
```

The GitHub Actions workflow does the same on `windows-latest`, uploads the installer as an artifact, and creates or updates the `v1.0.0` release on manual runs or the `v1.0.0` tag.

The old Tkinter entry point was removed. `service_main.py` is now the desktop-control sidecar used by Electron. `muse_client/` contains the Muse-side MCP client template used after the Tailscale address and token are connected.

---

# Muse 多账号桌面版

一个 Windows 桌面应用：左侧竖排多个 Muse 账号头像，点击切换；每个账号独立登录、同时保持在线。还带一个可选的本地桌面控制服务。

## 下载安装

1. 打开仓库的 **Releases** 页面。
2. 下载 `Muse-Multi-Account-Desktop-Setup-1.0.0.exe`。
3. 双击安装。默认装到当前用户，并创建桌面和开始菜单快捷方式。

安装包暂时没有代码签名，Windows SmartScreen 可能弹出确认。

应用图标有浅色和深色两种，会随 Windows 主题自动切换。

## 多账号

- 左侧竖排账号头像，点头像切换账号。
- 每个账号使用独立的持久 Electron session，可以同时登录多个 Muse 账号。
- 点 **+** 添加账号，然后在该账号页面里登录。
- 右键头像可以重命名、选择本地头像、恢复自动头像、重新加载或删除账号。
- 左侧底部有后退、前进、刷新按钮。快捷键：`Ctrl+R` 刷新，`Alt+←/→` 后退/前进，`Ctrl+Tab` 切换下一个账号，`Ctrl+1`–`Ctrl+9` 按顺序切换账号。
- 登录后会自动尝试识别 Muse 头像；识别不到时显示账号名首字。

应用只保存账号名称和头像，不保存密码。登录状态保存在各账号自己的 Electron session 里。

## 桌面控制

左下角按钮打开桌面控制面板。

1. 点“启动服务”。MCP 服务只监听 `127.0.0.1:8765`。
2. 在 Windows 安装并登录 Tailscale。
3. 点“启用 Serve”。这只会在你的 tailnet 内用 HTTPS 发布本机端口，不使用 Funnel，也不暴露到公网。
4. 把 `https://...ts.net` 地址发给 Muse。不要把连接令牌发到聊天里。
5. 从面板复制令牌，只粘贴进 Muse 的安全凭据卡片。
6. 只读检查时不要打开操控。需要点击、输入和快捷键时，再打开“允许 Muse 操控”。

急停：`Ctrl + Alt + Shift + F12`。

桌面工具包括窗口列表、UI Automation 控件树、截图、切换窗口、点击、拖拽、滚动、中文输入、快捷键和等待验证。

## 开发

需要 Node.js 24、Python 3.12；真实桌面控制需要在 Windows 10/11 上测试。

```powershell
npm ci
python -m pip install -r requirements-build.txt
npm start
```

GitHub Actions 会在 `windows-latest` 上构建 Python sidecar、生成图标、打包 NSIS 安装包并上传 artifact；手动运行或推送 `v1.0.0` 标签时会创建或更新 Release。

旧 Tkinter 入口已删除。现在由 Electron 界面加 `service_main.py` sidecar 组成。`muse_client/` 保留 Muse 侧 MCP 客户端模板。
