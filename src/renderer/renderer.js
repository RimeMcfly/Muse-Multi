const api = window.desktopLink;
const accountsEl = document.querySelector('#accounts');
const modalEl = document.querySelector('#modal');
const renameInput = document.querySelector('#rename-input');
let state = null;
let renamingId = null;

function initials(name) {
  return [...String(name || 'M').trim()][0]?.toUpperCase() || 'M';
}

function renderAccounts() {
  accountsEl.replaceChildren();
  for (const account of state.accounts) {
    const button = document.createElement('button');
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
    button.addEventListener('click', () => api.switchAccount(account.id));
    button.addEventListener('contextmenu', (event) => {
      event.preventDefault();
      api.showAccountMenu(account.id);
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
}

async function openRename(id) {
  const account = state.accounts.find((item) => item.id === id);
  if (!account) return;
  renamingId = id;
  renameInput.value = account.name;
  modalEl.hidden = false;
  await api.setModalOpen(true);
  renameInput.focus();
  renameInput.select();
}

async function closeRename() {
  modalEl.hidden = true;
  renamingId = null;
  await api.setModalOpen(false);
}

document.querySelector('#add-account').addEventListener('click', async () => {
  const account = await api.addAccount();
  await refresh();
  if (account?.id) openRename(account.id);
});
document.querySelector('#login-account').addEventListener('click', () => api.navigateAccount('login'));
document.querySelector('#nav-back').addEventListener('click', () => api.navigateAccount('back'));
document.querySelector('#nav-forward').addEventListener('click', () => api.navigateAccount('forward'));
document.querySelector('#nav-reload').addEventListener('click', () => api.navigateAccount('reload'));
modalEl.addEventListener('click', (event) => {
  if (event.target === modalEl) closeRename();
});
window.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && !modalEl.hidden) closeRename();
  if (!state || !modalEl.hidden) return;
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'r') {
    event.preventDefault();
    api.navigateAccount('reload');
  } else if (event.altKey && event.key === 'ArrowLeft') {
    event.preventDefault();
    api.navigateAccount('back');
  } else if (event.altKey && event.key === 'ArrowRight') {
    event.preventDefault();
    api.navigateAccount('forward');
  } else if (event.ctrlKey && event.key === 'Tab') {
    event.preventDefault();
    const index = state.accounts.findIndex((item) => item.id === state.activeAccountId);
    const next = state.accounts[(index + (event.shiftKey ? -1 : 1) + state.accounts.length) % state.accounts.length];
    if (next) api.switchAccount(next.id);
  } else if (event.ctrlKey && /^[1-9]$/.test(event.key)) {
    const account = state.accounts[Number(event.key) - 1];
    if (account) {
      event.preventDefault();
      api.switchAccount(account.id);
    }
  }
});

api.onState((nextState) => {
  state = nextState;
  render();
});
api.onRenameRequest((id) => openRename(id));
refresh();
