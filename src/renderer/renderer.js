const api = window.desktopLink;
const accountsEl = document.querySelector('#accounts');
const modalEl = document.querySelector('#modal');
const modalTitle = document.querySelector('#modal-title');
const renameForm = document.querySelector('#rename-form');
const renameInput = document.querySelector('#rename-input');
const renameCancel = document.querySelector('#rename-cancel');
const renameSave = document.querySelector('#rename-save');
const loginButton = document.querySelector('#login-account');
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
    if (account.avatarDataUrl) {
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

function render() {
  if (!state) return;
  renderAccounts();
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
loginButton.addEventListener('click', async () => {
  if (loginButton.disabled) return;
  loginButton.disabled = true;
  loginButton.textContent = '打开中';
  try {
    await api.navigateAccount('login');
  } catch {
    // The main process falls back to reloading the Muse home page.
  } finally {
    loginButton.disabled = false;
    loginButton.textContent = '登录';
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
  if (event.key === 'F5' || ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'r')) {
    event.preventDefault();
    if (!modalEl.hidden) return;
    ignoreFailure(api.navigateAccount('reload'));
    return;
  }
  if (!state || !modalEl.hidden) return;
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
