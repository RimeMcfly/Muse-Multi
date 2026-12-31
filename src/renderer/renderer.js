const api = window.museDesktop;
const accountsEl = document.querySelector('#accounts');
const modalEl = document.querySelector('#modal');
const modalTitle = document.querySelector('#modal-title');
const renameForm = document.querySelector('#rename-form');
const renameInput = document.querySelector('#rename-input');
const renameCancel = document.querySelector('#rename-cancel');
const renameSave = document.querySelector('#rename-save');
let state = null;
let renamingId = null;
let modalMode = 'rename';
let savingModal = false;

function ignoreFailure(promise) {
  Promise.resolve(promise).catch(() => refresh().catch(() => {}));
}

function initials(name) {
  return [...String(name || 'M').trim()][0]?.toUpperCase() || 'M';
}

function renderAccounts() {
  accountsEl.replaceChildren();
  for (const account of state.accounts) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = `account${account.id === state.activeAccountId ? ' active' : ''}`;
    button.title = `${account.name}（右键管理）`;
    button.setAttribute('aria-label', account.name);
    const avatarWrap = document.createElement('span');
    avatarWrap.className = 'avatar-wrap';
    if (account.avatarDataUrl && state.desktop?.showUserAvatar !== false) {
      const img = document.createElement('img');
      img.src = account.avatarDataUrl;
      img.alt = '';
      avatarWrap.append(img);
    } else {
      const fallback = document.createElement('span');
      fallback.className = 'avatar-fallback';
      fallback.textContent = initials(account.name);
      avatarWrap.append(fallback);
    }
    const name = document.createElement('span');
    name.className = 'account-name';
    name.textContent = account.name;
    button.append(avatarWrap, name);
    button.addEventListener('click', () => ignoreFailure(api.switchAccount(account.id)));
    button.addEventListener('contextmenu', (event) => {
      event.preventDefault();
      ignoreFailure(api.showAccountMenu(account.id));
    });
    accountsEl.append(button);
  }
}

function renderDesktop() {
  const desktop = state?.desktop || {};
  const dot = document.querySelector('#desktop-dot');
  dot.className = `status-dot${desktop.running
    ? (desktop.allowControl ? ' on' : ' ready')
    : ''}`;
  document.querySelector('#desktop-control')
    .classList.toggle('active', Boolean(desktop.panelOpen));
  const panel = document.querySelector('#desktop-panel');
  panel.hidden = !desktop.panelOpen;

  const statusEl = document.querySelector('#service-status');
  statusEl.textContent = desktop.running
    ? (desktop.allowControl ? '运行中 · 可操控' : '运行中 · 只看不动')
    : (desktop.sidecarRunning ? '正在启动…' : '未运行');
  statusEl.className = `badge${desktop.running ? ' ok' : ''}`;
  document.querySelector('#service-detail').textContent = desktop.error
    ? `服务出错：${desktop.error}。点“重新启动服务”再试。`
    : '服务只在这台电脑本机运行（127.0.0.1:8765），外面连不进来，除非你开启下面的安全通道。';

  const allow = document.querySelector('#allow-control');
  if (document.activeElement !== allow) allow.checked = Boolean(desktop.allowControl);
  const confirm = document.querySelector('#confirm-each');
  if (document.activeElement !== confirm) confirm.checked = Boolean(desktop.confirmEachAction);
  const showAvatar = document.querySelector('#show-user-avatar');
  if (showAvatar && document.activeElement !== showAvatar) {
    showAvatar.checked = desktop.showUserAvatar !== false;
  }
  const closeToBackground = document.querySelector('#close-to-background');
  if (closeToBackground && document.activeElement !== closeToBackground) {
    closeToBackground.checked = desktop.closeToBackground !== false;
  }
  const shortcutNote = document.querySelector('#emergency-shortcut-note');
  if (shortcutNote) {
    shortcutNote.innerHTML = desktop.emergencyShortcutRegistered === false
      ? '急停快捷键 <kbd>Ctrl</kbd> + <kbd>Alt</kbd> + <kbd>F12</kbd> 注册失败，可能被其他软件占用。可用下面的“立即急停”按钮，或关掉“允许 Muse 操控”。'
      : '急停快捷键：<kbd>Ctrl</kbd> + <kbd>Alt</kbd> + <kbd>F12</kbd>，按一下立刻关掉“允许 Muse 操控”。';
  }
  document.querySelector('#local-address').textContent =
    desktop.localMcpUrl || 'http://127.0.0.1:8765/mcp';

  const ts = desktop.tailscale;
  const tsStatus = document.querySelector('#tailscale-status');
  tsStatus.textContent = !ts
    ? '检查中…'
    : !ts.installed
      ? '未安装'
      : !ts.connected
        ? '未登录'
        : ts.serveEnabled
          ? '通道已开启'
          : '已登录 · 通道未开';
  tsStatus.className = `badge${ts?.serveEnabled ? ' ok' : ''}`;
  document.querySelector('#tailscale-message').textContent =
    ts?.message || '正在检查 Tailscale…';
  const tsAddress = document.querySelector('#tailscale-address');
  tsAddress.hidden = !ts?.mcpUrl;
  tsAddress.textContent = ts?.mcpUrl || '';
  document.querySelector('#copy-tailscale').hidden = !ts?.mcpUrl;
  document.querySelector('#enable-tailscale').textContent = !ts?.installed
    ? '下载并安装 Tailscale'
    : ts.serveEnabled
      ? '通道已开启'
      : '开启通道';
  document.querySelector('#enable-tailscale').disabled = Boolean(ts?.serveEnabled);

  const logs = document.querySelector('#desktop-logs');
  logs.replaceChildren();
  for (const line of (desktop.logs || []).slice(-12).reverse()) {
    const item = document.createElement('li');
    item.textContent = line;
    logs.append(item);
  }
  if (!logs.children.length) {
    const item = document.createElement('li');
    item.textContent = '暂无动态。';
    logs.append(item);
  }
}

function render() {
  if (!state) return;
  renderAccounts();
  renderDesktop();
  const navigation = state.navigation || {};
  document.querySelector('#nav-back').disabled = !navigation.canGoBack;
  document.querySelector('#nav-forward').disabled = !navigation.canGoForward;
  document.querySelector('#nav-reload').classList.toggle('loading', Boolean(navigation.loading));
}

async function refresh() {
  state = await api.getState();
  render();
  return state;
}

async function showModal() {
  modalEl.hidden = false;
  try {
    await api.setModalOpen(true);
  } catch {
    // The dialog itself is already visible; do not trap the user in it.
  }
  renameInput.focus();
  renameInput.select();
}

async function openAddAccount() {
  if (!state) await refresh().catch(() => null);
  if (!state) return;
  modalMode = 'add';
  renamingId = null;
  modalTitle.textContent = '添加账号';
  renameInput.value = `账号 ${state.accounts.length + 1}`;
  await showModal();
}

async function openRename(id) {
  if (!state) await refresh().catch(() => null);
  const account = state?.accounts.find((item) => item.id === id);
  if (!account) return;
  modalMode = 'rename';
  renamingId = id;
  modalTitle.textContent = '账号名称';
  renameInput.value = account.name;
  await showModal();
}

async function closeRename() {
  if (savingModal) return;
  modalEl.hidden = true;
  renamingId = null;
  modalMode = 'rename';
  try {
    await api.setModalOpen(false);
  } catch {
    // Closing must always work, even if the main process state update fails.
  }
}

document.querySelector('#add-account').addEventListener('click', openAddAccount);

function copyFeedback(text) {
  document.querySelector('#copy-feedback').textContent = text;
}
document.querySelector('#desktop-control').addEventListener('click', () => {
  ignoreFailure(api.setPanelOpen(!state?.desktop?.panelOpen));
});
document.querySelector('#allow-control').addEventListener('change', (event) => {
  ignoreFailure(api.setAllowControl(event.target.checked));
});
document.querySelector('#confirm-each').addEventListener('change', (event) => {
  ignoreFailure(api.setConfirmEachAction(event.target.checked));
});
document.querySelector('#show-user-avatar').addEventListener('change', (event) => {
  ignoreFailure(api.setShowUserAvatar(event.target.checked));
});
document.querySelector('#close-to-background').addEventListener('change', (event) => {
  ignoreFailure(api.setCloseToBackground(event.target.checked));
});
document.querySelector('#emergency-stop').addEventListener('click', () => {
  ignoreFailure(api.emergencyStop());
});
document.querySelector('#restart-service').addEventListener('click', () => {
  ignoreFailure(api.restartService());
});
document.querySelector('#copy-token').addEventListener('click', async () => {
  await api.copyToken().catch(() => {});
  copyFeedback('连接令牌已复制。把它给 Muse，不要发给别人。');
});
document.querySelector('#copy-local').addEventListener('click', async () => {
  await api.copyLocalAddress().catch(() => {});
  copyFeedback('本机地址已复制。这个地址只有这台电脑自己能用。');
});
document.querySelector('#copy-tailscale').addEventListener('click', async () => {
  const ok = await api.copyTailscaleAddress().catch(() => false);
  copyFeedback(ok ? '通道地址已复制。把这个地址和令牌一起给 Muse。' : '通道地址还没准备好，先开启通道。');
});
document.querySelector('#rotate-token').addEventListener('click', async () => {
  await api.rotateToken().catch(() => {});
  copyFeedback('令牌已更换，旧令牌失效。重新复制新令牌给 Muse。');
});
document.querySelector('#enable-tailscale').addEventListener('click', async (event) => {
  event.target.disabled = true;
  event.target.textContent = '正在开启…';
  await api.enableTailscale().catch(() => {});
  await refresh().catch(() => {});
});
document.querySelector('#download-tailscale').addEventListener('click', () => {
  ignoreFailure(api.openTailscaleDownload());
});
document.querySelector('#refresh-tailscale').addEventListener('click', async () => {
  await api.refreshTailscale().catch(() => {});
  await refresh().catch(() => {});
});
renameCancel.addEventListener('click', closeRename);
renameForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (savingModal) return;
  const name = renameInput.value.trim();
  if (!name) {
    renameInput.focus();
    return;
  }
  savingModal = true;
  renameSave.disabled = true;
  renameCancel.disabled = true;
  try {
    if (modalMode === 'add') {
      await api.addAccount(name);
    } else if (renamingId) {
      await api.renameAccount(renamingId, name);
    }
    await refresh().catch(() => {});
    savingModal = false;
    await closeRename();
  } catch {
    renameInput.focus();
    renameInput.select();
  } finally {
    savingModal = false;
    renameSave.disabled = false;
    renameCancel.disabled = false;
  }
});
document.querySelector('#nav-back').addEventListener('click', () => ignoreFailure(api.navigateAccount('back')));
document.querySelector('#nav-forward').addEventListener('click', () => ignoreFailure(api.navigateAccount('forward')));
document.querySelector('#nav-reload').addEventListener('click', () => ignoreFailure(api.navigateAccount('reload')));
modalEl.addEventListener('click', (event) => {
  if (event.target === modalEl) closeRename();
});
window.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && !modalEl.hidden) closeRename();
  else if (event.key === 'Escape' && state?.desktop?.panelOpen) {
    ignoreFailure(api.setPanelOpen(false));
  }
  if (event.key === 'F5' || ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'r')) {
    event.preventDefault();
    if (!modalEl.hidden) return;
    ignoreFailure(api.navigateAccount('reload'));
    return;
  }
  if (!state || !modalEl.hidden || state.desktop?.panelOpen) return;
  if (event.altKey && event.key === 'ArrowLeft') {
    event.preventDefault();
    ignoreFailure(api.navigateAccount('back'));
  } else if (event.altKey && event.key === 'ArrowRight') {
    event.preventDefault();
    ignoreFailure(api.navigateAccount('forward'));
  } else if (event.ctrlKey && event.key === 'Tab') {
    event.preventDefault();
    const index = state.accounts.findIndex((item) => item.id === state.activeAccountId);
    const next = state.accounts[(index + (event.shiftKey ? -1 : 1) + state.accounts.length) % state.accounts.length];
    if (next) ignoreFailure(api.switchAccount(next.id));
  } else if (event.ctrlKey && /^[1-9]$/.test(event.key)) {
    const account = state.accounts[Number(event.key) - 1];
    if (account) {
      event.preventDefault();
      ignoreFailure(api.switchAccount(account.id));
    }
  }
});

api.onState((nextState) => {
  state = nextState;
  render();
});
api.onRenameRequest((id) => openRename(id));
refresh().catch(() => {});
