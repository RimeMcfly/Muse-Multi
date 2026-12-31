# Muse Multi

**Muse Multi**

A Windows app for using several Muse accounts side by side, with a built-in
desktop-control service so Muse can see this computer's screen, read window
contents, and operate the mouse and keyboard when you allow it.

## Download and install

1. Open the repository's **Releases** page.
2. Download `Muse-Multi-Setup-1.2.0.exe`.
3. Run the installer.

The installer is not code-signed yet, so Windows SmartScreen may ask for
confirmation. The app icon — blue M above a white account-list card with three rows —
has one transparent version used by the taskbar, Start tile, shortcuts
and installer alike.

## Multiple accounts

- The window frame and account rail follow the appearance chosen in Muse settings.
- Account avatars are stacked on the left. Click one to switch accounts.
- Every account has its own persistent session and stays online at the same time:
  all accounts load together and keep their live connection in the background,
  so switching is instant — no reload, no sign-out.
- Click **+** to add an account.
- Right-click an avatar to rename it, choose a local avatar, restore the automatic avatar, reload, or delete the account.
- The rail shows each account's user avatar, re-read from Muse so it follows
  profile-picture changes. In the desktop panel, **头像显示用户头像** switches
  the rail between user avatars and initial letters.
- Back, forward, and reload buttons are at the bottom left.
- Shortcuts: `Ctrl+R` reload, `Alt+←/→` back/forward, `Ctrl+Tab` next account, `Ctrl+1`–`Ctrl+9` switch accounts.
- Closing the window keeps the app in the system tray by default (accounts
  stay online, desktop control keeps running); the first close asks, and the
  desktop panel has a **关闭窗口后保留在后台** switch. Click the tray icon to
  restore the window, right-click it to quit. When a reply arrives while the
  window is not in front, the taskbar icon flashes.

The app stores account names and avatar images only. It does not store passwords.

## Desktop control

Click **桌面 (Desktop)** in the left rail to open the desktop-control panel.
Every account's Muse uses the same channel, address and token — control is
not limited to one named Muse.

- The service starts with the app and listens only on this computer
  (`http://127.0.0.1:8765/mcp`). Nothing outside can reach it until you open
  the secure channel below.
- **允许 Muse 操控 (Allow control)** is your local switch. Off means Muse can
  look (screenshot, window list, UI tree) but cannot click, type, or switch
  windows. The switch is remembered between launches.
- Emergency stop: `Ctrl+Alt+F12` turns control off immediately. If another
  app already owns that shortcut, the panel says so and the **立即急停**
  button (or turning the switch off) still works.
- The **connection token** is the password for the service. Copy it from the
  panel and give it to Muse together with the address. Do not share it with
  anyone else; you can rotate it in the panel at any time.

### First-time setup: let Muse connect from outside (Tailscale)

Muse runs in the cloud and this app runs on your computer, so they need a
private channel between them. Tailscale provides that channel; only devices
signed in to your own Tailscale account can use it. This setup is done once.

1. Install the app above, open it, click **桌面 (Desktop)** in the left rail,
   and turn on **允许 Muse 操控 (Allow control)**.
2. Install [Tailscale](https://tailscale.com/download/windows) and sign in
   with your account. Tailscale starts automatically with Windows afterwards.
3. Back in the panel, click **开启通道 (Open the channel)**. This runs
   `tailscale serve --bg 8765`, exposing the local service only inside your
   own tailnet over HTTPS. The channel stays open across reboots.
4. Copy the channel address (`https://<your-pc>.<tailnet>.ts.net/mcp`) from
   the panel and send it to Muse. It is the address of this computer inside
   your private channel.
5. When Muse asks for the connection token, paste the token copied from the
   panel into the secure entry Muse provides. The token is the password;
   do not post it in chat or share it with anyone else.

### Everyday use

- No setup is repeated after rebooting. Tailscale starts with Windows, the
  channel, address, token, and the allow-control switch all stay as they were.
- Just open this app; the desktop-control service starts with it and Muse can
  connect. If the app is closed, Muse cannot see or control the desktop.
- To stop control at any moment, press `Ctrl+Alt+F12` or turn off
  **允许 Muse 操控** in the panel. Muse can then only look, not act.
- If Muse cannot connect, check in order: this app is open, the panel shows
  the service running, Tailscale is signed in and connected, and the channel
  address in the panel matches the one Muse has. Rotating the token in the
  panel means Muse needs the new token before it can connect again.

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
  --name MuseMultiService `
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

# Muse Multi

一个 Windows 应用：同时使用多个 Muse 账号，并内置桌面控制服务——你允许时，
Muse 能看这台电脑的桌面、读窗口内容、操控鼠标和键盘。

## 下载安装

1. 打开仓库的 **Releases** 页面。
2. 下载 `Muse-Multi-Setup-1.2.0.exe`。
3. 双击安装。

安装包暂时没有代码签名，Windows SmartScreen 可能弹出确认。应用图标是蓝色 M 加白色账号列表卡片（三行头像加三条横线），透明底，
任务栏、磁贴、快捷方式和安装包统一用同一个图标。

## 多账号

- 软件边框和左侧账号栏会跟随 Muse 设置里的深色/浅色外观。
- 左侧竖排账号头像，点头像切换账号。
- 每个账号独立保存登录状态，所有账号同时在线：打开软件就全部加载，后台保持
  连接，切换瞬间完成，不刷新、不掉线。
- 点 **+** 添加账号。
- 右键头像可以重命名、选择本地头像、恢复自动头像、重新加载或删除账号。
- 左侧显示每个账号的用户头像，会从 Muse 实时重读、跟着换头像更新。
  桌面面板里有 **头像显示用户头像** 开关，可切换成只显示首字母。
- 左下角有后退、前进、刷新按钮。
- 快捷键：`Ctrl+R` 刷新，`Alt+←/→` 后退/前进，`Ctrl+Tab` 切换下一个账号，`Ctrl+1`–`Ctrl+9` 按顺序切换账号。
- 点窗口右上角的 × 默认保留在系统托盘后台（账号保持在线、桌面控制继续运行），
  第一次关闭会弹窗问，桌面面板里有 **关闭窗口后保留在后台** 开关。点托盘图标
  恢复窗口，右键托盘退出。窗口不在前台时有新回复，任务栏图标会闪烁提醒。

应用只保存账号名称和头像，不保存密码。

## 桌面控制

点左侧栏的 **桌面** 按钮，打开桌面控制面板。每个账号的 Muse 共用同一条
通道、同一个地址和令牌，不是只有某一个 Muse 能操控。

- 服务随应用一起启动，只在这台电脑本机运行（`http://127.0.0.1:8765/mcp`）。
  没开启下面的安全通道之前，外面连不进来。
- **允许 Muse 操控** 是你本地的开关。关掉时 Muse 只能看（截图、窗口列表、
  控件树），不能点击、打字、切窗口。开关状态会被记住，下次打开还是上次的样子。
- 急停：`Ctrl+Alt+F12`，按一下立刻关掉操控。如果这个快捷键被其他软件
  占用，面板会提示，仍可用面板里的“立即急停”按钮或关掉开关。
- **连接令牌** 就是连接密码。没有它谁都连不上。在面板里复制，把它和地址
  一起给 Muse。不要发给别人；随时可以在面板里更换。

### 第一次设置：让 Muse 从外面连进来（Tailscale）

Muse 在云端，这个应用在你的电脑里，中间需要一条私密通道。Tailscale
就是修这条通道的免费软件，只有登录了你自己 Tailscale 账号的设备能进来。
下面的设置只需要做一次。

1. 安装上面的应用并打开，点左侧栏的 **桌面**，打开 **允许 Muse 操控**。
2. 安装 [Tailscale](https://tailscale.com/download/windows) 并登录你的账号。
   之后 Tailscale 会随 Windows 开机自动启动。
3. 回到面板，点 **开启通道**。这一步把本机服务接到你的 Tailscale
   安全通道上，通道重启电脑后也一直留着。
4. 在面板里复制通道地址（形如 `https://<你的电脑>.<账号>.ts.net/mcp`），
   发给 Muse。这是你的电脑在这条私密通道里的门牌号。
5. Muse 会给你一个安全输入框，把面板里复制的连接令牌粘进去。
   令牌相当于钥匙，不要发在聊天里，也不要给别人。

### 平时使用

- 重启电脑不用重新设置。Tailscale 开机自动启动，通道、地址、令牌和
  “允许操控”开关都保持原样。
- 平时只要打开这个应用，桌面控制服务随之启动，Muse 就能连进来。
  应用关掉时，Muse 看不到也操控不了桌面。
- 想立刻停下操控，按 `Ctrl+Alt+F12`，或在面板里关掉
  **允许 Muse 操控**。关掉后 Muse 只能看，不能动手。
- Muse 连不上时依次检查：这个应用开着、面板显示服务运行中、
  Tailscale 已登录且已连接、面板里的通道地址和 Muse 那边的一致。
  在面板里更换令牌后，要把新令牌给 Muse 才能再连上。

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
  --name MuseMultiService `
  --distpath backend --workpath build/pyinstaller --specpath build `
  --collect-all uiautomation --collect-all comtypes service_main.py
npm run dist:win
```

运行测试：

```powershell
npm run check
python -m unittest discover -s tests -v
```
