# Muse Multi-Account Desktop

**Muse 多账号桌面版**

A Windows app for using several Muse accounts side by side, with a built-in
desktop-control service so Muse can see this computer's screen, read window
contents, and operate the mouse and keyboard when you allow it.

## Download and install

1. Open the repository's **Releases** page.
2. Download `Muse-Multi-Account-Desktop-Setup-1.0.0.exe`.
3. Run the installer.

The installer is not code-signed yet, so Windows SmartScreen may ask for
confirmation. The app icon — blue M above a white account-list card with three rows —
has one transparent version used by the taskbar, Start tile, shortcuts
and installer alike.

## Multiple accounts

- The window frame and account rail follow the appearance chosen in Muse settings.
- Account avatars are stacked on the left. Click one to switch accounts.
- Every account has its own persistent session, so accounts stay signed in at the same time.
- Click **+** to add an account.
- Right-click an avatar to rename it, choose a local avatar, restore the automatic avatar, reload, or delete the account.
- Back, forward, and reload buttons are at the bottom left.
- Shortcuts: `Ctrl+R` reload, `Alt+←/→` back/forward, `Ctrl+Tab` next account, `Ctrl+1`–`Ctrl+9` switch accounts.

The app stores account names and avatar images only. It does not store passwords.

## Desktop control

Click **桌面 (Desktop)** in the left rail to open the desktop-control panel.

- The service starts with the app and listens only on this computer
  (`http://127.0.0.1:8765/mcp`). Nothing outside can reach it until you open
  the secure channel below.
- **允许 Rime 操控 (Allow control)** is your local switch. Off means Muse can
  look (screenshot, window list, UI tree) but cannot click, type, or switch
  windows. The switch is remembered between launches.
- Emergency stop: `Ctrl+Alt+Shift+F12` turns control off immediately.
- The **connection token** is the password for the service. Copy it from the
  panel and give it to Muse together with the address. Do not share it with
  anyone else; you can rotate it in the panel at any time.

### Let Muse connect from outside (Tailscale)

1. Install [Tailscale](https://tailscale.com/download/windows) and sign in.
2. In the panel, click **开启通道 (Open the channel)**. This runs
   `tailscale serve --bg 8765`, exposing the local service only inside your
   own tailnet over HTTPS.
3. Copy the channel address (`https://<your-pc>.<tailnet>.ts.net/mcp`) and
   the connection token, and give both to Muse.

## Development

```powershell
npm ci
python -m pip install -r requirements-build.txt
python scripts/generate_icon.py
npm start
```

Build the desktop-control sidecar and the Windows installer:

```powershell
python -m PyInstaller --noconfirm --clean --onefile `
  --name MuseMultiAccountDesktopService `
  --distpath backend --workpath build/pyinstaller --specpath build `
  --collect-all uiautomation --collect-all comtypes service_main.py
npm run dist:win
```

Run the tests:

```powershell
npm run check
python -m unittest discover -s tests -v
```

---

# Muse 多账号桌面版

一个 Windows 应用：同时使用多个 Muse 账号，并内置桌面控制服务——你允许时，
Muse 能看这台电脑的桌面、读窗口内容、操控鼠标和键盘。

## 下载安装

1. 打开仓库的 **Releases** 页面。
2. 下载 `Muse-Multi-Account-Desktop-Setup-1.0.0.exe`。
3. 双击安装。

安装包暂时没有代码签名，Windows SmartScreen 可能弹出确认。应用图标是蓝色 M 加白色账号列表卡片（三行头像加三条横线），透明底，
任务栏、磁贴、快捷方式和安装包统一用同一个图标。

## 多账号

- 软件边框和左侧账号栏会跟随 Muse 设置里的深色/浅色外观。
- 左侧竖排账号头像，点头像切换账号。
- 每个账号独立保存登录状态，可以同时登录多个 Muse 账号。
- 点 **+** 添加账号。
- 右键头像可以重命名、选择本地头像、恢复自动头像、重新加载或删除账号。
- 左下角有后退、前进、刷新按钮。
- 快捷键：`Ctrl+R` 刷新，`Alt+←/→` 后退/前进，`Ctrl+Tab` 切换下一个账号，`Ctrl+1`–`Ctrl+9` 按顺序切换账号。

应用只保存账号名称和头像，不保存密码。

## 桌面控制

点左侧栏的 **桌面** 按钮，打开桌面控制面板。

- 服务随应用一起启动，只在这台电脑本机运行（`http://127.0.0.1:8765/mcp`）。
  没开启下面的安全通道之前，外面连不进来。
- **允许 Rime 操控** 是你本地的开关。关掉时 Muse 只能看（截图、窗口列表、
  控件树），不能点击、打字、切窗口。开关状态会被记住，下次打开还是上次的样子。
- 急停：`Ctrl+Alt+Shift+F12`，按一下立刻关掉操控。
- **连接令牌** 就是连接密码。没有它谁都连不上。在面板里复制，把它和地址
  一起给 Muse。不要发给别人；随时可以在面板里更换。

### 让 Muse 从外面连进来（Tailscale）

1. 安装 [Tailscale](https://tailscale.com/download/windows) 并登录你的账号。
2. 在面板里点 **开启通道**。这一步会把本机服务接到你的 Tailscale
   安全通道上，只有你自己账号下的设备能进来。
3. 复制通道地址和连接令牌，一起给 Muse。

## 开发

```powershell
npm ci
python -m pip install -r requirements-build.txt
python scripts/generate_icon.py
npm start
```

构建桌面控制服务和 Windows 安装包：

```powershell
python -m PyInstaller --noconfirm --clean --onefile `
  --name MuseMultiAccountDesktopService `
  --distpath backend --workpath build/pyinstaller --specpath build `
  --collect-all uiautomation --collect-all comtypes service_main.py
npm run dist:win
```

运行测试：

```powershell
npm run check
python -m unittest discover -s tests -v
```
