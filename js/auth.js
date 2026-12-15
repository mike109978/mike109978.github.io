// @ts-nocheck
/* ==========================================================================
   auth.js —— 多账号登录/注册门禁、本地访客模式、顶部用户胶囊、
   账号与云端同步弹窗、旧版单机数据导入提示、401 过期重新登录
   ========================================================================== */

import {
  loadConfig, saveConfig, escapeHtml,
  loadAuthSession, saveAuthSession, clearAuthSession,
  isCloudSession, getSyncState, subscribeSyncStatus,
  setUnauthorizedHandler, syncNow,
  hasLegacyUnmigratedData, importLegacyLocalData, dismissLegacyPrompt,
  getCurrentMeta
} from './storage.js?v=20261215d';

const USERNAME_RE = /^[a-z0-9_]{3,20}$/;

const auth = {
  tab: 'login',
  busy: false,
  reloginOpen: false
};

let deps = {
  showToast: null,
  confirm: null,
  onEnter: null,
  onDataChanged: null
};

let syncHintTimer = null;

function $(id) { return document.getElementById(id); }

function pad2(n) { return String(n).padStart(2, '0'); }

function formatTime(ts) {
  const n = Number(ts) || 0;
  if (!n) return '';
  const d = new Date(n);
  const now = new Date();
  const hm = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  if (d.toDateString() === now.toDateString()) return hm;
  return `${d.getMonth() + 1}/${d.getDate()} ${hm}`;
}

function toast(msg) {
  if (deps.showToast) deps.showToast(msg);
}

/* ------------------------------ 服务器地址与请求 ------------------------------ */
function getGateWorkerInput() {
  let base = String($('auth-worker-url').value || '').trim();
  base = base.replace(/\/+$/, '');
  base = base.replace(/\/api\/(chat|data)$/i, '');
  return base.replace(/\/+$/, '');
}

function resolveWorkerBase() {
  const gate = $('lock-gate');
  const onGate = gate && !gate.classList.contains('hidden');
  if (onGate) {
    const url = getGateWorkerInput();
    if (url && !/^https?:\/\//i.test(url)) {
      throw new Error('Worker 地址需以 https:// 或 http:// 开头');
    }
    const cfg = loadConfig();
    if ((cfg.workerUrl || '') !== url) {
      saveConfig(Object.assign(cfg, { workerUrl: url }));
    }
    if (url) $('auth-worker-url').value = url;
    return url;
  }
  let base = String(loadConfig().workerUrl || '').trim().replace(/\/+$/, '');
  base = base.replace(/\/api\/(chat|data)$/i, '');
  return base.replace(/\/+$/, '');
}

async function apiCall(path, body) {
  const base = resolveWorkerBase();
  if (!base) throw new Error('请先展开底部「服务器 / Worker 地址配置」填写 Worker URL');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  let res;
  try {
    res = await fetch(`${base}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body || {}),
      signal: controller.signal
    });
  } catch (e) {
    if (e && e.name === 'AbortError') throw new Error('请求超时，请检查 Worker 地址或网络');
    throw new Error('网络请求失败，请检查 Worker 地址与网络连接');
  } finally {
    clearTimeout(timer);
  }
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch (e) { /* ignore */ }
  if (!res.ok) {
    const msg = (data && (data.message || data.error)) || `服务器返回错误（HTTP ${res.status}）`;
    const err = new Error(msg);
    err.status = res.status;
    throw err;
  }
  if (!data) throw new Error('服务器返回格式异常');
  return data;
}

/* ------------------------------ 门禁基础 ------------------------------ */
function setAuthTab(tab) {
  auth.tab = tab === 'register' ? 'register' : 'login';
  document.querySelectorAll('[data-auth-tab]').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.authTab === auth.tab);
  });
  $('auth-login-panel').classList.toggle('hidden', auth.tab !== 'login');
  $('auth-register-panel').classList.toggle('hidden', auth.tab !== 'register');
  setAuthError('');
}

function setAuthError(msg) {
  const el = $('auth-error');
  if (el) el.textContent = msg || '';
}

function setGateBusy(action, busy) {
  auth.busy = Boolean(busy);
  const loginBtn = $('btn-auth-login');
  const regBtn = $('btn-auth-register');
  const guestBtn = $('btn-auth-guest');
  loginBtn.disabled = auth.busy;
  regBtn.disabled = auth.busy;
  guestBtn.disabled = auth.busy;
  loginBtn.textContent = (auth.busy && action === 'login') ? '登录中…' : '登录';
  regBtn.textContent = (auth.busy && action === 'register') ? '注册中…' : '注册并进入';
}

function lockGate() {
  document.body.style.overflow = 'hidden';
  const shell = document.querySelector('.app-shell');
  if (shell) shell.style.visibility = 'hidden';
  const intakeView = $('view-intake');
  if (intakeView) intakeView.classList.add('hidden');
  $('lock-gate').classList.remove('hidden');
  const cfg = loadConfig();
  if ($('auth-worker-url')) $('auth-worker-url').value = cfg.workerUrl || '';
  const details = document.querySelector('.auth-details');
  if (details && !cfg.workerUrl) details.open = true;
  setAuthTab('login');
  setAuthError('');
  setGateBusy('', false);
  setTimeout(() => {
    try {
      const u = $('auth-login-username');
      if (u && !u.value) u.focus();
      else {
        const p = $('auth-login-password');
        if (p) p.focus();
      }
    } catch (e) { /* ignore */ }
  }, 60);
}

function unlockGate() {
  document.body.style.overflow = '';
  const shell = document.querySelector('.app-shell');
  if (shell) shell.style.visibility = '';
  $('lock-gate').classList.add('hidden');
}

/* ------------------------------ 用户胶囊与同步状态 ------------------------------ */
function statusLabel(st, session) {
  if (!session || session.mode !== 'cloud') return '本地存储';
  const s = st && st.status;
  if (s === 'syncing') return '同步中…';
  if (s === 'pending') return '待同步';
  if (s === 'synced') return '已同步';
  if (s === 'error') return (st && st.message) || '同步失败';
  if (s === 'local') return '本地存储';
  return '未同步';
}

function renderSyncHint(state, session) {
  const el = $('sync-hint');
  if (!el) return;
  clearTimeout(syncHintTimer);
  if (!session) {
    el.textContent = '';
    el.className = 'sync-hint';
    return;
  }
  if (session.mode !== 'cloud') {
    el.textContent = '本地保存';
    el.className = 'sync-hint';
    return;
  }
  const s = state && state.status;
  if (s === 'syncing' || s === 'pending') {
    el.textContent = s === 'pending' ? '待同步' : '同步中…';
    el.className = 'sync-hint is-syncing';
  } else if (s === 'error') {
    el.textContent = '同步失败（已存本机）';
    el.className = 'sync-hint is-error';
  } else if (s === 'synced') {
    const t = formatTime((state && state.lastSyncAt) || getCurrentMeta().lastSyncAt);
    el.textContent = t ? `已同步 ${t}` : '已同步';
    el.className = 'sync-hint is-ok';
    syncHintTimer = setTimeout(() => {
      if (el.classList.contains('is-ok')) {
        el.textContent = '';
        el.className = 'sync-hint';
      }
    }, 4000);
  } else {
    el.textContent = '';
    el.className = 'sync-hint';
  }
}

function refreshUserUI(st) {
  const state = st || getSyncState();
  const session = loadAuthSession();
  const pill = $('user-pill');
  const nameEl = $('user-pill-name');
  if (!pill || !nameEl) return;
  if (!session) {
    nameEl.textContent = '未登录';
    pill.dataset.sync = 'idle';
  } else if (session.mode === 'guest') {
    nameEl.textContent = '本地访客';
    pill.dataset.sync = 'local';
  } else {
    nameEl.textContent = '@' + session.username;
    const s = state.status;
    pill.dataset.sync = s === 'synced' ? 'synced'
      : (s === 'syncing' || s === 'pending') ? 'syncing'
        : s === 'error' ? 'error' : 'idle';
  }
  renderSyncHint(state, session);
  const modal = $('modal-account');
  if (modal && !modal.classList.contains('hidden')) renderAccountInfo(state, session);
}

/* ------------------------------ 账号弹窗 ------------------------------ */
function renderAccountInfo(st, sessionArg) {
  const session = sessionArg || loadAuthSession();
  const state = st || getSyncState();
  const el = $('account-info');
  if (!el) return;
  const meta = getCurrentMeta();
  const syncBtn = $('btn-sync-now');
  const logoutBtn = $('btn-logout');
  if (!session) {
    el.innerHTML = '<div class="account-row"><span>当前身份</span><b>未登录</b></div>';
    if (syncBtn) syncBtn.disabled = true;
    if (logoutBtn) logoutBtn.textContent = '退出 / 切换账号';
    return;
  }
  if (session.mode === 'guest') {
    el.innerHTML = `
      <div class="account-row"><span>当前身份</span><b>本地访客</b></div>
      <div class="account-row"><span>数据存储</span><b>仅本机浏览器</b></div>
      <p class="account-help">访客模式的数据不会上传云端，也无法使用 AI 教练。注册并登录账号即可开启云端备份与 AI 问诊。</p>
    `;
    if (syncBtn) syncBtn.disabled = true;
    if (logoutBtn) logoutBtn.textContent = '退出访客模式';
    return;
  }
  const lastSync = (state && state.lastSyncAt) || meta.lastSyncAt || 0;
  el.innerHTML = `
    <div class="account-row"><span>当前账号</span><b>@${escapeHtml(session.username)}</b></div>
    <div class="account-row"><span>同步状态</span><b>${escapeHtml(statusLabel(state, session))}</b></div>
    <div class="account-row"><span>上次同步</span><b>${lastSync ? escapeHtml(formatTime(lastSync)) : '—'}</b></div>
    <div class="account-row"><span>本机近期修改</span><b>${meta.updatedAt ? escapeHtml(formatTime(meta.updatedAt)) : '—'}</b></div>
    <p class="account-help">数据同时保存在本机与云端；同一账号在其他设备登录时会拉取云端较新的版本。</p>
  `;
  if (syncBtn) syncBtn.disabled = false;
  if (logoutBtn) logoutBtn.textContent = '退出 / 切换账号';
}

function openAccountModal() {
  $('modal-account').classList.remove('hidden');
  renderAccountInfo();
}

function closeAccountModal() {
  $('modal-account').classList.add('hidden');
}

/* ------------------------------ 旧版数据导入提示条 ------------------------------ */
function refreshLegacyBanner() {
  const el = $('legacy-banner');
  if (!el) return;
  const gate = $('lock-gate');
  const gateHidden = gate && gate.classList.contains('hidden');
  el.classList.toggle('hidden', !(gateHidden && hasLegacyUnmigratedData()));
}

function emitEnter(reason) {
  refreshUserUI();
  refreshLegacyBanner();
  if (deps.onEnter) deps.onEnter(reason);
}

function emitDataChanged(reason) {
  if (deps.onDataChanged) deps.onDataChanged(reason);
  refreshUserUI();
  refreshLegacyBanner();
}

/* ------------------------------ 登录 / 注册 / 访客 ------------------------------ */
async function enterCloudSession(username, token, cloudData) {
  saveAuthSession({ mode: 'cloud', username, token, loggedInAt: Date.now() });
  unlockGate();
  emitEnter('login');
  try {
    const res = await syncNow(cloudData || null);
    if (res && res.action === 'pull') {
      emitDataChanged('sync-pull');
    } else {
      refreshUserUI();
      refreshLegacyBanner();
    }
  } catch (err) {
    if (!(err && err.code === 'unauthorized')) {
      toast('云端同步失败，当前使用本机数据');
    }
    refreshLegacyBanner();
  }
}

async function doLogin() {
  if (auth.busy) return;
  const username = $('auth-login-username').value.trim().toLowerCase();
  const password = $('auth-login-password').value;
  if (!username || !password) {
    setAuthError('请输入用户名和密码');
    return;
  }
  setAuthError('');
  setGateBusy('login', true);
  try {
    const res = await apiCall('/api/login', { username, password });
    if (!res || !res.token) throw new Error('服务器返回登录信息不完整');
    $('auth-login-password').value = '';
    setGateBusy('', false);
    await enterCloudSession(res.username || username, res.token, res.cloudData || null);
  } catch (err) {
    setGateBusy('', false);
    setAuthError((err && err.message) || '登录失败，请稍后重试');
  }
}

async function doRegister() {
  if (auth.busy) return;
  const username = $('auth-reg-username').value.trim().toLowerCase();
  const password = $('auth-reg-password').value;
  const inviteCode = $('auth-reg-invite').value.trim();
  if (!USERNAME_RE.test(username)) {
    setAuthError('用户名需为 3-20 位字母、数字或下划线');
    return;
  }
  if (password.length < 6) {
    setAuthError('密码至少 6 位');
    return;
  }
  if (!inviteCode) {
    setAuthError('请输入邀请码（向管理员获取）');
    return;
  }
  setAuthError('');
  setGateBusy('register', true);
  try {
    const res = await apiCall('/api/register', { username, password, inviteCode });
    if (!res || !res.token) throw new Error('服务器返回注册信息不完整');
    $('auth-reg-password').value = '';
    $('auth-reg-invite').value = '';
    setGateBusy('', false);
    await enterCloudSession(res.username || username, res.token, null);
  } catch (err) {
    setGateBusy('', false);
    setAuthError((err && err.message) || '注册失败，请稍后重试');
  }
}

function enterGuest() {
  if (auth.busy) return;
  saveAuthSession({ mode: 'guest' });
  $('auth-reg-username').value = '';
  $('auth-reg-password').value = '';
  $('auth-reg-invite').value = '';
  unlockGate();
  emitEnter('guest');
  toast('已进入本地访客模式');
}

/* ------------------------------ 退出 / 手动同步 ------------------------------ */
function doLogout() {
  const session = loadAuthSession();
  const isGuest = session && session.mode === 'guest';
  const run = () => {
    const prevName = session && session.mode === 'cloud' ? session.username : '';
    closeAccountModal();
    $('modal-relogin').classList.add('hidden');
    auth.reloginOpen = false;
    clearAuthSession();
    lockGate();
    if (prevName) $('auth-login-username').value = prevName;
    emitEnter('logout');
  };
  if (deps.confirm) {
    deps.confirm(
      isGuest ? '退出访客模式？' : '退出当前账号？',
      isGuest
        ? '本地访客数据仍会保留在本机浏览器中，再次以访客进入可继续使用。'
        : '本机与云端的已同步数据都会保留，重新登录账号即可恢复。',
      run
    );
  } else {
    run();
  }
}

async function manualSync() {
  if (!isCloudSession()) {
    toast('访客模式为纯本地存储，登录账号后可云端同步');
    return;
  }
  const btn = $('btn-sync-now');
  if (!btn || btn.disabled) return;
  const oldText = btn.textContent;
  btn.disabled = true;
  btn.textContent = '同步中…';
  try {
    const res = await syncNow();
    if (res && res.action === 'pull') emitDataChanged('manual-sync-pull');
    else refreshUserUI();
    refreshLegacyBanner();
    if (res && res.action === 'pull') toast('已从云端拉取最新数据');
    else if (res && res.action === 'push') toast('已把本机数据上传云端');
    else toast('云端数据已是最新');
  } catch (err) {
    if (err && err.code === 'unauthorized') toast('登录已过期，请重新登录');
    else toast('云端同步失败，请稍后重试');
  } finally {
    btn.disabled = false;
    btn.textContent = oldText || '立即云端同步';
    renderAccountInfo();
  }
}

/* ------------------------------ 401 过期重新登录 ------------------------------ */
function showRelogin() {
  const session = loadAuthSession();
  if (!session || session.mode !== 'cloud' || !session.username) return;
  if (auth.reloginOpen) return;
  auth.reloginOpen = true;
  $('relogin-username').value = '@' + session.username;
  $('relogin-password').value = '';
  $('relogin-error').textContent = '';
  $('btn-relogin-submit').disabled = false;
  $('btn-relogin-submit').textContent = '重新登录';
  $('modal-relogin').classList.remove('hidden');
  setTimeout(() => {
    try { $('relogin-password').focus(); } catch (e) { /* ignore */ }
  }, 50);
}

function hideRelogin() {
  auth.reloginOpen = false;
  $('modal-relogin').classList.add('hidden');
}

async function submitRelogin() {
  const session = loadAuthSession();
  if (!session || session.mode !== 'cloud') {
    hideRelogin();
    return;
  }
  const password = $('relogin-password').value;
  if (!password) {
    $('relogin-error').textContent = '请输入密码';
    return;
  }
  const btn = $('btn-relogin-submit');
  if (btn.disabled) return;
  btn.disabled = true;
  btn.textContent = '登录中…';
  $('relogin-error').textContent = '';
  try {
    const res = await apiCall('/api/login', { username: session.username, password });
    if (!res || !res.token) throw new Error('服务器返回登录信息不完整');
    saveAuthSession({ mode: 'cloud', username: res.username || session.username, token: res.token });
    hideRelogin();
    $('relogin-password').value = '';
    refreshUserUI();
    toast('已重新登录');
    syncNow().then(result => {
      if (result && result.action === 'pull') emitDataChanged('relogin-sync-pull');
      else refreshUserUI();
    }).catch(() => { /* status already shown */ });
  } catch (err) {
    $('relogin-error').textContent = (err && err.message) || '重新登录失败';
  } finally {
    btn.disabled = false;
    btn.textContent = '重新登录';
  }
}

/* ------------------------------ 初始化 ------------------------------ */
export function initAuth(dependencies) {
  deps = Object.assign(deps, dependencies || {});
  const cfg0 = loadConfig();
  if ($('auth-worker-url')) $('auth-worker-url').value = cfg0.workerUrl || '';
  const details0 = document.querySelector('.auth-details');
  if (details0 && !cfg0.workerUrl) details0.open = true;

  setUnauthorizedHandler(showRelogin);

  $('auth-tabs').addEventListener('click', e => {
    const btn = e.target.closest('[data-auth-tab]');
    if (!btn || auth.busy) return;
    setAuthTab(btn.dataset.authTab);
  });

  $('btn-auth-login').addEventListener('click', doLogin);
  ['auth-login-username', 'auth-login-password'].forEach(id => {
    const el = $(id);
    if (el) el.addEventListener('keydown', e => { if (e.key === 'Enter') doLogin(); });
  });

  $('btn-auth-register').addEventListener('click', doRegister);
  ['auth-reg-username', 'auth-reg-password', 'auth-reg-invite'].forEach(id => {
    const el = $(id);
    if (el) el.addEventListener('keydown', e => { if (e.key === 'Enter') doRegister(); });
  });
  $('btn-auth-guest').addEventListener('click', enterGuest);

  const workerInput = $('auth-worker-url');
  if (workerInput) {
    workerInput.addEventListener('change', () => {
      try {
        const url = getGateWorkerInput();
        if (url && !/^https?:\/\//i.test(url)) return;
        const cfg = loadConfig();
        if ((cfg.workerUrl || '') !== url) saveConfig(Object.assign(cfg, { workerUrl: url }));
        workerInput.value = url;
      } catch (e) { /* ignore */ }
    });
  }

  $('user-pill').addEventListener('click', openAccountModal);
  $('btn-close-account').addEventListener('click', closeAccountModal);
  $('btn-sync-now').addEventListener('click', manualSync);
  $('btn-logout').addEventListener('click', doLogout);
  const lockBtn = $('btn-lock-gate');
  if (lockBtn) lockBtn.addEventListener('click', doLogout);

  $('btn-relogin-submit').addEventListener('click', submitRelogin);
  $('btn-relogin-cancel').addEventListener('click', hideRelogin);
  const reloginPwd = $('relogin-password');
  if (reloginPwd) reloginPwd.addEventListener('keydown', e => { if (e.key === 'Enter') submitRelogin(); });

  $('btn-legacy-import').addEventListener('click', () => {
    try {
      const res = importLegacyLocalData();
      const n = res && res.logs ? res.logs.length : 0;
      refreshLegacyBanner();
      emitDataChanged('legacy-import');
      toast(`已导入本机原有训练数据（${n} 条训练记录）`);
    } catch (err) {
      toast((err && err.message) || '导入失败');
    }
  });
  $('btn-legacy-dismiss').addEventListener('click', () => {
    dismissLegacyPrompt();
    refreshLegacyBanner();
  });

  subscribeSyncStatus(st => refreshUserUI(st));

  const session = loadAuthSession();
  if (session && session.username) {
    unlockGate();
    refreshUserUI();
    emitEnter('auto');
    if (session.mode === 'cloud' && session.token) {
      syncNow().then(res => {
        if (res && res.action === 'pull') emitDataChanged('auto-sync-pull');
        refreshLegacyBanner();
      }).catch(() => { refreshLegacyBanner(); });
    } else {
      refreshLegacyBanner();
    }
  } else {
    lockGate();
  }
  refreshUserUI();
}
