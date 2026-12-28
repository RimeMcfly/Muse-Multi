# Muse Multi-Account Desktop

**Muse 多账号桌面版**

A simple Windows app for using several Muse accounts side by side.

## Download and install

1. Open the repository's **Releases** page.
2. Download `Muse-Multi-Account-Desktop-Setup-1.0.0.exe`.
3. Run the installer.

The installer is not code-signed yet, so Windows SmartScreen may ask for confirmation. The app icon has one transparent version used by the taskbar, Start tile, shortcuts and installer alike.

## Use

- The window frame and account rail follow the appearance chosen in Muse settings.
- Account avatars are stacked on the left. Click one to switch accounts.
- Every account has its own persistent session, so accounts stay signed in at the same time.
- Click **+** to add an account.
- Right-click an avatar to rename it, choose a local avatar, restore the automatic avatar, reload, or delete the account.
- Back, forward, and reload buttons are at the bottom left.
- Shortcuts: `Ctrl+R` reload, `Alt+←/→` back/forward, `Ctrl+Tab` next account, `Ctrl+1`–`Ctrl+9` switch accounts.

The app stores account names and avatar images only. It does not store passwords.

## Development

```powershell
npm ci
python scripts/generate_icon.py
npm start
```

Build the Windows installer:

```powershell
npm run dist:win
```

---

# Muse 多账号桌面版

一个简单的 Windows 应用，用来同时使用多个 Muse 账号。

## 下载安装

1. 打开仓库的 **Releases** 页面。
2. 下载 `Muse-Multi-Account-Desktop-Setup-1.0.0.exe`。
3. 双击安装。

安装包暂时没有代码签名，Windows SmartScreen 可能弹出确认。应用图标为透明底，任务栏、磁贴、快捷方式和安装包统一用同一个图标。

## 使用

- 软件边框和左侧账号栏会跟随 Muse 设置里的深色/浅色外观。
- 左侧竖排账号头像，点头像切换账号。
- 每个账号独立保存登录状态，可以同时登录多个 Muse 账号。
- 点 **+** 添加账号。
- 右键头像可以重命名、选择本地头像、恢复自动头像、重新加载或删除账号。
- 左下角有后退、前进、刷新按钮。
- 快捷键：`Ctrl+R` 刷新，`Alt+←/→` 后退/前进，`Ctrl+Tab` 切换下一个账号，`Ctrl+1`–`Ctrl+9` 按顺序切换账号。

应用只保存账号名称和头像，不保存密码。

## 开发

```powershell
npm ci
python scripts/generate_icon.py
npm start
```

构建 Windows 安装包：

```powershell
npm run dist:win
```
