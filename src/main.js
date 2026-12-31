const {
  app,
  BrowserWindow,
  WebContentsView,
  clipboard,
  Menu,
  dialog,
  ipcMain,
  globalShortcut,
  nativeImage,
  nativeTheme,
  Notification,
  Tray,
  safeStorage,
  session,
  shell,
} = require('electron');
const crypto = require('node:crypto');
const { ServiceClient } = require('./service-client');
const {
  DOWNLOAD_URL: TAILSCALE_DOWNLOAD_URL,
  getTailscaleStatus,
  enableTailscaleServe,
  enableTailscaleServeAsAdmin,
} = require('./tailscale');
const fs = require('node:fs');
const path = require('node:path');

const MUSE_URL = 'https://muse.ai/';
const RAIL_WIDTH = 76;
const AUTH_HOSTS = new Set([
  'accounts.google.com',
  'login.microsoftonline.com',
  'appleid.apple.com',
  'auth.openai.com',
  'accountscenter.facebook.com',
  'www.facebook.com',
  'auth.meta.com',
]);

// All accounts stay online at once: never let Chromium background or
// timer-throttle an account just because another account is in front.
// Switching only changes which view is on top; nothing reloads.
app.commandLine.appendSwitch('disable-renderer-backgrounding');
app.commandLine.appendSwitch('disable-background-timer-throttling');
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');

let mainWindow = null;
let shellView = null;
let accounts = [];
let activeAccountId = null;
let modalOpen = false;
const accountViews = new Map();
const smokeArg = process.argv.find((arg) => arg.startsWith('--smoke-test='));
const smokeDir = smokeArg ? smokeArg.slice('--smoke-test='.length) : null;
const configuredSessions = new Set();
const avatarTimers = new Map();
const accountHttpStatus = new Map();
const loginInProgress = new Set();
let panelOpen = false;
let desktopSettings = {
  allowControl: false, confirmEachAction: false, showUserAvatar: true,
  closeToBackground: true, closeChoiceMade: false,
  lastTheme: null, lastThemeSource: null,
};
// Tray / close-to-background / taskbar-flash state. The window is hidden,
// never destroyed, when it stays in the background, so every account and
// the desktop-control service keep running untouched.
let tray = null;
let trayError = null;
let isQuitting = false;
let closePromptOpen = false;
let taskbarFlashing = false;
let trayBlinkTimer = null;
let lastReplyNotificationAt = 0;
let replySignalCount = 0;
let lastReplySignal = null;
let smokeSuppressQuit = false;
let smokeWouldQuit = false;
// Three keys only, at the user's request. Registration can fail when
// another app already owns the shortcut; that state is shown in the panel.
const EMERGENCY_SHORTCUT = 'Control+Alt+F12';
let emergencyShortcutRegistered = false;
let initialBackgroundColor = null;
let desktopToken = null;
let serviceClient = null;
let desktopLogs = [];
let tailscaleState = null;
let pageTheme = null;
let themeSyncTimer = null;
let themeSyncInFlight = false;

function browserUserAgent() {
  // Electron's default UA contains the Chinese app name and an Electron token.
  // Some edges reject that header outright, so present a normal Chrome UA.
  const chromeMajor = String(process.versions.chrome || '142').split('.')[0];
  const platform = process.platform === 'win32'
    ? 'Windows NT 10.0; Win64; x64'
    : process.platform === 'darwin'
      ? 'Macintosh; Intel Mac OS X 10_15_7'
      : 'X11; Linux x86_64';
  return `Mozilla/5.0 (${platform}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${chromeMajor}.0.0.0 Safari/537.36`;
}

// Renamed to "Muse Multi" in 1.2.0. Upgrades must not lose accounts,
// logins, settings or the desktop-control token, all of which live in
// userData under the old app name. If that directory exists, keep using
// it exactly where it is; only fresh installs get the new folder. The
// appId and AppUserModelID also stay at their old values on purpose:
// changing them would make the installer treat this as a different app
// (side-by-side install, duplicate shortcuts, broken notifications).
const LEGACY_APP_NAME = 'Muse 多账号桌面版';
function resolveLegacyUserDataPath(appDataPath, exists = fs.existsSync) {
  const legacy = path.join(appDataPath, LEGACY_APP_NAME);
  return exists(legacy) ? legacy : null;
}
const legacyUserDataPath = resolveLegacyUserDataPath(app.getPath('appData'));
const userDataPinnedToLegacy = Boolean(legacyUserDataPath);
if (legacyUserDataPath) app.setPath('userData', legacyUserDataPath);
app.setName('Muse Multi');
// Windows needs an AppUserModelID for system notifications (new-reply
// alerts while hidden in the tray) to show under this app's name/icon.
if (process.platform === 'win32') {
  app.setAppUserModelId('com.rimemcfly.muse-multi-account-desktop');
}
if (!app.requestSingleInstanceLock()) app.quit();

function themeBackgroundColor() {
  return nativeTheme.shouldUseDarkColors ? '#202124' : '#f3f4f6';
}

function applyThemeBackgrounds() {
  const color = themeBackgroundColor();
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.setBackgroundColor(color);
  if (shellView) shellView.setBackgroundColor(color);
  for (const view of accountViews.values()) view.setBackgroundColor(color);
  return color;
}

function applyStoredTheme() {
  // Restore the appearance Muse had last time before any window exists,
  // so a dark Muse does not flash a white frame while the page loads.
  if (desktopSettings.lastThemeSource === 'system') {
    nativeTheme.themeSource = 'system';
  } else if (desktopSettings.lastTheme === 'dark' || desktopSettings.lastTheme === 'light') {
    nativeTheme.themeSource = desktopSettings.lastTheme;
  }
  return themeBackgroundColor();
}

function themeIconPath(extension = 'png') {
  const stem = nativeTheme.shouldUseDarkColors ? 'icon-dark' : 'icon-light';
  const file = `${stem}.${extension}`;
  return app.isPackaged
    ? path.join(process.resourcesPath, 'icons', file)
    : path.join(__dirname, '..', 'build', file);
}

function applyThemeIcon() {
  const iconPath = themeIconPath();
  const icon = nativeImage.createFromPath(iconPath);
  if (mainWindow && !mainWindow.isDestroyed() && !icon.isEmpty()) {
    mainWindow.setIcon(icon);
  }
  if (tray && !tray.isDestroyed() && !trayBlinkTimer) {
    tray.setImage(trayIconImage());
  }
  applyThemeBackgrounds();

  // Windows cannot theme the executable icon itself. Keep the desktop and
  // Start menu shortcuts in sync while the app is running; they are also
  // refreshed on every launch.
  if (process.platform !== 'win32' || !app.isPackaged) return;
  const shortcutName = `${app.getName()}.lnk`;
  const shortcuts = [
    path.join(app.getPath('desktop'), shortcutName),
    path.join(
      app.getPath('appData'),
      'Microsoft',
      'Windows',
      'Start Menu',
      'Programs',
      shortcutName,
    ),
  ];
  for (const shortcut of shortcuts) {
    if (!fs.existsSync(shortcut)) continue;
    try {
      shell.writeShortcutLink(shortcut, 'update', { icon: themeIconPath('ico'), iconIndex: 0 });
    } catch {
      // A locked or customized shortcut should not stop the app opening.
    }
  }
}


async function detectPageTheme(webContents) {
  return webContents.executeJavaScript(`(() => {
    let stored = null;
    try {
      for (let i = 0; i < localStorage.length; i += 1) {
        const key = localStorage.key(i) || '';
        if (!/theme|appearance|color[-_ ]?mode/i.test(key)) continue;
        const value = String(localStorage.getItem(key) || '').toLowerCase();
        if (value.includes('system')) stored = 'system';
        else if (value.includes('dark')) stored = 'dark';
        else if (value.includes('light')) stored = 'light';
        if (stored) break;
      }
    } catch {}
    if (stored === 'dark' || stored === 'light') return { theme: stored, stored };

    const root = document.documentElement;
    const body = document.body;
    const marker = [
      root.className, body?.className || '',
      root.dataset.theme || '', root.dataset.mode || '', root.dataset.appearance || '',
      body?.dataset.theme || '', body?.dataset.mode || '', body?.dataset.appearance || '',
    ].join(' ').toLowerCase();
    if (/(^|\\s)(dark|theme-dark|dark-mode)(\\s|$)/.test(marker)) return { theme: 'dark', stored };
    if (/(^|\\s)(light|theme-light|light-mode)(\\s|$)/.test(marker)) return { theme: 'light', stored };

    const scheme = getComputedStyle(root).colorScheme || '';
    if (scheme.includes('dark') && !scheme.includes('light')) return { theme: 'dark', stored };
    if (scheme.includes('light') && !scheme.includes('dark')) return { theme: 'light', stored };

    const parse = (value) => {
      const match = String(value || '').match(/rgba?\\((\\d+),\\s*(\\d+),\\s*(\\d+)(?:,\\s*([\\d.]+))?\\)/);
      if (!match || Number(match[4] ?? 1) === 0) return null;
      const [r, g, b] = match.slice(1, 4).map(Number);
      return (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
    };
    const luminance = parse(getComputedStyle(body || root).backgroundColor)
      ?? parse(getComputedStyle(root).backgroundColor);
    if (luminance === null) return { theme: null, stored };
    return { theme: luminance < 0.45 ? 'dark' : 'light', stored };
  })()`, true).catch(() => null);
}

async function syncFrameTheme() {
  if (themeSyncInFlight) return;
  const webContents = accountViews.get(activeAccountId)?.webContents;
  if (!webContents || webContents.isDestroyed() || webContents.isLoading()) return;
  themeSyncInFlight = true;
  try {
    const detected = await Promise.race([
      detectPageTheme(webContents),
      delay(1500).then(() => null),
    ]);
    if (!detected) return;
    // If Muse itself is set to follow the system, leave Electron on the
    // system theme too. An explicit Muse light/dark choice overrides the
    // Windows theme so the title bar, rail and menus match the page.
    const desired = detected.stored === 'system' ? 'system' : detected.theme;
    if (!desired) return;
    pageTheme = detected.theme;
    if (desktopSettings.lastTheme !== detected.theme
      || desktopSettings.lastThemeSource !== desired) {
      desktopSettings.lastTheme = detected.theme;
      desktopSettings.lastThemeSource = desired;
      saveDesktopSettings();
    }
    if (nativeTheme.themeSource !== desired) {
      nativeTheme.themeSource = desired;
    }
    applyThemeIcon();
  } finally {
    themeSyncInFlight = false;
  }
}

function scheduleFrameThemeSync(delayMs = 250) {
  setTimeout(() => { syncFrameTheme().catch(() => {}); }, delayMs);
}

function accountsPath() {
  return path.join(app.getPath('userData'), 'accounts.json');
}

function navigationState() {
  const webContents = accountViews.get(activeAccountId)?.webContents;
  if (!webContents || webContents.isDestroyed()) {
    return { canGoBack: false, canGoForward: false, loading: false };
  }
  const history = webContents.navigationHistory;
  return {
    canGoBack: history ? history.canGoBack() : webContents.canGoBack(),
    canGoForward: history ? history.canGoForward() : webContents.canGoForward(),
    loading: webContents.isLoading(),
  };
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function navigateActiveAccount(action) {
  const webContents = accountViews.get(activeAccountId)?.webContents;
  if (!webContents || webContents.isDestroyed()) return false;
  const history = webContents.navigationHistory;
  if (action === 'back') {
    if (history ? history.canGoBack() : webContents.canGoBack()) {
      if (history) history.goBack(); else webContents.goBack();
    }
  } else if (action === 'forward') {
    if (history ? history.canGoForward() : webContents.canGoForward()) {
      if (history) history.goForward(); else webContents.goForward();
    }
  } else if (action === 'reload') {
    webContents.reload();
  } else if (action === 'login') {
    if (!loginInProgress.has(webContents.id)) {
      loginInProgress.add(webContents.id);
      try {
        await Promise.race([
          openLogin(webContents).catch(async () => {
            try { await webContents.loadURL(MUSE_URL); } catch {}
          }),
          delay(12000),
        ]);
      } finally {
        loginInProgress.delete(webContents.id);
      }
    }
  } else {
    return false;
  }
  sendState();
  return true;
}

async function focusLoginInput(webContents) {
  return webContents.executeJavaScript(`(() => {
    const visible = (el) => {
      if (!el) return false;
      const rect = el.getBoundingClientRect();
      const style = getComputedStyle(el);
      return !el.disabled && !el.readOnly && rect.width > 0 && rect.height > 0
        && style.display !== 'none' && style.visibility !== 'hidden'
        && Number(style.opacity) !== 0;
    };
    const describe = (el) => [
      el.type, el.name, el.id, el.placeholder, el.autocomplete,
      el.getAttribute('aria-label'), el.getAttribute('inputmode'),
    ].join(' ').toLowerCase();
    const collect = (root, out = []) => {
      out.push(...root.querySelectorAll('input, textarea, [contenteditable="true"]'));
      for (const el of root.querySelectorAll('*')) {
        if (el.shadowRoot) collect(el.shadowRoot, out);
      }
      return out;
    };
    const inputs = collect(document)
      .filter(visible)
      .map((el) => {
        const text = describe(el);
        let score = 0;
        if (el.type === 'email' || el.type === 'tel') score += 100;
        if (/email|e-mail|mobile|phone|邮箱|邮件|手机|电话/.test(text)) score += 90;
        if (/username|account|账号|账户/.test(text)) score += 45;
        if (el.tagName === 'TEXTAREA' || el.isContentEditable) score += 5;
        return { el, score };
      })
      .filter((item) => item.score > 0)
      .sort((a, b) => b.score - a.score);
    const target = inputs[0]?.el;
    if (!target) return null;
    target.scrollIntoView({ block: 'center', behavior: 'smooth' });
    target.focus({ preventScroll: true });
    if (typeof target.select === 'function') target.select();
    const oldOutline = target.style.outline;
    const oldShadow = target.style.boxShadow;
    target.style.outline = '2px solid #5f84a3';
    target.style.boxShadow = '0 0 0 4px rgba(95, 132, 163, .22)';
    setTimeout(() => {
      target.style.outline = oldOutline;
      target.style.boxShadow = oldShadow;
    }, 1400);
    return {
      tag: target.tagName,
      type: target.type || null,
      placeholder: target.placeholder || null,
    };
  })()`, true);
}

async function clickVisibleLogin(webContents) {
  return webContents.executeJavaScript(`(() => {
    const visible = (el) => {
      const rect = el.getBoundingClientRect();
      const style = getComputedStyle(el);
      return !el.disabled && el.getAttribute('aria-disabled') !== 'true'
        && rect.width > 0 && rect.height > 0
        && rect.width < 460 && rect.height < 140
        && style.display !== 'none' && style.visibility !== 'hidden'
        && Number(style.opacity) !== 0;
    };
    const candidates = [...document.querySelectorAll('a, button, [role="button"]')]
      .filter(visible)
      .map((el) => {
        const text = (el.innerText || el.textContent || '').trim().replace(/\\s+/g, ' ');
        const href = el.href || '';
        let score = 0;
        if (/^(log in|login|sign in|登录|登入|登录或创建账户|log in or create an account)$/i.test(text)) score += 100;
        else if (text.length <= 40 && /(log in|login|sign in|登录|登入)/i.test(text)) score += 60;
        if (/auth|login|sign-in|signin/i.test(href)) score += 25;
        return { el, score };
      })
      .filter((item) => item.score > 0)
      .sort((a, b) => b.score - a.score);
    const target = candidates[0]?.el;
    if (!target) return false;
    target.scrollIntoView({ block: 'center', behavior: 'smooth' });
    target.focus({ preventScroll: true });
    target.click();
    return true;
  })()`, true);
}


function waitForPageLoad(webContents, timeout = 6000) {
  if (!webContents.isLoading()) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(done, timeout);
    function done() {
      clearTimeout(timer);
      webContents.removeListener('did-stop-loading', done);
      webContents.removeListener('did-fail-load', done);
      resolve();
    }
    webContents.once('did-stop-loading', done);
    webContents.once('did-fail-load', done);
  });
}

async function focusLoginWithRetry(webContents, attempts = 14) {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (webContents.isDestroyed()) return null;
    await waitForPageLoad(webContents, 2500);
    webContents.focus();
    const focused = await focusLoginInput(webContents).catch(() => null);
    if (focused) {
      await delay(300);
      const active = await webContents.executeJavaScript(`(() => {
        let el = document.activeElement;
        while (el?.shadowRoot?.activeElement) el = el.shadowRoot.activeElement;
        if (!el || !['INPUT', 'TEXTAREA'].includes(el.tagName) && !el.isContentEditable) return null;
        return { tag: el.tagName, type: el.type || null, placeholder: el.placeholder || null };
      })()`, true).catch(() => null);
      if (active) return active;
    }
    await delay(350);
  }
  return null;
}

async function openLogin(webContents) {
  webContents.focus();
  webContents.setZoomFactor(1);
  if (!isMuseUrl(webContents.getURL())) {
    await webContents.loadURL(MUSE_URL);
    await focusLoginWithRetry(webContents);
    return;
  }

  // muse.ai itself is the login page. Wait for any reload already in
  // progress, then focus the phone/email field directly instead of clicking
  // a hidden header item. Retrying also covers the page finishing a
  // navigation just after the first focus attempt.
  if (await focusLoginWithRetry(webContents, 8)) return;

  if (await clickVisibleLogin(webContents).catch(() => false)) {
    await delay(700);
    if (await focusLoginWithRetry(webContents, 10)) return;
  }

  await webContents.loadURL(MUSE_URL);
  await focusLoginWithRetry(webContents, 14);
}
function cycleAccount(step) {
  if (!accounts.length) return false;
  const index = accounts.findIndex((item) => item.id === activeAccountId);
  const next = accounts[(index + step + accounts.length) % accounts.length];
  return switchAccount(next.id);
}

function publicState() {
  return {
    accounts: accounts.map(({ id, name, avatarDataUrl, avatarMode }) => ({
      id,
      name,
      avatarDataUrl: avatarDataUrl || null,
      avatarMode,
    })),
    activeAccountId,
    navigation: navigationState(),
    desktop: {
      running: Boolean(serviceClient?.status.running),
      sidecarRunning: Boolean(serviceClient?.status.sidecarRunning),
      port: serviceClient?.status.port || 8765,
      allowControl: desktopSettings.allowControl,
      confirmEachAction: desktopSettings.confirmEachAction,
      showUserAvatar: desktopSettings.showUserAvatar !== false,
      closeToBackground: desktopSettings.closeToBackground !== false,
      closeChoiceMade: Boolean(desktopSettings.closeChoiceMade),
      emergencyShortcut: 'Ctrl+Alt+F12',
      emergencyShortcutRegistered,
      emergencyStopped: Boolean(serviceClient?.status.emergencyStopped),
      error: serviceClient?.status.error || null,
      localMcpUrl: `http://127.0.0.1:${serviceClient?.status.port || 8765}/mcp`,
      logs: desktopLogs.slice(-30),
      tailscale: tailscaleState,
      panelOpen,
    },
  };
}

function sendState() {
  if (shellView && !shellView.webContents.isDestroyed()) {
    shellView.webContents.send('app:state', publicState());
  }
}

function loadAccounts() {
  try {
    const parsed = JSON.parse(fs.readFileSync(accountsPath(), 'utf8'));
    if (Array.isArray(parsed.accounts)) {
      accounts = parsed.accounts
        .filter((item) => item && typeof item.id === 'string')
        .map((item) => ({
          id: item.id,
          name: String(item.name || 'Muse 账号').slice(0, 40),
          // Earlier detection could capture a chat, space or linked-account
          // image instead of the signed-in user's profile picture. Drop
          // those once and recapture with the v4 detection.
          avatarDataUrl: item.avatarMode === 'manual' || item.avatarVersion >= 4
            ? (typeof item.avatarDataUrl === 'string' ? item.avatarDataUrl : null)
            : null,
          avatarMode: item.avatarMode === 'manual' ? 'manual' : 'auto',
          avatarVersion: 4,
          createdAt: item.createdAt || new Date().toISOString(),
          lastUsedAt: item.lastUsedAt || null,
        }));
      activeAccountId = parsed.activeAccountId;
    }
  } catch {
    accounts = [];
  }
  if (!accounts.length) {
    accounts = [newAccount('账号 1')];
  }
  if (!accounts.some((item) => item.id === activeAccountId)) {
    activeAccountId = accounts[0].id;
  }
  saveAccounts();
}

function newAccount(name) {
  return {
    id: crypto.randomUUID(),
    name,
    avatarDataUrl: null,
    avatarMode: 'auto',
    avatarVersion: 4,
    createdAt: new Date().toISOString(),
    lastUsedAt: null,
  };
}

function saveAccounts() {
  const file = accountsPath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.tmp`;
  fs.writeFileSync(temp, JSON.stringify({ version: 1, activeAccountId, accounts }, null, 2));
  fs.renameSync(temp, file);
}

function partitionFor(id) {
  return `persist:rime-account-${id}`;
}

function isMuseUrl(rawUrl) {
  try {
    const url = new URL(rawUrl);
    return url.protocol === 'https:' && (url.hostname === 'muse.ai' || url.hostname.endsWith('.muse.ai'));
  } catch {
    return false;
  }
}

function isAuthUrl(rawUrl) {
  try {
    const url = new URL(rawUrl);
    return url.protocol === 'https:' && (
      AUTH_HOSTS.has(url.hostname) ||
      url.hostname.endsWith('.auth0.com') ||
      url.hostname.endsWith('.okta.com')
    );
  } catch {
    return false;
  }
}

function openExternal(rawUrl) {
  try {
    const url = new URL(rawUrl);
    if (url.protocol === 'https:' || url.protocol === 'http:' || url.protocol === 'mailto:') {
      shell.openExternal(url.toString());
    }
  } catch {
    // Ignore malformed URLs from web content.
  }
}

function configureSession(accountId) {
  const partition = partitionFor(accountId);
  if (configuredSessions.has(partition)) return session.fromPartition(partition);
  const accountSession = session.fromPartition(partition);
  configuredSessions.add(partition);
  accountSession.setUserAgent(browserUserAgent(), 'zh-CN,zh;q=0.9,en;q=0.8');
  accountSession.setProxy({ mode: 'system' }).catch(() => {});
  accountSession.on('will-download', (_event, item) => {
    item.setSaveDialogOptions({ title: '保存文件', defaultPath: item.getFilename() });
  });
  accountSession.webRequest.onCompleted(
    { urls: ['https://muse.ai/*', 'https://*.muse.ai/*'] },
    (details) => {
      if (details.resourceType === 'mainFrame') {
        accountHttpStatus.set(accountId, {
          statusCode: details.statusCode,
          url: details.url,
        });
      }
    },
  );

  const allowed = (permission, requestingUrl, details = {}) => {
    const origin = details.securityOrigin || details.requestingUrl || requestingUrl || '';
    const normalized = origin && !/^[a-z][a-z0-9+.-]*:/i.test(origin)
      ? `https://${origin}`
      : origin;
    if (!isMuseUrl(normalized)) return false;
    if (permission === 'notifications' || permission === 'fullscreen') return true;
    if (permission === 'clipboard-sanitized-write' || permission === 'clipboard-read') return true;
    if (permission === 'media') {
      const types = details.mediaTypes
        || (details.mediaType ? [details.mediaType] : []);
      return types.every((type) => ['audio', 'video', 'unknown'].includes(type));
    }
    return false;
  };
  accountSession.setPermissionRequestHandler((webContents, permission, callback, details) => {
    callback(allowed(
      permission,
      details.securityOrigin || details.requestingUrl || webContents?.getURL() || '',
      details,
    ));
  });
  accountSession.setPermissionCheckHandler((webContents, permission, requestingOrigin, details) => {
    return allowed(
      permission,
      details?.securityOrigin || details?.requestingUrl || requestingOrigin
        || webContents?.getURL() || '',
      details || {},
    );
  });
  return accountSession;
}

function secureWebPreferences(accountId) {
  return {
    partition: partitionFor(accountId),
    nodeIntegration: false,
    contextIsolation: true,
    sandbox: true,
    webSecurity: true,
    allowRunningInsecureContent: false,
    backgroundThrottling: false,
    spellcheck: true,
  };
}


function attachContextMenu(webContents) {
  webContents.on('context-menu', (_event, params) => {
    const template = [];
    if (params.linkURL) {
      template.push(
        {
          label: '打开链接',
          click: () => {
            if (isMuseUrl(params.linkURL) || isAuthUrl(params.linkURL)) {
              webContents.loadURL(params.linkURL).catch(() => {});
            } else {
              openExternal(params.linkURL);
            }
          },
        },
        { label: '复制链接', click: () => clipboard.writeText(params.linkURL) },
        { type: 'separator' },
      );
    }
    if (params.isEditable) {
      template.push(
        { label: '剪切', role: 'cut', enabled: params.editFlags.canCut },
        { label: '复制', role: 'copy', enabled: params.editFlags.canCopy },
        { label: '粘贴', role: 'paste', enabled: params.editFlags.canPaste },
        { type: 'separator' },
        { label: '全选', role: 'selectAll', enabled: params.editFlags.canSelectAll },
      );
    } else if (params.selectionText) {
      template.push(
        { label: '复制', role: 'copy', enabled: params.editFlags.canCopy },
        { label: '全选', role: 'selectAll', enabled: params.editFlags.canSelectAll },
      );
    }
    if (!template.length) return;
    Menu.buildFromTemplate(template).popup({ window: mainWindow });
  });
}

function attachChildGuards(child, accountId) {
  child.webContents.setUserAgent(browserUserAgent());
  attachContextMenu(child.webContents);
  child.webContents.on('will-navigate', (event, url) => {
    if (isMuseUrl(url) || isAuthUrl(url)) return;
    try {
      if (new URL(url).protocol === 'https:') return;
    } catch { /* fall through */ }
    event.preventDefault();
    openExternal(url);
  });
  child.webContents.setWindowOpenHandler(({ url }) => {
    if (isMuseUrl(url) || isAuthUrl(url)) {
      return {
        action: 'allow',
        overrideBrowserWindowOptions: {
          width: 980,
          height: 760,
          autoHideMenuBar: true,
          webPreferences: secureWebPreferences(accountId),
        },
      };
    }
    openExternal(url);
    return { action: 'deny' };
  });
  child.webContents.on('did-create-window', (grandchild) => attachChildGuards(grandchild, accountId));
}

function attachAccountGuards(webContents, accountId) {
  attachContextMenu(webContents);
  webContents.on('will-navigate', (event, url) => {
    if (isMuseUrl(url) || isAuthUrl(url)) return;
    event.preventDefault();
    openExternal(url);
  });
  webContents.on('will-attach-webview', (event) => event.preventDefault());
  webContents.setWindowOpenHandler(({ url }) => {
    if (isMuseUrl(url) || isAuthUrl(url)) {
      return {
        action: 'allow',
        overrideBrowserWindowOptions: {
          width: 980,
          height: 760,
          autoHideMenuBar: true,
          webPreferences: secureWebPreferences(accountId),
        },
      };
    }
    openExternal(url);
    return { action: 'deny' };
  });
  webContents.on('did-create-window', (child) => attachChildGuards(child, accountId));
}

// ---- New-reply alerts ----------------------------------------------------
// Each account page gets a small watcher injected into muse.ai. It
// reports a likely new assistant reply back to the main process through a
// magic console line (account pages have no preload/IPC on purpose).
// Signals, strongest first:
//   1. the page creates a Notification (wrapped, original still shown);
//   2. the page title gains a "(n)" unread count;
//   3. chat-area text grows by a reply-sized amount after a settle
//      period following load/navigation, excluding the composer text and
//      the brief echo of the user's own sent message.
// The main process only flashes when the window is unfocused, minimized
// or hidden, so typing/sending while looking at the app never flashes,
// and switching accounts (no page DOM change) never flashes either.
const REPLY_SIGNAL_PREFIX = '__MUSE_NEW_REPLY__';
const REPLY_WATCHER_SOURCE = `(() => {
  if (window.__museReplyWatch) { window.__museReplyWatch.rearm(); return 'rearmed'; }
  const state = {
    armedAt: Date.now(), settleMs: 6000, baseline: null, prevLen: null,
    lastChangeAt: Date.now(), lastSignalAt: 0, lastSendAt: 0,
    title: document.title, signals: 0,
  };
  const signal = (source) => {
    const now = Date.now();
    if (now - state.armedAt < state.settleMs) return;
    if (now - state.lastSignalAt < 4000) return;
    state.lastSignalAt = now;
    state.signals += 1;
    console.log('${REPLY_SIGNAL_PREFIX}' + JSON.stringify({ source, at: now }));
  };
  const chatRoot = () => document.querySelector('[role="log"], main')
    || document.body;
  const textLen = () => {
    const root = chatRoot();
    if (!root) return 0;
    let len = (root.innerText || '').length;
    // The composer is inside the chat area; what the user is typing is
    // not a reply, so do not count it.
    for (const el of root.querySelectorAll('[contenteditable="true"]')) {
      len -= (el.innerText || '').length;
    }
    return Math.max(0, len);
  };
  let sampleTimer = null;
  const sample = () => {
    sampleTimer = null;
    const len = textLen();
    const now = Date.now();
    if (state.prevLen !== null && len !== state.prevLen) state.lastChangeAt = now;
    state.prevLen = len;
    if (state.baseline === null || len < state.baseline) {
      state.baseline = len;
      return;
    }
    if (len - state.baseline >= 12 && now - state.lastSendAt > 1000) {
      signal('dom');
      state.baseline = len;
    } else if (now - state.lastChangeAt > 6000) {
      // Quiet for a while: re-baseline so slow UI drift (timestamps,
      // sidebar updates) cannot accumulate into a false reply.
      state.baseline = len;
    }
  };
  const schedule = () => {
    if (sampleTimer) return;
    sampleTimer = setTimeout(sample, 700);
  };
  new MutationObserver(schedule).observe(document.documentElement, {
    subtree: true, childList: true, characterData: true,
  });
  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' || event.shiftKey) return;
    const target = event.target;
    if (target && (target.tagName === 'TEXTAREA' || target.tagName === 'INPUT'
      || target.isContentEditable)) {
      state.lastSendAt = Date.now();
    }
  }, true);
  document.addEventListener('click', (event) => {
    const button = event.target.closest
      && event.target.closest('button, [role="button"]');
    if (!button) return;
    const label = ((button.getAttribute('aria-label') || '') + ' '
      + (button.textContent || '')).toLowerCase();
    if (/send|发送/.test(label)) state.lastSendAt = Date.now();
  }, true);
  const titleEl = document.querySelector('title');
  if (titleEl) {
    new MutationObserver(() => {
      const title = document.title;
      if (title === state.title) return;
      const next = title.match(/\\((\\d+)\\)/);
      const prev = state.title.match(/\\((\\d+)\\)/);
      if (next && (!prev || Number(next[1]) > Number(prev[1]))) signal('title');
      state.title = title;
    }).observe(titleEl, { childList: true, characterData: true, subtree: true });
  }
  try {
    const Original = window.Notification;
    if (Original && !Original.__museWrapped) {
      const Wrapped = function (title, options) {
        signal('notification');
        return new Original(title, options);
      };
      Wrapped.permission = Original.permission;
      if (Original.requestPermission) {
        Wrapped.requestPermission = Original.requestPermission.bind(Original);
      }
      Wrapped.__museWrapped = true;
      window.Notification = Wrapped;
    }
  } catch (error) { /* notifications are only one of three signals */ }
  state.baseline = textLen();
  state.prevLen = state.baseline;
  window.__museReplyWatch = {
    rearm: (settleMs) => {
      state.armedAt = Date.now();
      state.settleMs = typeof settleMs === 'number' ? settleMs : 4000;
      state.baseline = textLen();
      state.prevLen = state.baseline;
      state.title = document.title;
    },
    debug: () => ({
      signals: state.signals, baseline: state.baseline,
      armedAt: state.armedAt, settleMs: state.settleMs,
    }),
  };
  return 'installed';
})()`;

function installReplyWatcher(webContents) {
  if (!webContents || webContents.isDestroyed()) return Promise.resolve(null);
  if (!isMuseUrl(webContents.getURL())) return Promise.resolve(null);
  return webContents.executeJavaScript(REPLY_WATCHER_SOURCE, true).catch(() => null);
}

function windowNeedsAttention() {
  if (!mainWindow || mainWindow.isDestroyed()) return false;
  return !mainWindow.isVisible() || mainWindow.isMinimized() || !mainWindow.isFocused();
}

// Pure gate, unit-checked in smoke: flash only when the user is not
// looking at the window.
function shouldFlashForReply({ visible, minimized, focused }) {
  return !visible || minimized || !focused;
}

function stopAttentionAlert() {
  if (mainWindow && !mainWindow.isDestroyed() && taskbarFlashing) {
    mainWindow.flashFrame(false);
  }
  taskbarFlashing = false;
  if (trayBlinkTimer) {
    clearInterval(trayBlinkTimer);
    trayBlinkTimer = null;
    if (tray && !tray.isDestroyed()) {
      tray.setImage(trayIconImage());
      tray.setToolTip(app.getName());
    }
  }
}

function startAttentionAlert(accountId) {
  if (!mainWindow || mainWindow.isDestroyed()) return false;
  // Orange taskbar flashing. On Windows flashFrame(true) keeps flashing
  // until the window is focused; the focus handler also stops it.
  mainWindow.flashFrame(true);
  taskbarFlashing = true;
  if (!mainWindow.isVisible()) {
    // Hidden to the tray there is no taskbar button to flash, so blink
    // the tray icon and post a system notification as well. Clicking
    // either restores the window.
    if (tray && !tray.isDestroyed() && !trayBlinkTimer) {
      let bright = false;
      tray.setToolTip(`${app.getName()} — 有新回复`);
      trayBlinkTimer = setInterval(() => {
        if (!tray || tray.isDestroyed()) return;
        bright = !bright;
        tray.setImage(bright ? trayIconImage() : trayBlankImage());
      }, 600);
      trayBlinkTimer.unref?.();
    }
    const now = Date.now();
    if (Notification.isSupported() && now - lastReplyNotificationAt > 30000) {
      lastReplyNotificationAt = now;
      const account = accounts.find((item) => item.id === accountId);
      try {
        const notification = new Notification({
          title: app.getName(),
          body: account ? `“${account.name}”有新回复` : '有新回复',
          icon: themeIconPath(),
        });
        notification.on('click', () => restoreMainWindow());
        notification.show();
      } catch { /* tray blink + flash still apply */ }
    }
  }
  return true;
}

function handleReplySignal(accountId, source) {
  replySignalCount += 1;
  lastReplySignal = { accountId, source, at: Date.now() };
  const view = accountViews.get(accountId);
  // Page still loading (history rendering) is not a new reply. A page
  // Notification is exempt: the page only sends one for a real event.
  if (source !== 'notification' && view && !view.webContents.isDestroyed()
    && view.webContents.isLoading()) {
    return false;
  }
  if (!windowNeedsAttention()) return false;
  return startAttentionAlert(accountId);
}

// ---- Tray and close-to-background ----------------------------------------
function trayIconImage() {
  const icon = nativeImage.createFromPath(themeIconPath());
  return icon.isEmpty() ? icon : icon.resize({ width: 32, height: 32 });
}

function trayBlankImage() {
  return nativeImage.createEmpty().resize({ width: 32, height: 32 });
}

function restoreMainWindow() {
  stopAttentionAlert();
  if (!mainWindow || mainWindow.isDestroyed()) {
    createWindow();
  }
  if (mainWindow.isMinimized()) mainWindow.restore();
  showMainWindow();
  mainWindow.focus();
}

function quitApp() {
  if (smokeSuppressQuit) {
    smokeWouldQuit = true;
    return false;
  }
  isQuitting = true;
  stopAttentionAlert();
  app.quit();
  return true;
}

// After the rename, shortcuts created under the old name would point at
// the old executable name and linger next to the new ones. Remove them.
function legacyShortcutPaths() {
  return [
    path.join(app.getPath('desktop'), `${LEGACY_APP_NAME}.lnk`),
    path.join(
      app.getPath('appData'),
      'Microsoft', 'Windows', 'Start Menu', 'Programs',
      `${LEGACY_APP_NAME}.lnk`,
    ),
  ];
}

function cleanupLegacyShortcuts() {
  if (process.platform !== 'win32' || !app.isPackaged) return 0;
  let removed = 0;
  for (const shortcut of legacyShortcutPaths()) {
    try {
      if (fs.existsSync(shortcut)) {
        fs.unlinkSync(shortcut);
        removed += 1;
      }
    } catch { /* a locked shortcut is cosmetic; never block startup */ }
  }
  return removed;
}

function createTray() {
  if (tray && !tray.isDestroyed()) return tray;
  try {
    tray = new Tray(trayIconImage());
  } catch (error) {
    tray = null;
    trayError = String(error?.message || error);
    return null;
  }
  tray.setToolTip(app.getName());
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: '显示窗口', click: () => restoreMainWindow() },
    { type: 'separator' },
    { label: '退出', click: () => quitApp() },
  ]));
  tray.on('click', () => restoreMainWindow());
  tray.on('double-click', () => restoreMainWindow());
  return tray;
}

function hideToBackground() {
  if (!mainWindow || mainWindow.isDestroyed()) return false;
  mainWindow.hide();
  return true;
}

// What a close (X button) should do. Pure, unit-checked in smoke.
function closeActionFor(settings, quitting) {
  if (quitting) return 'quit';
  if (!settings.closeChoiceMade) return 'prompt';
  return settings.closeToBackground !== false ? 'hide' : 'quit';
}

// Record the first-close answer (also used directly by smoke, since the
// dialog itself needs a human click).
function applyCloseChoice(keepInBackground) {
  desktopSettings.closeToBackground = Boolean(keepInBackground);
  desktopSettings.closeChoiceMade = true;
  saveDesktopSettings();
  sendState();
  return desktopSettings.closeToBackground;
}

async function handleCloseRequest(choiceOverride) {
  const action = choiceOverride
    ? (choiceOverride === 'quit' ? 'quit' : 'hide')
    : closeActionFor(desktopSettings, isQuitting);
  if (action === 'quit') return quitApp() ? 'quit' : 'would-quit';
  if (action === 'hide') {
    hideToBackground();
    return 'hide';
  }
  // First close ever: ask once, remember the answer in settings, and
  // never ask again. Esc counts as "keep in background", the safe side.
  if (closePromptOpen) return 'prompt-open';
  closePromptOpen = true;
  try {
    const result = await dialog.showMessageBox(mainWindow, {
      type: 'question',
      title: app.getName(),
      message: '关闭窗口后，是否保留在后台？',
      detail: '保留在后台：软件留在系统托盘里，账号保持在线，桌面控制继续运行，'
        + '点托盘图标恢复窗口。直接退出：软件完全关闭。'
        + '之后可以在左侧“桌面”面板里改这个设置。',
      buttons: ['保留在后台', '直接退出'],
      defaultId: 0,
      cancelId: 0,
    });
    applyCloseChoice(result.response !== 1);
    if (desktopSettings.closeToBackground) {
      hideToBackground();
      if (tray && !tray.isDestroyed() && typeof tray.displayBalloon === 'function') {
        try {
          tray.displayBalloon({
            title: app.getName(),
            content: '已保留在后台。点托盘图标恢复窗口，右键托盘可以退出。',
            icon: trayIconImage(),
          });
        } catch { /* balloon is a hint, not a requirement */ }
      }
      return 'hide';
    }
    return quitApp() ? 'quit' : 'would-quit';
  } finally {
    closePromptOpen = false;
  }
}

function setCloseToBackground(value) {
  desktopSettings.closeToBackground = Boolean(value);
  // Choosing in settings counts as the choice; no first-close prompt.
  desktopSettings.closeChoiceMade = true;
  saveDesktopSettings();
  sendState();
  return desktopSettings.closeToBackground;
}

function createAccountView(account) {
  configureSession(account.id);
  const view = new WebContentsView({ webPreferences: secureWebPreferences(account.id) });
  view.setBackgroundColor(themeBackgroundColor());
  view.webContents.setUserAgent(browserUserAgent());
  view.webContents.setZoomFactor(1);
  attachAccountGuards(view.webContents, account.id);
  const scheduleAvatar = () => scheduleAvatarCapture(account.id);
  // Paint the page background in the stored theme before Muse's own CSS
  // arrives, then remove the override once loading finishes.
  let prepaintKey = null;
  view.webContents.on('dom-ready', () => {
    const color = themeBackgroundColor();
    const scheme = nativeTheme.shouldUseDarkColors ? 'dark' : 'light';
    view.webContents.insertCSS(
      `html,body{background:${color} !important;color-scheme:${scheme}}`,
    ).then((key) => { prepaintKey = key; }).catch(() => {});
  });
  view.webContents.on('did-finish-load', () => {
    if (prepaintKey) {
      view.webContents.removeInsertedCSS(prepaintKey).catch(() => {});
      prepaintKey = null;
    }
  });
  view.webContents.on('did-finish-load', scheduleAvatar);
  view.webContents.on('did-navigate-in-page', scheduleAvatar);
  view.webContents.on('did-navigate', scheduleAvatar);
  // New-reply watcher: install on every document, re-arm (fresh baseline
  // + settle period) after load and in-page navigation so rendering an
  // opened conversation's history never counts as a new reply.
  view.webContents.on('dom-ready', () => installReplyWatcher(view.webContents));
  view.webContents.on('did-finish-load', () => installReplyWatcher(view.webContents));
  view.webContents.on('did-navigate-in-page', () => installReplyWatcher(view.webContents));
  view.webContents.on('console-message', (event) => {
    const text = String(event?.message || '');
    if (!text.startsWith(REPLY_SIGNAL_PREFIX)) return;
    let source = 'dom';
    try {
      source = JSON.parse(text.slice(REPLY_SIGNAL_PREFIX.length)).source || source;
    } catch { /* keep default */ }
    handleReplySignal(account.id, source);
  });
  view.webContents.on('focus', scheduleAvatar);
  for (const eventName of ['did-finish-load', 'did-navigate', 'did-navigate-in-page']) {
    view.webContents.on(eventName, () => {
      if (account.id === activeAccountId) scheduleFrameThemeSync();
    });
  }
  for (const eventName of ['did-start-loading', 'did-stop-loading', 'did-navigate', 'did-navigate-in-page', 'did-fail-load']) {
    view.webContents.on(eventName, sendState);
  }
  view.webContents.on('render-process-gone', () => {
    if (!view.webContents.isDestroyed()) view.webContents.reload();
  });
  view.webContents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown') return;
    const key = String(input.key || '');
    if (key === 'F5' || ((input.control || input.meta) && key.toLowerCase() === 'r')) {
      event.preventDefault();
      if (input.shift) view.webContents.reloadIgnoringCache();
      else navigateActiveAccount('reload');
    } else if ((input.control || input.meta) && key === '0') {
      event.preventDefault();
      view.webContents.setZoomFactor(1);
    } else if (input.alt && key === 'ArrowLeft') {
      event.preventDefault();
      navigateActiveAccount('back');
    } else if (input.alt && key === 'ArrowRight') {
      event.preventDefault();
      navigateActiveAccount('forward');
    } else if (input.control && key === 'Tab') {
      event.preventDefault();
      cycleAccount(input.shift ? -1 : 1);
    } else if (input.control && /^[1-9]$/.test(key)) {
      const target = accounts[Number(key) - 1];
      if (target) {
        event.preventDefault();
        switchAccount(target.id);
      }
    }
  });
  view.webContents.loadURL(MUSE_URL);
  accountViews.set(account.id, view);
  mainWindow.contentView.addChildView(view);
  return view;
}

function layout() {
  if (!mainWindow || !shellView) return;
  const [width, height] = mainWindow.getContentSize();
  shellView.setBounds({ x: 0, y: 0, width, height });
  const contentX = RAIL_WIDTH;
  // Every account view stays visible and loaded, stacked in the same
  // bounds with the active account on top, so all accounts remain
  // online (live connection, timers, page visibility) and switching
  // is instant with no reload and no sign-out. Only while the desktop
  // panel or a modal covers the content are the views hidden, and
  // the anti-throttling switches above keep them running then too.
  const covered = modalOpen || panelOpen;
  for (const [id, view] of accountViews) {
    view.setBounds({
      x: contentX,
      y: 0,
      width: Math.max(0, width - contentX),
      height,
    });
    view.setVisible(!covered);
    if (id === activeAccountId && !covered) {
      // Re-adding an existing child moves it to the top of the stack.
      mainWindow.contentView.addChildView(view);
    }
  }
}

function switchAccount(id) {
  if (!accounts.some((item) => item.id === id)) return false;
  // Clicking an account avatar always returns to the conversation.
  panelOpen = false;
  activeAccountId = id;
  const account = accounts.find((item) => item.id === id);
  account.lastUsedAt = new Date().toISOString();
  saveAccounts();
  layout();
  accountViews.get(id)?.webContents.focus();
  scheduleAvatarCapture(id);
  scheduleFrameThemeSync(100);
  sendState();
  return true;
}

function scheduleAvatarCapture(id, delay = 1800) {
  const account = accounts.find((item) => item.id === id);
  // Background accounts are online too, so their rail avatar follows
  // their profile picture without waiting for a switch.
  if (!account || account.avatarMode !== 'auto') return;
  clearTimeout(avatarTimers.get(id));
  avatarTimers.set(id, setTimeout(() => captureAvatar(id).catch(() => {}), delay));
}

async function captureAvatar(id) {
  const account = accounts.find((item) => item.id === id);
  const view = accountViews.get(id);
  if (!account || !view || account.avatarMode !== 'auto') return;
  if (!isMuseUrl(view.webContents.getURL())) return;
  const found = await view.webContents.executeJavaScript(`(() => {
    const accountName = ${JSON.stringify(account.name)}.toLowerCase();
    const candidates = [];
    // Collect <img> elements plus elements that paint the picture as a CSS
    // background; Muse may render the profile picture either way.
    const elements = [];
    for (const img of document.images) elements.push({ el: img, src: img.currentSrc || img.src || null });
    for (const el of document.querySelectorAll('button, a, [role="button"], div, span')) {
      const bg = getComputedStyle(el).backgroundImage || '';
      const match = bg.match(/^url\\(["']?(.+?)["']?\\)$/);
      if (match && !match[1].startsWith('data:image/svg')) {
        elements.push({ el, src: match[1] });
      }
    }
    for (const { el, src } of elements) {
      const r = el.getBoundingClientRect();
      const style = getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) continue;
      if (r.width < 20 || r.height < 20 || r.width > 96 || r.height > 96) continue;
      const ratio = r.width / r.height;
      if (ratio < 0.8 || ratio > 1.25) continue;
      if (r.bottom < 0 || r.right < 0 || r.top > innerHeight || r.left > innerWidth) continue;

      const ancestors = [];
      let node = el.parentElement;
      for (let depth = 0; node && depth < 6; depth += 1) {
        ancestors.push(node);
        node = node.parentElement;
      }
      const describe = (item) => [
        item.className, item.getAttribute?.('aria-label'), item.getAttribute?.('title'),
        item.getAttribute?.('role'), item.getAttribute?.('href'),
        item.getAttribute?.('data-testid'), item.tagName,
      ].join(' ');
      const ancestorText = ancestors.map(describe).join(' ').toLowerCase();
      const nearbyText = ancestors
        .map((item) => (item.innerText || '').trim().toLowerCase())
        .filter((text) => text && text.length < 80)
        .join(' ');
      const text = [el.alt, el.title, el.getAttribute?.('aria-label'), el.className,
        el.id, el.getAttribute?.('data-testid'), src].join(' ').toLowerCase();
      // Linked-service marks (for example a GitHub octocat next to the
      // account name) and decorative icons are never the user's picture.
      if (/github|octocat|logo|favicon|emoji|sticker|badge|space-icon|game-icon/.test(text)) continue;
      if (/github|octocat/.test(ancestorText)) continue;
      // Pictures inside chat messages / conversation prose belong to the
      // conversation, not to the signed-in account. Hard-exclude by
      // walking every ancestor (not just the scored few) and by semantic
      // containers, regardless of position or score.
      if (/message|conversation|chat-bubble|markdown|prose/.test(ancestorText)) continue;
      if (el.closest?.('[class*="message" i], [class*="conversation" i], '
        + '[class*="chat-bubble" i], [class*="markdown" i], [class*="prose" i], '
        + '[data-testid*="message" i], [role="article"], [role="log"]')) continue;

      const explicitAvatar = /avatar|profile|headshot|user[-_ ]?(photo|picture|image)/.test(text);
      const accountContext = /profile|account|settings|personal|个人|账户|账号|设置|我的/.test(ancestorText)
        || /profile|account|settings|personal|个人|账户|账号|设置|我的/.test(text);
      const knownHost = /googleusercontent|fbcdn|gravatar|cloudfront|amazonaws/.test(text);
      const avatarPath = ['/avatar/', '/profile/', '/photo/', '/user/', '/avatars/', '/profiles/', '/picture/']
        .some((part) => text.includes(part));
      // Some real evidence is required; the account name nearby alone is
      // not enough, and neither is a bare "avatar" label: marketing and
      // testimonial pictures on the signed-out page carry that too and
      // outscore the placeholder. Require account-area context, a known
      // avatar host, or an avatar URL path. Showing the initial-letter
      // placeholder beats capturing a wrong image.
      if (!accountContext && !knownHost && !avatarPath) continue;

      // The picture usually sits in the sidebar, header, top-right corner
      // or account footer, but do not hard-exclude the rest of the page:
      // the account menu may render elsewhere. Centre-column candidates
      // need stronger evidence and take a penalty instead.
      const inChrome = r.left < 360 || r.top < 120 || r.bottom > innerHeight - 130
        || r.right > innerWidth - 160;
      if (!inChrome && !(explicitAvatar && (accountContext || knownHost))) continue;

      let score = 0;
      if (explicitAvatar) score += 90;
      if (/avatar|profile|account|user/.test(ancestorText)) score += 55;
      if (accountContext) score += 70;
      if (accountName && nearbyText.includes(accountName)) score += 30;
      if (knownHost) score += 60;
      if (avatarPath) score += 45;
      const radius = parseFloat(style.borderRadius) || 0;
      if (radius >= r.width * 0.38 || /rounded-full|circle|avatar/.test(String(el.className))) score += 35;
      if (el.tagName === 'BUTTON' || el.tagName === 'A' || el.getAttribute?.('role') === 'button'
        || ancestors.some((item) => ['BUTTON', 'A'].includes(item.tagName)
          || item.getAttribute?.('role') === 'button')) score += 25;
      if (inChrome) score += 20; else score -= 40;
      if (r.bottom > innerHeight - 130 && r.left < 360) score += 35;
      if (r.right > innerWidth - 120 && r.top < 120) score += 30;
      if (r.width >= 24 && r.width <= 72) score += 12;
      if (Math.abs(r.width - r.height) < 3) score += 10;
      candidates.push({
        score,
        x: r.x, y: r.y, width: r.width, height: r.height,
        src: src || null,
        isImage: el.tagName === 'IMG',
      });
    }
    candidates.sort((a, b) => b.score - a.score);
    const best = candidates[0] && candidates[0].score >= 80 ? candidates[0] : null;
    if (best) {
      if (best.isImage) {
        // Draw the image element itself so status badges overlaid on the
        // profile picture are not baked into the account avatar.
        const img = [...document.images].find((item) => {
          const r = item.getBoundingClientRect();
          return Math.abs(r.x - best.x) < 1 && Math.abs(r.y - best.y) < 1
            && Math.abs(r.width - best.width) < 1;
        });
        try {
          const canvas = document.createElement('canvas');
          canvas.width = 128;
          canvas.height = 128;
          const ctx = canvas.getContext('2d');
          const side = Math.min(img.naturalWidth, img.naturalHeight);
          if (side > 0) {
            ctx.drawImage(
              img,
              (img.naturalWidth - side) / 2,
              (img.naturalHeight - side) / 2,
              side, side, 0, 0, 128, 128,
            );
            best.dataUrl = canvas.toDataURL('image/png');
          }
        } catch {}
      }
      return best;
    }
    // Fallback: a profile picture URL kept in local storage.
    try {
      for (let i = 0; i < localStorage.length; i += 1) {
        const key = localStorage.key(i) || '';
        // Generic "user"/"profile" keys on the signed-out page can hold
        // unrelated picture URLs; only picture-specific keys count.
        if (!/avatar|profile[-_ ]?(photo|picture|image|pic)|photo|picture/i.test(key)) continue;
        const value = String(localStorage.getItem(key) || '');
        const url = value.split(/["'<> ]+/).find((part) => part.startsWith('https://'));
        if (url && !/github|octocat|logo/i.test(url)
          && /avatar|profile|photo|googleusercontent|fbcdn/i.test(url)) {
          return { score: 60, src: url, stored: true };
        }
      }
    } catch {}
    return null;
  })()`, true).catch(() => null);
  if (!found) return;

  let dataUrl = found.dataUrl || null;
  if (!dataUrl && found.src && found.src.startsWith('data:image/')) {
    dataUrl = found.src;
  }
  if (!dataUrl && found.src && /^https:/.test(found.src)) {
    try {
      const response = await session.fromPartition(partitionFor(id)).fetch(found.src);
      if (response.ok) {
        const image = nativeImage.createFromBuffer(Buffer.from(await response.arrayBuffer()));
        if (!image.isEmpty()) {
          const size = image.getSize();
          const side = Math.min(size.width, size.height);
          dataUrl = image.crop({
            x: Math.floor((size.width - side) / 2),
            y: Math.floor((size.height - side) / 2),
            width: side,
            height: side,
          }).resize({ width: 128, height: 128, quality: 'best' }).toDataURL();
        }
      }
    } catch {}
  }
  if (!dataUrl && found.width) {
    const image = await view.webContents.capturePage({
      x: Math.max(0, Math.floor(found.x)),
      y: Math.max(0, Math.floor(found.y)),
      width: Math.max(1, Math.ceil(found.width)),
      height: Math.max(1, Math.ceil(found.height)),
    });
    if (!image.isEmpty()) {
      dataUrl = image.resize({ width: 128, height: 128, quality: 'best' }).toDataURL();
    }
  }
  if (!dataUrl) return;
  // Normalize to a square PNG so the rail never stretches it.
  try {
    const image = nativeImage.createFromDataURL(dataUrl);
    if (!image.isEmpty()) {
      const size = image.getSize();
      const side = Math.min(size.width, size.height);
      if (side > 0 && (size.width !== side || size.height !== side || side !== 128)) {
        dataUrl = image.crop({
          x: Math.floor((size.width - side) / 2),
          y: Math.floor((size.height - side) / 2),
          width: side,
          height: side,
        }).resize({ width: 128, height: 128, quality: 'best' }).toDataURL();
      }
    }
  } catch {}
  account.avatarVersion = 4;
  if (account.avatarDataUrl !== dataUrl) {
    account.avatarDataUrl = dataUrl;
    saveAccounts();
    sendState();
  }
}
async function deleteAccount(id) {
  if (accounts.length <= 1) {
    await dialog.showMessageBox(mainWindow, {
      type: 'info',
      message: '至少保留一个账号。',
      buttons: ['好'],
    });
    return false;
  }
  const account = accounts.find((item) => item.id === id);
  if (!account) return false;
  const result = await dialog.showMessageBox(mainWindow, {
    type: 'warning',
    title: '删除账号',
    message: `删除“${account.name}”？`,
    detail: '这个账号在本应用里的登录状态、Cookie 和缓存会被清除。',
    buttons: ['取消', '删除'],
    defaultId: 0,
    cancelId: 0,
  });
  if (result.response !== 1) return false;

  const index = accounts.findIndex((item) => item.id === id);
  const view = accountViews.get(id);
  if (view) {
    mainWindow.contentView.removeChildView(view);
    view.webContents.close();
    accountViews.delete(id);
  }
  accounts = accounts.filter((item) => item.id !== id);
  if (activeAccountId === id) {
    activeAccountId = accounts[Math.min(index, accounts.length - 1)].id;
  }
  saveAccounts();
  const accountSession = session.fromPartition(partitionFor(id));
  await Promise.allSettled([
    accountSession.clearStorageData(),
    accountSession.clearCache(),
    accountSession.clearAuthCache(),
  ]);
  configuredSessions.delete(partitionFor(id));
  layout();
  sendState();
  return true;
}

async function chooseAvatar(id) {
  const account = accounts.find((item) => item.id === id);
  if (!account) return false;
  const result = await dialog.showOpenDialog(mainWindow, {
    title: '选择账号头像',
    properties: ['openFile'],
    filters: [{ name: '图片', extensions: ['png', 'jpg', 'jpeg', 'webp', 'bmp'] }],
  });
  if (result.canceled || !result.filePaths[0]) return false;
  let image = nativeImage.createFromPath(result.filePaths[0]);
  if (image.isEmpty()) return false;
  const size = image.getSize();
  const side = Math.min(size.width, size.height);
  image = image.crop({
    x: Math.floor((size.width - side) / 2),
    y: Math.floor((size.height - side) / 2),
    width: side,
    height: side,
  }).resize({ width: 128, height: 128, quality: 'best' });
  account.avatarDataUrl = image.toDataURL();
  account.avatarMode = 'manual';
  account.avatarVersion = 4;
  saveAccounts();
  sendState();
  return true;
}

function showAccountMenu(id) {
  const account = accounts.find((item) => item.id === id);
  if (!account) return;
  const menu = Menu.buildFromTemplate([
    { label: account.name, enabled: false },
    { type: 'separator' },
    { label: '切换到此账号', click: () => switchAccount(id) },
    {
      label: '重命名',
      click: () => shellView.webContents.send('account:rename-request', id),
    },
    { label: '选择本地头像', click: () => chooseAvatar(id).catch(() => {}) },
    {
      label: '恢复自动头像',
      click: () => {
        account.avatarMode = 'auto';
        account.avatarDataUrl = null;
        account.avatarVersion = 4;
        saveAccounts();
        sendState();
        scheduleAvatarCapture(id, 100);
      },
    },
    { label: '重新加载', click: () => accountViews.get(id)?.webContents.reload() },
    { type: 'separator' },
    { label: '删除账号', enabled: accounts.length > 1, click: () => deleteAccount(id).catch(() => {}) },
  ]);
  menu.popup({ window: mainWindow });
}


// ---- Desktop control -----------------------------------------------------
// The panel switch is the user's local authorization. It is persisted, the
// emergency hotkey turns it off immediately, and the connection token is
// encrypted at rest with safeStorage (DPAPI on Windows). The token only
// travels to the sidecar over stdin and to the clipboard on request; it is
// never sent to the renderer or written to logs.

function desktopSettingsPath() {
  return path.join(app.getPath('userData'), 'desktop-control.json');
}

function desktopTokenPath() {
  return path.join(app.getPath('userData'), 'desktop-token.bin');
}

function loadDesktopSettings() {
  try {
    const parsed = JSON.parse(fs.readFileSync(desktopSettingsPath(), 'utf8'));
    desktopSettings = {
      allowControl: Boolean(parsed.allowControl),
      confirmEachAction: Boolean(parsed.confirmEachAction),
      showUserAvatar: parsed.showUserAvatar !== false,
      closeToBackground: parsed.closeToBackground !== false,
      closeChoiceMade: Boolean(parsed.closeChoiceMade),
      lastTheme: ['dark', 'light'].includes(parsed.lastTheme) ? parsed.lastTheme : null,
      lastThemeSource: ['dark', 'light', 'system'].includes(parsed.lastThemeSource)
        ? parsed.lastThemeSource : null,
    };
  } catch {
    desktopSettings = {
      allowControl: false, confirmEachAction: false, showUserAvatar: true,
      closeToBackground: true, closeChoiceMade: false,
      lastTheme: null, lastThemeSource: null,
    };
  }
}

function saveDesktopSettings() {
  const file = desktopSettingsPath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(desktopSettings, null, 2));
  fs.renameSync(temp, file);
}

function storeDesktopToken(token) {
  if (!safeStorage.isEncryptionAvailable()) return false;
  const file = desktopTokenPath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.tmp`;
  fs.writeFileSync(temp, safeStorage.encryptString(token));
  fs.renameSync(temp, file);
  return true;
}

function loadOrCreateDesktopToken() {
  try {
    const encrypted = fs.readFileSync(desktopTokenPath());
    if (safeStorage.isEncryptionAvailable()) {
      const token = safeStorage.decryptString(encrypted);
      if (token && token.length >= 16) {
        desktopToken = token;
        return desktopToken;
      }
    }
  } catch { /* create below */ }
  desktopToken = crypto.randomBytes(32).toString('base64url');
  if (!storeDesktopToken(desktopToken)) {
    pushDesktopLog('系统加密不可用，连接令牌只在本次运行有效。');
  }
  return desktopToken;
}

function pushDesktopLog(message) {
  const time = new Date().toLocaleTimeString('zh-CN', { hour12: false });
  desktopLogs.push(`${time} ${String(message)}`);
  if (desktopLogs.length > 80) desktopLogs = desktopLogs.slice(-80);
  sendState();
}

const CONTROL_ACTION_LABELS = {
  focus_window: '切换到某个窗口',
  click: '点击鼠标',
  drag: '拖拽鼠标',
  scroll: '滚动鼠标滚轮',
  type_text: '输入文字',
  hotkey: '按下快捷键',
};

async function confirmControlAction(message) {
  const label = CONTROL_ACTION_LABELS[message.action] || message.action;
  const result = await dialog.showMessageBox(mainWindow, {
    type: 'question',
    title: '桌面控制确认',
    message: `Muse 想${label}，允许吗？`,
    detail: '每个账号的 Muse 共用同一条桌面控制通道。你可以在面板里关掉“每次操控前确认”。',
    buttons: ['不允许', '允许这一次'],
    defaultId: 0,
    cancelId: 0,
  }).catch(() => ({ response: 0 }));
  serviceClient?.sendConfirmResponse(message.id, result.response === 1);
}

function startDesktopService() {
  if (serviceClient) return serviceClient;
  loadDesktopSettings();
  loadOrCreateDesktopToken();
  serviceClient = new ServiceClient({
    app,
    log: pushDesktopLog,
    getInitParams: () => ({
      token: desktopToken,
      allow_control: desktopSettings.allowControl,
      confirm_each_action: desktopSettings.confirmEachAction,
    }),
  });
  serviceClient.on('status', () => sendState());
  serviceClient.on('confirm_request', (message) => {
    confirmControlAction(message).catch(() => {
      serviceClient?.sendConfirmResponse(message.id, false);
    });
  });
  serviceClient.on('emergency_stop', () => {
    if (desktopSettings.allowControl) {
      desktopSettings.allowControl = false;
      saveDesktopSettings();
    }
    sendState();
  });
  serviceClient.startProcess();
  refreshTailscale().catch(() => {});
  return serviceClient;
}

async function setAllowControl(value) {
  desktopSettings.allowControl = Boolean(value);
  saveDesktopSettings();
  sendState();
  if (serviceClient) {
    await serviceClient.command('set_allow_control', {
      value: desktopSettings.allowControl,
    }).catch(() => {});
  }
  sendState();
  return desktopSettings.allowControl;
}

async function setConfirmEachAction(value) {
  desktopSettings.confirmEachAction = Boolean(value);
  saveDesktopSettings();
  if (serviceClient) {
    await serviceClient.command('set_confirm', {
      value: desktopSettings.confirmEachAction,
    }).catch(() => {});
  }
  sendState();
  return desktopSettings.confirmEachAction;
}

function setShowUserAvatar(value) {
  desktopSettings.showUserAvatar = Boolean(value);
  saveDesktopSettings();
  sendState();
  // Turning it back on re-reads the active account's picture right away.
  // Turning it off only changes what the rail shows; captured avatar
  // data is kept.
  if (desktopSettings.showUserAvatar) scheduleAvatarCapture(activeAccountId, 100);
  return desktopSettings.showUserAvatar;
}

async function emergencyStopDesktop() {
  desktopSettings.allowControl = false;
  saveDesktopSettings();
  sendState();
  if (serviceClient) {
    await serviceClient.command('emergency_stop', {}).catch(() => {});
  }
  pushDesktopLog('急停：允许操控已关闭。');
  sendState();
  return true;
}

async function rotateDesktopToken() {
  desktopToken = crypto.randomBytes(32).toString('base64url');
  storeDesktopToken(desktopToken);
  if (serviceClient) {
    await serviceClient.command('set_token', { token: desktopToken }).catch(() => {});
  }
  pushDesktopLog('连接令牌已更换，旧令牌失效。');
  sendState();
  return true;
}

async function refreshTailscale() {
  tailscaleState = await getTailscaleStatus(serviceClient?.status.port || 8765);
  sendState();
  return tailscaleState;
}

async function enableTailscale() {
  const port = serviceClient?.status.port || 8765;
  const current = await refreshTailscale();
  if (!current.installed) {
    shell.openExternal(TAILSCALE_DOWNLOAD_URL);
    pushDesktopLog('已打开 Tailscale 官方下载页。装好登录后回来点“开启通道”。');
    return { ok: false, needsInstall: true, tailscale: current };
  }
  let result = await enableTailscaleServe(port);
  if (!result.ok && result.approvalUrl) {
    shell.openExternal(result.approvalUrl);
  } else if (!result.ok && result.needsAdmin) {
    pushDesktopLog('开启通道需要管理员确认，请在弹出的窗口里允许。');
    const adminOk = await enableTailscaleServeAsAdmin(port);
    result = adminOk
      ? { ok: true, message: '通道已开启。' }
      : { ok: false, message: '管理员确认没有通过，通道还没开启。' };
  }
  pushDesktopLog(result.message);
  const tailscale = await refreshTailscale();
  return { ok: Boolean(result.ok || tailscale.serveEnabled), message: result.message, tailscale };
}

function assertShellSender(event) {
  if (!shellView || event.sender !== shellView.webContents) {
    throw new Error('Invalid IPC sender');
  }
}


function registerIpc() {
  ipcMain.handle('app:get-state', (event) => {
    assertShellSender(event);
    return publicState();
  });
  ipcMain.handle('account:switch', (event, id) => {
    assertShellSender(event);
    return switchAccount(String(id));
  });
  ipcMain.handle('account:add', (event, name) => {
    assertShellSender(event);
    const clean = String(name || '').trim().slice(0, 40);
    const account = newAccount(clean || `账号 ${accounts.length + 1}`);
    accounts.push(account);
    createAccountView(account);
    switchAccount(account.id);
    return { id: account.id, name: account.name };
  });
  ipcMain.handle('account:rename', (event, id, name) => {
    assertShellSender(event);
    const account = accounts.find((item) => item.id === id);
    const clean = String(name || '').trim().slice(0, 40);
    if (!account || !clean) return false;
    account.name = clean;
    saveAccounts();
    sendState();
    return true;
  });
  ipcMain.handle('account:delete', async (event, id) => {
    assertShellSender(event);
    return deleteAccount(String(id));
  });
  ipcMain.handle('account:reload', (event, id) => {
    assertShellSender(event);
    accountViews.get(String(id))?.webContents.reload();
    return true;
  });
  ipcMain.handle('account:navigate', async (event, action) => {
    assertShellSender(event);
    return navigateActiveAccount(String(action));
  });
  ipcMain.handle('account:choose-avatar', async (event, id) => {
    assertShellSender(event);
    return chooseAvatar(String(id));
  });
  ipcMain.handle('account:restore-auto-avatar', (event, id) => {
    assertShellSender(event);
    const account = accounts.find((item) => item.id === id);
    if (!account) return false;
    account.avatarMode = 'auto';
    account.avatarDataUrl = null;
    account.avatarVersion = 4;
    saveAccounts();
    sendState();
    scheduleAvatarCapture(account.id, 100);
    return true;
  });
  ipcMain.handle('account:show-menu', (event, id) => {
    assertShellSender(event);
    showAccountMenu(String(id));
    return true;
  });
  ipcMain.handle('desktop:set-panel-open', (event, open) => {
    assertShellSender(event);
    panelOpen = Boolean(open);
    layout();
    if (!panelOpen) accountViews.get(activeAccountId)?.webContents.focus();
    else refreshTailscale().catch(() => {});
    sendState();
    return panelOpen;
  });
  ipcMain.handle('desktop:set-allow-control', async (event, value) => {
    assertShellSender(event);
    return setAllowControl(Boolean(value));
  });
  ipcMain.handle('desktop:set-confirm', async (event, value) => {
    assertShellSender(event);
    return setConfirmEachAction(Boolean(value));
  });
  ipcMain.handle('desktop:set-show-user-avatar', (event, value) => {
    assertShellSender(event);
    return setShowUserAvatar(Boolean(value));
  });
  ipcMain.handle('desktop:set-close-to-background', (event, value) => {
    assertShellSender(event);
    return setCloseToBackground(Boolean(value));
  });
  ipcMain.handle('desktop:emergency-stop', async (event) => {
    assertShellSender(event);
    return emergencyStopDesktop();
  });
  ipcMain.handle('desktop:copy-token', (event) => {
    assertShellSender(event);
    if (!desktopToken) loadOrCreateDesktopToken();
    clipboard.writeText(desktopToken);
    return true;
  });
  ipcMain.handle('desktop:copy-local-address', (event) => {
    assertShellSender(event);
    clipboard.writeText(`http://127.0.0.1:${serviceClient?.status.port || 8765}/mcp`);
    return true;
  });
  ipcMain.handle('desktop:copy-tailscale-address', async (event) => {
    assertShellSender(event);
    const state = tailscaleState?.mcpUrl ? tailscaleState : await refreshTailscale();
    if (!state?.mcpUrl) return false;
    clipboard.writeText(state.mcpUrl);
    return true;
  });
  ipcMain.handle('desktop:rotate-token', async (event) => {
    assertShellSender(event);
    return rotateDesktopToken();
  });
  ipcMain.handle('desktop:refresh-tailscale', async (event) => {
    assertShellSender(event);
    return refreshTailscale();
  });
  ipcMain.handle('desktop:enable-tailscale', async (event) => {
    assertShellSender(event);
    return enableTailscale();
  });
  ipcMain.handle('desktop:open-tailscale-download', (event) => {
    assertShellSender(event);
    shell.openExternal(TAILSCALE_DOWNLOAD_URL);
    return true;
  });
  ipcMain.handle('desktop:restart-service', async (event) => {
    assertShellSender(event);
    if (!serviceClient) startDesktopService();
    else if (!serviceClient.child) serviceClient.startProcess();
    else await serviceClient.command('start', {}).catch(() => {});
    sendState();
    return Boolean(serviceClient?.status.running);
  });
  ipcMain.handle('modal:set-open', (event, open) => {
    assertShellSender(event);
    modalOpen = Boolean(open);
    layout();
    if (!modalOpen) accountViews.get(activeAccountId)?.webContents.focus();
    return modalOpen;
  });
}

function createWindow() {
  loadDesktopSettings();
  loadAccounts();
  initialBackgroundColor = applyStoredTheme();
  const windowIcon = nativeImage.createFromPath(themeIconPath());
  mainWindow = new BrowserWindow({
    width: 1320,
    height: 860,
    minWidth: 920,
    minHeight: 620,
    title: ' ',
    ...(windowIcon.isEmpty() ? {} : { icon: windowIcon }),
    autoHideMenuBar: true,
    backgroundColor: initialBackgroundColor,
    show: false,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
    },
  });

  shellView = new WebContentsView({
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
    },
  });
  shellView.setBackgroundColor(initialBackgroundColor);
  mainWindow.contentView.addChildView(shellView);
  // The title bar shows only the icon; never let a page title restore text.
  mainWindow.setTitle(' ');
  shellView.webContents.on('page-title-updated', (event) => {
    event.preventDefault();
    mainWindow.setTitle(' ');
  });
  shellView.webContents.on('will-navigate', (event) => event.preventDefault());
  shellView.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  attachContextMenu(shellView.webContents);
  shellView.webContents.on('did-finish-load', () => {
    modalOpen = false;
    layout();
    showMainWindow();
    sendState();
  });
  shellView.webContents.on('render-process-gone', () => {
    modalOpen = false;
    if (!shellView.webContents.isDestroyed()) {
      shellView.webContents.loadFile(path.join(__dirname, 'renderer', 'index.html'));
    }
  });
  shellView.webContents.loadFile(path.join(__dirname, 'renderer', 'index.html'));

  for (const account of accounts) createAccountView(account);
  layout();
  mainWindow.on('focus', () => {
    stopAttentionAlert();
    scheduleAvatarCapture(activeAccountId, 300);
  });
  // X button: keep running in the tray by default (first time asks and
  // remembers). A real quit (tray menu / app.quit) sets isQuitting in
  // before-quit first, so this never blocks quitting.
  mainWindow.on('close', (event) => {
    if (isQuitting) return;
    event.preventDefault();
    handleCloseRequest().catch(() => {});
  });
  mainWindow.on('resize', layout);
  mainWindow.on('maximize', layout);
  mainWindow.on('unmaximize', layout);
  mainWindow.once('ready-to-show', showMainWindow);
  // The BrowserWindow itself has no page; its content is in child views.
  // Do not rely only on ready-to-show, or the app can stay hidden forever.
  setTimeout(showMainWindow, 1000);
  mainWindow.on('closed', () => {
    stopAttentionAlert();
    mainWindow = null;
    shellView = null;
    mainWindowShown = false;
    accountViews.clear();
  });
}

let mainWindowShown = false;
function showMainWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (!mainWindow.isVisible()) mainWindow.show();
  layout();
  if (!mainWindowShown) {
    mainWindowShown = true;
    switchAccount(activeAccountId);
  }
}

app.whenReady().then(() => {
  registerIpc();
  nativeTheme.on('updated', applyThemeIcon);
  createWindow();
  createTray();
  cleanupLegacyShortcuts();
  startDesktopService();
  emergencyShortcutRegistered = globalShortcut.register(EMERGENCY_SHORTCUT, () => {
    emergencyStopDesktop().catch(() => {});
  });
  if (!emergencyShortcutRegistered) {
    pushDesktopLog('急停快捷键 Ctrl+Alt+F12 注册失败，可能被其他软件占用。可用面板里的“立即急停”。');
  }
  sendState();
  applyThemeIcon();
  scheduleFrameThemeSync(800);
  themeSyncTimer = setInterval(() => { syncFrameTheme().catch(() => {}); }, 700);
  themeSyncTimer.unref?.();
  // Keep the rail avatar following the Muse profile picture: re-read it
  // periodically even when one is already stored, so changing the avatar
  // in Muse updates the rail without restarting. Manual avatars are
  // never overwritten (captureAvatar checks avatarMode).
  const avatarTimer = setInterval(() => {
    accounts.forEach((account, index) => {
      if (account.avatarMode === 'auto') {
        setTimeout(() => captureAvatar(account.id).catch(() => {}), index * 1500);
      }
    });
  }, 30000);
  avatarTimer.unref?.();
  if (smokeDir) setTimeout(() => runSmokeTest().catch((error) => {
    try {
      fs.mkdirSync(smokeDir, { recursive: true });
      fs.writeFileSync(path.join(smokeDir, 'result.json'), JSON.stringify({ ok: false, error: String(error?.stack || error) }, null, 2));
    } finally { app.quit(); }
  }), 12000);
});

app.on('second-instance', () => {
  // Relaunching the app while it sits in the tray brings the window back.
  restoreMainWindow();
});

app.on('window-all-closed', () => {
  // Hidden-to-tray keeps the window alive, so this only fires on a real
  // close. If the tray exists and we are not quitting, stay in background.
  if (!isQuitting && tray && !tray.isDestroyed()
    && desktopSettings.closeToBackground !== false) return;
  app.quit();
});

app.on('before-quit', () => {
  isQuitting = true;
  stopAttentionAlert();
  if (tray && !tray.isDestroyed()) tray.destroy();
  tray = null;
  globalShortcut.unregisterAll();
  serviceClient?.shutdown().catch(() => {});
});


async function runSmokeTest() {
  fs.mkdirSync(smokeDir, { recursive: true });
  let accountView = accountViews.get(activeAccountId);

  let modalCancelOk = false;
  let modalSaveOk = false;
  let accountSwitchOk = false;
  let modalState = null;
  try {
    modalState = await shellView.webContents.executeJavaScript(`(async () => {
      const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
      document.querySelector('#add-account').click();
      await wait(350);
      const opened = !document.querySelector('#modal').hidden;
      const title = document.querySelector('#modal-title').textContent;
      document.querySelector('#rename-cancel').click();
      await wait(350);
      const closed = document.querySelector('#modal').hidden;
      const countAfterCancel = document.querySelectorAll('.account').length;
      document.querySelector('#add-account').click();
      await wait(350);
      document.querySelector('#rename-input').value = '测试账号';
      document.querySelector('#rename-save').click();
      await wait(800);
      const savedClosed = document.querySelector('#modal').hidden;
      const accountNames = [...document.querySelectorAll('.account-name')].map((el) => el.textContent);
      document.querySelector('.account').click();
      await wait(500);
      const activeName = document.querySelector('.account.active .account-name')?.textContent || null;
      document.querySelector('#nav-reload').click();
      await wait(500);
      return { opened, title, closed, countAfterCancel, savedClosed, accountNames, activeName };
    })()`, true);
    modalCancelOk = Boolean(modalState?.opened && modalState?.closed && modalState?.title === '添加账号' && modalState?.countAfterCancel === 1);
    modalSaveOk = Boolean(modalState?.savedClosed && modalState?.accountNames?.includes('测试账号'));
    accountSwitchOk = modalState?.activeName === '账号 1';
    accountView = accountViews.get(activeAccountId);
  } catch {}

  // All accounts online at once: the background account's page must
  // stay visible to itself, keep its timers running, and switching
  // back and forth must not reload either page.
  let simultaneousOnlineOk = false;
  let simultaneousState = null;
  try {
    const background = accounts.find((item) => item.id !== activeAccountId);
    const backgroundView = background ? accountViews.get(background.id) : null;
    if (backgroundView && accountView) {
      await backgroundView.webContents.executeJavaScript(`(() => {
        window.__simultaneousTicks = 0;
        clearInterval(window.__simultaneousTimer);
        window.__simultaneousTimer = setInterval(() => { window.__simultaneousTicks += 1; }, 100);
        return true;
      })()`, true).catch(() => false);
      const urlBefore = backgroundView.webContents.getURL();
      await delay(1300);
      simultaneousState = await backgroundView.webContents.executeJavaScript(`(() => ({
        ticks: window.__simultaneousTicks || 0,
        visibility: document.visibilityState,
      }))()`, true).catch(() => null);
      const viewsVisible = [...accountViews.values()].every((view) => view.getVisible());
      switchAccount(background.id);
      await delay(350);
      const switchedUrl = backgroundView.webContents.getURL();
      switchAccount(accounts.find((item) => item.id !== background.id).id);
      await delay(350);
      accountView = accountViews.get(activeAccountId);
      simultaneousOnlineOk = Boolean(
        viewsVisible
        && simultaneousState?.ticks >= 5
        && simultaneousState?.visibility === 'visible'
        && switchedUrl === urlBefore
      );
    }
  } catch {}

  let panelCloseAbsent = false;
  let panelAvatarReturnOk = false;
  try {
    const panelState = await shellView.webContents.executeJavaScript(`(async () => {
      const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
      const closeAbsent = !document.querySelector('#panel-close');
      document.querySelector('#desktop-control').click();
      await wait(450);
      const opened = !document.querySelector('#desktop-panel').hidden;
      document.querySelector('.account').click();
      await wait(450);
      const returned = document.querySelector('#desktop-panel').hidden;
      return { closeAbsent, opened, returned };
    })()`, true);
    panelCloseAbsent = Boolean(panelState?.closeAbsent);
    panelAvatarReturnOk = Boolean(panelState?.opened && panelState?.returned);
    accountView = accountViews.get(activeAccountId);
  } catch {}

  let loginFocus = null;
  try {
    if (accountView) openLogin(accountView.webContents).catch(() => {});
    for (let attempt = 0; attempt < 24 && accountView && !loginFocus; attempt += 1) {
      await delay(350);
      loginFocus = await accountView.webContents.executeJavaScript(`(() => {
        const el = document.activeElement;
        if (!el || !['INPUT', 'TEXTAREA'].includes(el.tagName) && !el.isContentEditable) return null;
        return {
          tag: el.tagName,
          type: el.type || null,
          placeholder: el.placeholder || null,
          ariaLabel: el.getAttribute('aria-label'),
        };
      })()`, true).catch(() => null);
    }
  } catch {}
  const loginFocusOk = Boolean(loginFocus);

  let frameThemeOk = false;
  let frameTheme = null;
  let loginButtonAbsent = false;
  try {
    loginButtonAbsent = await shellView.webContents.executeJavaScript(
      "!document.querySelector('#login-account')",
      true,
    );
    if (accountView) {
      await accountView.webContents.executeJavaScript(`(() => {
        document.documentElement.classList.remove('light');
        document.documentElement.classList.add('dark');
        if (document.body) document.body.style.backgroundColor = '#111318';
        return true;
      })()`, true);
      for (let attempt = 0; attempt < 16 && !frameThemeOk; attempt += 1) {
        await delay(300);
        frameTheme = await shellView.webContents.executeJavaScript(`(() => {
          const rail = document.querySelector('#rail');
          return {
            prefersDark: matchMedia('(prefers-color-scheme: dark)').matches,
            railBackground: rail ? getComputedStyle(rail).backgroundColor : null,
          };
        })()`, true).catch(() => null);
        frameThemeOk = Boolean(
          nativeTheme.shouldUseDarkColors
          && frameTheme?.prefersDark
          && frameTheme?.railBackground === 'rgb(36, 38, 42)'
        );
      }
    }
  } catch {}

  let avatarOk = false;
  let avatarDecoyRejected = false;
  let avatarRefreshOk = false;
  let avatarCornerOk = false;
  let avatarChatDecoyRejected = false;
  let avatarToggleOk = false;
  let micPermissionOk = false;
  let micPermissionState = null;
  try {
    if (accountView) {
      const mic = await accountView.webContents.executeJavaScript(`(async () => {
        let state = null;
        try { state = (await navigator.permissions.query({ name: 'microphone' })).state; } catch {}
        return { state, hasMediaDevices: Boolean(navigator.mediaDevices?.getUserMedia) };
      })()`, true).catch(() => null);
      micPermissionState = mic?.state || null;
      micPermissionOk = Boolean(mic?.hasMediaDevices && mic?.state === 'granted');

      await accountView.webContents.executeJavaScript(`(() => {
        const dot = (color) => 'data:image/svg+xml;utf8,' + encodeURIComponent(
          '<svg xmlns="http://www.w3.org/2000/svg" width="96" height="96">'
          + '<circle cx="48" cy="48" r="48" fill="' + color + '"/></svg>');
        const decoy = document.createElement('img');
        decoy.src = dot('#d4a017');
        decoy.alt = 'space icon';
        decoy.style.cssText = 'position:fixed;left:60%;top:45%;width:48px;height:48px;border-radius:50%;z-index:99998';
        document.body.appendChild(decoy);
        // Linked-account decoy: GitHub mark beside the account name in the
        // account corner. It must never be captured as the user avatar.
        const githubButton = document.createElement('button');
        githubButton.setAttribute('aria-label', 'Linked GitHub account');
        githubButton.style.cssText = 'position:fixed;left:18px;bottom:84px;width:52px;height:52px;padding:0;border-radius:50%;z-index:99999;background:transparent;border:0';
        const githubImg = document.createElement('img');
        githubImg.src = dot('#111111');
        githubImg.alt = 'GitHub octocat avatar';
        githubImg.className = 'avatar rounded-full';
        githubImg.style.cssText = 'width:48px;height:48px;border-radius:50%;display:block';
        githubButton.appendChild(githubImg);
        const githubName = document.createElement('span');
        githubName.textContent = 'GitHub';
        githubButton.appendChild(githubName);
        document.body.appendChild(githubButton);
        const button = document.createElement('button');
        button.setAttribute('aria-label', 'Profile account settings');
        button.style.cssText = 'position:fixed;left:18px;bottom:18px;width:52px;height:52px;padding:0;border-radius:50%;z-index:99999;background:transparent;border:0';
        const img = document.createElement('img');
        img.src = dot('#3f7f5f');
        img.alt = 'User avatar';
        img.className = 'avatar rounded-full';
        img.style.cssText = 'width:48px;height:48px;border-radius:50%;display:block';
        button.appendChild(img);
        document.body.appendChild(button);
        return true;
      })()`, true);
      await delay(600);
      await captureAvatar(activeAccountId);
      await delay(400);
      const avatarShown = await shellView.webContents.executeJavaScript(
        "Boolean(document.querySelector('.account.active img'))",
        true,
      ).catch(() => false);
      // The captured picture must be the green profile image, not the
      // black GitHub decoy or the gold space icon.
      const captured = accounts.find((item) => item.id === activeAccountId)?.avatarDataUrl;
      let avatarColorOk = false;
      if (captured) {
        const image = nativeImage.createFromDataURL(captured);
        if (!image.isEmpty()) {
          const { width, height } = image.getSize();
          const bitmap = image.toBitmap();
          const i = (Math.floor(height / 2) * width + Math.floor(width / 2)) * 4;
          const [b, g, r] = [bitmap[i], bitmap[i + 1], bitmap[i + 2]];
          avatarColorOk = g > 90 && g > r + 25 && g > b + 10;
        }
      }
      avatarDecoyRejected = avatarColorOk;
      avatarOk = Boolean(avatarShown && avatarColorOk);
      // Change the profile picture in the page; a recapture must follow it.
      const beforeRefresh = accounts.find((item) => item.id === activeAccountId)?.avatarDataUrl;
      await accountView.webContents.executeJavaScript(`(() => {
        const img = document.querySelector('button[aria-label="Profile account settings"] img');
        if (img) {
          img.src = 'data:image/svg+xml;utf8,' + encodeURIComponent(
            '<svg xmlns="http://www.w3.org/2000/svg" width="96" height="96">'
            + '<circle cx="48" cy="48" r="48" fill="#2f5fd0"/></svg>');
        }
        return Boolean(img);
      })()`, true);
      await delay(600);
      await captureAvatar(activeAccountId);
      await delay(300);
      const afterRefresh = accounts.find((item) => item.id === activeAccountId)?.avatarDataUrl;
      let refreshColorOk = false;
      if (afterRefresh && afterRefresh !== beforeRefresh) {
        const image = nativeImage.createFromDataURL(afterRefresh);
        if (!image.isEmpty()) {
          const { width, height } = image.getSize();
          const bitmap = image.toBitmap();
          const i = (Math.floor(height / 2) * width + Math.floor(width / 2)) * 4;
          const [b, g, r] = [bitmap[i], bitmap[i + 1], bitmap[i + 2]];
          refreshColorOk = b > 140 && b > r + 60 && b > g + 30;
        }
      }
      avatarRefreshOk = Boolean(refreshColorOk);

      // The profile picture may live in the top-right corner instead of
      // the account footer; moving it there must still be captured.
      await accountView.webContents.executeJavaScript(`(() => {
        const button = document.querySelector('button[aria-label="Profile account settings"]');
        if (button) {
          button.style.left = 'auto';
          button.style.bottom = 'auto';
          button.style.right = '18px';
          button.style.top = '18px';
          const img = button.querySelector('img');
          if (img) {
            img.src = 'data:image/svg+xml;utf8,' + encodeURIComponent(
              '<svg xmlns="http://www.w3.org/2000/svg" width="96" height="96">'
              + '<circle cx="48" cy="48" r="48" fill="#7a3fa0"/></svg>');
          }
        }
        return Boolean(button);
      })()`, true);
      await delay(600);
      await captureAvatar(activeAccountId);
      await delay(300);
      const cornerCaptured = accounts.find((item) => item.id === activeAccountId)?.avatarDataUrl;
      if (cornerCaptured && cornerCaptured !== afterRefresh) {
        const image = nativeImage.createFromDataURL(cornerCaptured);
        if (!image.isEmpty()) {
          const { width, height } = image.getSize();
          const bitmap = image.toBitmap();
          const i = (Math.floor(height / 2) * width + Math.floor(width / 2)) * 4;
          const [b, g, r] = [bitmap[i], bitmap[i + 1], bitmap[i + 2]];
          avatarCornerOk = r > 80 && b > 110 && g < 110;
        }
      }

      // A chat-message avatar in the centre column must never replace the
      // account picture, even when the real one is temporarily hidden.
      const beforeChatDecoy = accounts.find((item) => item.id === activeAccountId)?.avatarDataUrl;
      await accountView.webContents.executeJavaScript(`(() => {
        const button = document.querySelector('button[aria-label="Profile account settings"]');
        if (button) button.style.display = 'none';
        const wrap = document.createElement('div');
        wrap.className = 'message chat-bubble';
        wrap.style.cssText = 'position:fixed;left:55%;top:40%;z-index:99997';
        const img = document.createElement('img');
        img.src = 'data:image/svg+xml;utf8,' + encodeURIComponent(
          '<svg xmlns="http://www.w3.org/2000/svg" width="96" height="96">'
          + '<circle cx="48" cy="48" r="48" fill="#c0392b"/></svg>');
        img.alt = 'User avatar';
        img.className = 'avatar rounded-full';
        img.style.cssText = 'width:48px;height:48px;border-radius:50%;display:block';
        wrap.appendChild(img);
        document.body.appendChild(wrap);
        return true;
      })()`, true);
      await delay(600);
      await captureAvatar(activeAccountId);
      await delay(300);
      // Judge by the decoy's red colour, not by dataUrl equality: on a
      // real loaded page (Windows CI) a legitimate recapture may replace
      // the picture while the profile button is hidden, which is not the
      // decoy being captured. Unchanged also passes.
      const afterChatDecoy = accounts.find(
        (item) => item.id === activeAccountId,
      )?.avatarDataUrl;
      if (afterChatDecoy === beforeChatDecoy) {
        avatarChatDecoyRejected = true;
      } else if (afterChatDecoy) {
        const image = nativeImage.createFromDataURL(afterChatDecoy);
        if (!image.isEmpty()) {
          const { width, height } = image.getSize();
          const bitmap = image.toBitmap();
          const i = (Math.floor(height / 2) * width + Math.floor(width / 2)) * 4;
          const [b, g, r] = [bitmap[i], bitmap[i + 1], bitmap[i + 2]];
          avatarChatDecoyRejected = !(r > 140 && r > g + 70 && r > b + 70);
        }
      }

      // Avatar display switch: off shows initials without deleting the
      // captured picture; on shows the picture again immediately.
      const toggleState = await shellView.webContents.executeJavaScript(`(async () => {
        const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
        const toggle = document.querySelector('#show-user-avatar');
        if (!toggle) return null;
        const initiallyChecked = toggle.checked;
        const imgBefore = Boolean(document.querySelector('.account.active img'));
        toggle.click();
        await wait(600);
        const offChecked = toggle.checked;
        const imgOff = Boolean(document.querySelector('.account.active img'));
        const fallbackOff = Boolean(document.querySelector('.account.active .avatar-fallback'));
        toggle.click();
        await wait(600);
        const onChecked = toggle.checked;
        const imgOn = Boolean(document.querySelector('.account.active img'));
        return { initiallyChecked, imgBefore, offChecked, imgOff, fallbackOff, onChecked, imgOn };
      })()`, true).catch(() => null);
      avatarToggleOk = Boolean(
        toggleState?.initiallyChecked && toggleState?.imgBefore
        && toggleState?.offChecked === false && toggleState?.imgOff === false
        && toggleState?.fallbackOff
        && toggleState?.onChecked && toggleState?.imgOn
        && accounts.find((item) => item.id === activeAccountId)?.avatarDataUrl,
      );
    }
  } catch {}


  // Desktop-control smoke: real MCP calls against the local service with
  // the app's own token (never written to result.json).
  let desktopHealthOk = false;
  let desktopToolsOk = false;
  let desktopToolNames = [];
  let desktopListWindowsOk = false;
  let desktopWindowCount = null;
  let desktopCaptureOk = false;
  let desktopCaptureBytes = 0;
  let desktopControlGateOk = false;
  let desktopControlOk = false;
  let desktopEmergencyOk = false;
  const originalAllowControl = desktopSettings.allowControl;
  const originalConfirm = desktopSettings.confirmEachAction;
  try {
    const port = serviceClient?.status.port || 8765;
    const base = `http://127.0.0.1:${port}`;
    for (let attempt = 0; attempt < 40 && !desktopHealthOk; attempt += 1) {
      try {
        const health = await fetch(`${base}/health`);
        const body = await health.json().catch(() => null);
        desktopHealthOk = Boolean(health.ok && body?.ok);
      } catch { /* service still starting */ }
      if (!desktopHealthOk) await delay(500);
    }
    let rpcId = 0;
    const rpc = async (method, params = {}) => {
      rpcId += 1;
      const response = await fetch(`${base}/mcp`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          Authorization: `Bearer ${desktopToken}`,
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: rpcId, method, params }),
      });
      return response.json();
    };
    const callTool = async (name, args = {}) => {
      const payload = await rpc('tools/call', { name, arguments: args });
      return payload?.result || null;
    };
    if (desktopHealthOk) {
      const init = await rpc('initialize', { protocolVersion: '2025-06-18' });
      const listed = await rpc('tools/list', {});
      desktopToolNames = (listed?.result?.tools || []).map((tool) => tool.name).sort();
      const expectedTools = [
        'capture_screen', 'click', 'drag', 'focus_window', 'get_status',
        'get_ui_tree', 'hotkey', 'list_windows', 'scroll', 'type_text', 'wait',
      ];
      desktopToolsOk = Boolean(
        init?.result?.protocolVersion
        && expectedTools.every((name) => desktopToolNames.includes(name)),
      );

      const windowsResult = await callTool('list_windows', {});
      const windows = windowsResult?.structuredContent?.windows;
      desktopWindowCount = Array.isArray(windows) ? windows.length : null;
      desktopListWindowsOk = Boolean(
        windowsResult && !windowsResult.isError && Array.isArray(windows),
      );

      const capture = await callTool('capture_screen', { max_dimension: 800 });
      const image = (capture?.content || []).find((item) => item.type === 'image');
      const metadataText = (capture?.content || []).find((item) => item.type === 'text')?.text || '';
      desktopCaptureBytes = image?.data ? image.data.length : 0;
      desktopCaptureOk = Boolean(
        capture && !capture.isError && image?.mimeType === 'image/jpeg'
        && desktopCaptureBytes > 1000 && metadataText.includes('coordinate'),
      );

      await setConfirmEachAction(false);
      await setAllowControl(false);
      const gated = await callTool('click', { x: 5, y: 5 });
      desktopControlGateOk = Boolean(gated?.isError);

      await setAllowControl(true);
      const focused = await callTool('focus_window', {
        title_contains: 'Muse Multi',
      });
      const waited = focused && !focused.isError
        ? null
        : await callTool('wait', { seconds: 0.1 });
      desktopControlOk = Boolean(
        (focused && !focused.isError) || (waited && !waited.isError),
      );

      await emergencyStopDesktop();
      const afterStop = await callTool('click', { x: 5, y: 5 });
      const healthAfter = await fetch(`${base}/health`)
        .then((response) => response.json()).catch(() => null);
      desktopEmergencyOk = Boolean(
        !desktopSettings.allowControl
        && afterStop?.isError
        && healthAfter?.allow_control === false
        && healthAfter?.emergency_stopped === true,
      );
    }
  } catch {}
  // Restore the user's saved switches; smoke must not change their choice.
  try {
    await setConfirmEachAction(originalConfirm);
    await setAllowControl(originalAllowControl);
  } catch {}
  const desktopServiceRunning = Boolean(serviceClient?.status.running);
  // The shortcut is three keys and its registration state is reported
  // honestly: registered here must match Electron's own registry, and
  // the old four-key shortcut must be gone. A conflict on the test
  // machine is surfaced in the panel instead of failing the build.
  const emergencyShortcutOk = Boolean(
    EMERGENCY_SHORTCUT.split('+').length === 3
    && emergencyShortcutRegistered === globalShortcut.isRegistered(EMERGENCY_SHORTCUT)
    && !globalShortcut.isRegistered('Control+Alt+Shift+F12'),
  );

  // Tray / close-to-background / taskbar-flash smoke. The first-close
  // dialog itself needs a human, so smoke drives the same choice-recording
  // and close-handling functions the dialog uses, and suppresses the real
  // quit on the exit path. Original settings are restored afterwards.
  let trayOk = false;
  let closeLogicOk = false;
  let closeSettingsOk = false;
  let closeToBackgroundOk = false;
  let closeQuitPathOk = false;
  let flashGateOk = false;
  let flashTriggerOk = false;
  let flashStopOk = false;
  let replyWatcherOk = false;
  let backgroundServiceOk = false;
  let userDataPreservedOk = false;
  const originalCloseSettings = {
    closeToBackground: desktopSettings.closeToBackground,
    closeChoiceMade: desktopSettings.closeChoiceMade,
  };
  try {
    trayOk = Boolean(tray && !tray.isDestroyed());
    closeLogicOk = Boolean(
      closeActionFor({ closeChoiceMade: false, closeToBackground: true }, false) === 'prompt'
      && closeActionFor({ closeChoiceMade: true, closeToBackground: true }, false) === 'hide'
      && closeActionFor({ closeChoiceMade: true, closeToBackground: false }, false) === 'quit'
      && closeActionFor({ closeChoiceMade: false, closeToBackground: true }, true) === 'quit',
    );
    flashGateOk = Boolean(
      !shouldFlashForReply({ visible: true, minimized: false, focused: true })
      && shouldFlashForReply({ visible: true, minimized: false, focused: false })
      && shouldFlashForReply({ visible: true, minimized: true, focused: false })
      && shouldFlashForReply({ visible: false, minimized: false, focused: false }),
    );
    // Upgrade must not lose accounts/logins: when the legacy userData
    // directory exists it stays in use; a fresh install uses the new name.
    const fakeAppData = path.join(smokeDir, 'fake-appdata');
    userDataPreservedOk = Boolean(
      resolveLegacyUserDataPath(fakeAppData, () => true)
        === path.join(fakeAppData, LEGACY_APP_NAME)
      && resolveLegacyUserDataPath(fakeAppData, () => false) === null
      && accountsPath().startsWith(app.getPath('userData')),
    );

    // Settings switch in the panel drives the same setting.
    desktopSettings.closeToBackground = true;
    desktopSettings.closeChoiceMade = false;
    saveDesktopSettings();
    sendState();
    await delay(350);
    const switchState = await shellView.webContents.executeJavaScript(`(async () => {
      const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
      const toggle = document.querySelector('#close-to-background');
      if (!toggle) return null;
      const initiallyChecked = toggle.checked;
      toggle.click();
      await wait(500);
      const offChecked = toggle.checked;
      toggle.click();
      await wait(500);
      return { initiallyChecked, offChecked, onChecked: toggle.checked };
    })()`, true).catch(() => null);
    closeSettingsOk = Boolean(
      switchState?.initiallyChecked
      && switchState?.offChecked === false
      && switchState?.onChecked
      && desktopSettings.closeToBackground === true
      && desktopSettings.closeChoiceMade === true,
    );

    // First-close answer "keep in background": choice persists to disk,
    // window hides, desktop-control service keeps answering, a reply
    // while hidden starts the alert, restoring stops it.
    desktopSettings.closeChoiceMade = false;
    desktopSettings.closeToBackground = true;
    saveDesktopSettings();
    applyCloseChoice(true);
    const persisted = JSON.parse(fs.readFileSync(desktopSettingsPath(), 'utf8'));
    const closeResult = await handleCloseRequest();
    await delay(350);
    const hiddenOk = !mainWindow.isVisible();
    closeToBackgroundOk = Boolean(
      closeResult === 'hide' && hiddenOk
      && persisted.closeToBackground === true
      && persisted.closeChoiceMade === true,
    );
    const flashed = handleReplySignal(activeAccountId, 'notification');
    await delay(250);
    flashTriggerOk = Boolean(flashed && taskbarFlashing);
    try {
      const port = serviceClient?.status.port || 8765;
      const health = await fetch(`http://127.0.0.1:${port}/health`)
        .then((response) => response.json()).catch(() => null);
      // The sidecar is Windows-only; off Windows there is no service to
      // keep alive, and desktopHealthOk already gates Windows separately.
      backgroundServiceOk = Boolean(
        (health?.ok || (process.platform !== 'win32' && !desktopHealthOk))
        && !mainWindow.isVisible(),
      );
    } catch {}
    restoreMainWindow();
    await delay(450);
    flashStopOk = Boolean(
      mainWindow.isVisible() && !taskbarFlashing && !trayBlinkTimer,
    );
    if (mainWindow.isFocused()) {
      stopAttentionAlert();
      handleReplySignal(activeAccountId, 'notification');
      flashGateOk = flashGateOk && !taskbarFlashing;
    }

    // "Direct exit" choice reaches the quit path (suppressed in smoke).
    smokeSuppressQuit = true;
    smokeWouldQuit = false;
    applyCloseChoice(false);
    const quitResult = await handleCloseRequest();
    closeQuitPathOk = Boolean(
      quitResult === 'would-quit' && smokeWouldQuit && mainWindow.isVisible(),
    );
    smokeSuppressQuit = false;

    // Reply watcher: DOM text growth in the account page must reach the
    // main process as a signal.
    if (accountView && !accountView.webContents.isDestroyed()) {
      const signalsBefore = replySignalCount;
      await accountView.webContents.executeJavaScript(REPLY_WATCHER_SOURCE, true)
        .catch(() => null);
      await accountView.webContents.executeJavaScript(`(() => {
        window.__museReplyWatch?.rearm(0);
        const div = document.createElement('div');
        div.textContent = 'smoke reply '.repeat(40);
        (document.querySelector('main') || document.body).appendChild(div);
        return true;
      })()`, true).catch(() => null);
      for (let attempt = 0; attempt < 12 && replySignalCount <= signalsBefore; attempt += 1) {
        await delay(300);
      }
      replyWatcherOk = replySignalCount > signalsBefore;
    }
  } catch {}
  try {
    smokeSuppressQuit = false;
    desktopSettings.closeToBackground = originalCloseSettings.closeToBackground;
    desktopSettings.closeChoiceMade = originalCloseSettings.closeChoiceMade;
    saveDesktopSettings();
    sendState();
    stopAttentionAlert();
    if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.isVisible()) {
      restoreMainWindow();
      await delay(350);
    }
  } catch {}

  try {
    const shellImage = await shellView.webContents.capturePage();
    fs.writeFileSync(path.join(smokeDir, 'shell.png'), shellImage.toPNG());
  } catch {}
  let accountUrl = null;
  let accountTitle = null;
  let accountText = '';
  if (accountView) {
    accountUrl = accountView.webContents.getURL();
    accountTitle = accountView.webContents.getTitle();
    try {
      accountText = await accountView.webContents.executeJavaScript(
        'document.body ? document.body.innerText.slice(0, 300) : ""',
        true,
      );
    } catch {}
    try {
      const accountImage = await accountView.webContents.capturePage();
      fs.writeFileSync(path.join(smokeDir, 'account.png'), accountImage.toPNG());
    } catch {}
  }

  const iconPath = themeIconPath();
  const icon = nativeImage.createFromPath(iconPath);
  const iconLoaded = !icon.isEmpty();
  let iconTransparent = false;
  if (iconLoaded) {
    const { width, height } = icon.getSize();
    const bitmap = icon.toBitmap();
    const alphaAt = (x, y) => bitmap[(y * width + x) * 4 + 3];
    iconTransparent = alphaAt(0, 0) === 0
      && alphaAt(width - 1, 0) === 0
      && alphaAt(0, height - 1) === 0
      && alphaAt(width - 1, height - 1) === 0
      && alphaAt(Math.floor(width / 2), 4) === 0;
  }

  let iconUnifiedOk = false;
  let iconCardOk = false;
  try {
    const iconDir = app.isPackaged
      ? path.join(process.resourcesPath, 'icons')
      : path.join(__dirname, '..', 'build');
    const lightIcon = fs.readFileSync(path.join(iconDir, 'icon-light.png'));
    const darkIcon = fs.readFileSync(path.join(iconDir, 'icon-dark.png'));
    iconUnifiedOk = lightIcon.equals(darkIcon);
    // The unified artwork is the account-list card: white card, three
    // avatar rows with three lines. Sample card, first line and first
    // avatar pixels so a different artwork cannot pass unnoticed.
    if (iconLoaded) {
      const { width, height } = icon.getSize();
      const bitmap = icon.toBitmap(); // BGRA
      const pixel = (x, y) => {
        const sx = Math.floor((x / 1024) * width);
        const sy = Math.floor((y / 1024) * height);
        const i = (sy * width + sx) * 4;
        return { b: bitmap[i], g: bitmap[i + 1], r: bitmap[i + 2], a: bitmap[i + 3] };
      };
      const card = pixel(760, 785);
      const line = pixel(550, 722);
      const avatar = pixel(322, 700);
      iconCardOk = Boolean(
        card.a > 200 && card.r > 240 && card.g > 240 && card.b > 240
        && line.a > 200 && line.r < 80 && line.g < 90 && line.b < 110
        && avatar.a > 200 && avatar.b > 180 && avatar.r < 90,
      );
    }
  } catch {}

  const exeDir = path.dirname(process.execPath);
  const tileManifestPath = path.join(exeDir, 'MuseMulti.VisualElementsManifest.xml');
  const tileManifestOk = !app.isPackaged || (
    fs.existsSync(tileManifestPath)
    && fs.existsSync(path.join(exeDir, 'Assets', 'MuseMulti-150.png'))
    && fs.existsSync(path.join(exeDir, 'Assets', 'MuseMulti-70.png'))
    && fs.readFileSync(tileManifestPath, 'utf8').includes('BackgroundColor="transparent"')
  );

  const windowTitleOk = !mainWindow?.getTitle()?.trim();
  let darkStartupOk = false;
  let startupBackground = null;
  try {
    // Simulate the next launch for a dark Muse: stored theme must force a
    // dark frame/background before any page paints.
    desktopSettings.lastTheme = 'dark';
    desktopSettings.lastThemeSource = 'dark';
    saveDesktopSettings();
    startupBackground = applyStoredTheme();
    applyThemeBackgrounds();
    await delay(350);
    const shellBg = await shellView.webContents.executeJavaScript(
      "getComputedStyle(document.querySelector('#rail')).backgroundColor", true,
    ).catch(() => null);
    darkStartupOk = Boolean(
      nativeTheme.shouldUseDarkColors
      && startupBackground === '#202124'
      && shellBg === 'rgb(36, 38, 42)',
    );
  } catch {}

  const httpStatus = accountHttpStatus.get(activeAccountId)?.statusCode || null;
  const accountPageOk = !(httpStatus >= 400) && !String(accountText).includes('4xx Client Error');
  const result = {
    ok: Boolean(
      mainWindow && mainWindow.isVisible() && shellView && accountView
      && iconLoaded && iconTransparent && tileManifestOk
      && modalCancelOk && modalSaveOk && accountSwitchOk && simultaneousOnlineOk && loginFocusOk
      && frameThemeOk && loginButtonAbsent && avatarOk && avatarDecoyRejected
      && panelCloseAbsent && panelAvatarReturnOk && windowTitleOk && darkStartupOk
      && avatarRefreshOk && avatarCornerOk && avatarChatDecoyRejected
      && avatarToggleOk && emergencyShortcutOk
      && micPermissionOk
      && iconUnifiedOk && iconCardOk && accountPageOk
      && desktopHealthOk && desktopToolsOk && desktopListWindowsOk
      && desktopCaptureOk && desktopControlGateOk && desktopControlOk
      && desktopEmergencyOk && desktopServiceRunning
      && (process.platform !== 'win32' || trayOk)
      && closeLogicOk && closeSettingsOk && closeToBackgroundOk
      && closeQuitPathOk && flashGateOk && flashTriggerOk && flashStopOk
      && replyWatcherOk && backgroundServiceOk && userDataPreservedOk
    ),
    visible: Boolean(mainWindow?.isVisible()),
    darkMode: nativeTheme.shouldUseDarkColors,
    iconPath,
    iconLoaded,
    iconTransparent,
    tileManifestOk,
    modalCancelOk,
    modalSaveOk,
    accountSwitchOk,
    simultaneousOnlineOk,
    simultaneousState,
    modalState,
    loginFocusOk,
    loginFocus,
    frameThemeOk,
    frameTheme,
    pageTheme,
    themeSource: nativeTheme.themeSource,
    loginButtonAbsent,
    panelCloseAbsent,
    panelAvatarReturnOk,
    windowTitleOk,
    darkStartupOk,
    startupBackground,
    initialBackgroundColor,
    avatarOk,
    avatarDecoyRejected,
    avatarRefreshOk,
    avatarCornerOk,
    avatarChatDecoyRejected,
    avatarToggleOk,
    emergencyShortcutOk,
    emergencyShortcutRegistered,
    micPermissionOk,
    micPermissionState,
    iconUnifiedOk,
    iconCardOk,
    desktopHealthOk,
    desktopToolsOk,
    desktopToolNames,
    desktopListWindowsOk,
    desktopWindowCount,
    desktopCaptureOk,
    desktopCaptureBytes,
    desktopControlGateOk,
    desktopControlOk,
    desktopEmergencyOk,
    desktopServiceRunning,
    trayOk,
    trayError,
    closeLogicOk,
    closeSettingsOk,
    closeToBackgroundOk,
    closeQuitPathOk,
    flashGateOk,
    flashTriggerOk,
    flashStopOk,
    replyWatcherOk,
    backgroundServiceOk,
    userDataPreservedOk,
    userDataPath: app.getPath('userData'),
    userDataPinnedToLegacy,
    appName: app.getName(),
    title: mainWindow?.getTitle() || null,
    bounds: mainWindow?.getBounds() || null,
    shellUrl: shellView?.webContents.getURL() || null,
    accountUrl,
    accountTitle,
    accountHttpStatus: httpStatus,
    accountText,
    userAgent: accountView?.webContents.getUserAgent() || null,
    accountCount: accounts.length,
    activeAccountId,
  };
  fs.writeFileSync(path.join(smokeDir, 'result.json'), JSON.stringify(result, null, 2));
  app.quit();
}
