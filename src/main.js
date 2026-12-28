const {
  app,
  BrowserWindow,
  WebContentsView,
  clipboard,
  Menu,
  dialog,
  ipcMain,
  nativeImage,
  nativeTheme,
  session,
  shell,
} = require('electron');
const crypto = require('node:crypto');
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

app.setName('Muse 多账号桌面版');
if (!app.requestSingleInstanceLock()) app.quit();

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
  for (const view of accountViews.values()) {
    view.setBackgroundColor(nativeTheme.shouldUseDarkColors ? '#202124' : '#f3f4f6');
  }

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
          avatarDataUrl: typeof item.avatarDataUrl === 'string' ? item.avatarDataUrl : null,
          avatarMode: item.avatarMode === 'manual' ? 'manual' : 'auto',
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
    if (!isMuseUrl(requestingUrl)) return false;
    if (permission === 'notifications' || permission === 'fullscreen') return true;
    if (permission === 'clipboard-sanitized-write' || permission === 'clipboard-read') return true;
    if (permission === 'media') {
      const types = details.mediaTypes || [];
      return types.every((type) => type === 'audio' || type === 'video');
    }
    return false;
  };
  accountSession.setPermissionRequestHandler((_webContents, permission, callback, details) => {
    callback(allowed(permission, details.requestingUrl || '', details));
  });
  accountSession.setPermissionCheckHandler((_webContents, permission, requestingOrigin, details) => {
    return allowed(permission, requestingOrigin || details?.requestingUrl || '', details || {});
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

function createAccountView(account) {
  configureSession(account.id);
  const view = new WebContentsView({ webPreferences: secureWebPreferences(account.id) });
  view.setBackgroundColor(nativeTheme.shouldUseDarkColors ? '#202124' : '#f3f4f6');
  view.webContents.setUserAgent(browserUserAgent());
  view.webContents.setZoomFactor(1);
  attachAccountGuards(view.webContents, account.id);
  const scheduleAvatar = () => scheduleAvatarCapture(account.id);
  view.webContents.on('did-finish-load', scheduleAvatar);
  view.webContents.on('did-navigate-in-page', scheduleAvatar);
  view.webContents.on('did-navigate', scheduleAvatar);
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
  for (const [id, view] of accountViews) {
    const visible = id === activeAccountId && !modalOpen;
    view.setVisible(visible);
    view.setBounds({
      x: contentX,
      y: 0,
      width: Math.max(0, width - contentX),
      height,
    });
  }
}

function switchAccount(id) {
  if (!accounts.some((item) => item.id === id)) return false;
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
  if (!account || account.avatarMode !== 'auto' || id !== activeAccountId) return;
  clearTimeout(avatarTimers.get(id));
  avatarTimers.set(id, setTimeout(() => captureAvatar(id).catch(() => {}), delay));
}

async function captureAvatar(id) {
  const account = accounts.find((item) => item.id === id);
  const view = accountViews.get(id);
  if (!account || !view || account.avatarMode !== 'auto' || id !== activeAccountId) return;
  if (!isMuseUrl(view.webContents.getURL())) return;
  const rect = await view.webContents.executeJavaScript(`(() => {
    const words = [
      ['avatar', 100], ['profile', 90], ['account', 65], ['user', 55], ['muse', 18]
    ];
    const candidates = [];
    for (const img of document.images) {
      const r = img.getBoundingClientRect();
      const style = getComputedStyle(img);
      if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) continue;
      if (r.width < 20 || r.height < 20 || r.width > 96 || r.height > 96) continue;
      const ratio = r.width / r.height;
      if (ratio < 0.72 || ratio > 1.38) continue;
      if (r.bottom < 0 || r.right < 0 || r.top > innerHeight || r.left > innerWidth) continue;
      const text = [img.alt, img.title, img.getAttribute('aria-label'), img.className,
        img.id, img.currentSrc, img.src, img.parentElement?.className,
        img.parentElement?.getAttribute?.('aria-label')].join(' ').toLowerCase();
      let score = 0;
      for (const [word, value] of words) if (text.includes(word)) score += value;
      if (Math.abs(r.width - r.height) < 3) score += 12;
      if (r.left < 320 || r.top < 90 || r.bottom > innerHeight - 90) score += 8;
      if (r.width >= 28 && r.width <= 64) score += 10;
      candidates.push({ score, x: r.x, y: r.y, width: r.width, height: r.height });
    }
    candidates.sort((a, b) => b.score - a.score);
    return candidates[0] && candidates[0].score >= 35 ? candidates[0] : null;
  })()`, true);
  if (!rect) return;
  const image = await view.webContents.capturePage({
    x: Math.max(0, Math.floor(rect.x)),
    y: Math.max(0, Math.floor(rect.y)),
    width: Math.max(1, Math.ceil(rect.width)),
    height: Math.max(1, Math.ceil(rect.height)),
  });
  if (image.isEmpty()) return;
  const dataUrl = image.resize({ width: 96, height: 96, quality: 'best' }).toDataURL();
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
  ipcMain.handle('modal:set-open', (event, open) => {
    assertShellSender(event);
    modalOpen = Boolean(open);
    layout();
    if (!modalOpen) accountViews.get(activeAccountId)?.webContents.focus();
    return modalOpen;
  });
}

function createWindow() {
  loadAccounts();
  const windowIcon = nativeImage.createFromPath(themeIconPath());
  mainWindow = new BrowserWindow({
    width: 1320,
    height: 860,
    minWidth: 920,
    minHeight: 620,
    title: 'Muse 多账号桌面版',
    ...(windowIcon.isEmpty() ? {} : { icon: windowIcon }),
    autoHideMenuBar: true,
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#202124' : '#f3f4f6',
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
  mainWindow.contentView.addChildView(shellView);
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
  mainWindow.on('resize', layout);
  mainWindow.on('maximize', layout);
  mainWindow.on('unmaximize', layout);
  mainWindow.once('ready-to-show', showMainWindow);
  // The BrowserWindow itself has no page; its content is in child views.
  // Do not rely only on ready-to-show, or the app can stay hidden forever.
  setTimeout(showMainWindow, 1000);
  mainWindow.on('closed', () => {
    mainWindow = null;
    shellView = null;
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
  applyThemeIcon();
  scheduleFrameThemeSync(800);
  themeSyncTimer = setInterval(() => { syncFrameTheme().catch(() => {}); }, 700);
  themeSyncTimer.unref?.();
  if (smokeDir) setTimeout(() => runSmokeTest().catch((error) => {
    try {
      fs.mkdirSync(smokeDir, { recursive: true });
      fs.writeFileSync(path.join(smokeDir, 'result.json'), JSON.stringify({ ok: false, error: String(error?.stack || error) }, null, 2));
    } finally { app.quit(); }
  }), 12000);
});

app.on('second-instance', () => {
  if (mainWindow) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    showMainWindow();
    mainWindow.focus();
  }
});

app.on('window-all-closed', () => app.quit());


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

  const exeDir = path.dirname(process.execPath);
  const tileManifestPath = path.join(exeDir, 'MuseMultiAccountDesktop.VisualElementsManifest.xml');
  const tileManifestOk = !app.isPackaged || (
    fs.existsSync(tileManifestPath)
    && fs.existsSync(path.join(exeDir, 'Assets', 'MuseMultiAccountDesktop-150.png'))
    && fs.existsSync(path.join(exeDir, 'Assets', 'MuseMultiAccountDesktop-70.png'))
    && fs.readFileSync(tileManifestPath, 'utf8').includes('BackgroundColor="transparent"')
  );

  const httpStatus = accountHttpStatus.get(activeAccountId)?.statusCode || null;
  const accountPageOk = !(httpStatus >= 400) && !String(accountText).includes('4xx Client Error');
  const result = {
    ok: Boolean(
      mainWindow && mainWindow.isVisible() && shellView && accountView
      && iconLoaded && iconTransparent && tileManifestOk
      && modalCancelOk && modalSaveOk && accountSwitchOk && loginFocusOk
      && frameThemeOk && loginButtonAbsent && accountPageOk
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
    modalState,
    loginFocusOk,
    loginFocus,
    frameThemeOk,
    frameTheme,
    pageTheme,
    themeSource: nativeTheme.themeSource,
    loginButtonAbsent,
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
