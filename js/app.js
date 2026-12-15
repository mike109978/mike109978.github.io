// @ts-nocheck
/* ==========================================================================
   app.js —— 应用入口：密码门禁、Tab 路由、首页/统计/设置渲染、
   AI 接口配置与测试、课表编辑器、备份导入导出，以及各模块装配
   ========================================================================== */

import {
  KEYS, clone, formatDateKey, formatSec, escapeHtml, isTimerExercise, targetLabel, genId,
  loadConfig, saveConfig, loadPlan, savePlan, defaultPlan, loadLogs,
  getAccessPin, setAccessPin, migrateLegacy, exportBackup, importBackup
} from './storage.js';
import { initPlayer, startWorkout } from './player.js';
import { initIntake, refreshIntakeEntry } from './intake.js';
import { initReview, openReview } from './review.js';
import { testConnection, describeError, isLLMConfigured, isCustomMode } from './llm.js';

const state = {
  plan: null,
  logs: [],
  activeTab: 'train',
  deloadMode: false,
  editingWorkoutId: 'A',
  editingDraft: [],
  apiMode: 'worker_proxy',
  testing: false
};

function $(id) { return document.getElementById(id); }

/* ------------------------------ 通用 UI ------------------------------ */
let toastTimer = null;
function showToast(msg) {
  const el = $('toast');
  if (!el) return;
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 2300);
}

let confirmCb = null;
function openConfirm(title, desc, onOk) {
  $('confirm-title').textContent = title;
  $('confirm-desc').textContent = desc;
  confirmCb = onOk;
  $('modal-confirm').classList.remove('hidden');
}

/* ------------------------------ 访问密码门 ------------------------------ */
const GATE_HASH = 'a9fd95f5f6cc09fb1e8fb776c46a9304c5efa30acfc8529efd18db759994f61a';

function sha256Hex(str) {
  function rr(x, n) { return (x >>> n) | (x << (32 - n)); }
  const K = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2
  ];
  const bytes = [];
  for (let i = 0; i < str.length; i++) {
    let c = str.charCodeAt(i);
    if (c < 0x80) bytes.push(c);
    else if (c < 0x800) bytes.push(0xc0 | (c >> 6), 0x80 | (c & 63));
    else bytes.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
  }
  const bitLen = bytes.length * 8;
  bytes.push(0x80);
  while (bytes.length % 64 !== 56) bytes.push(0);
  const hi = Math.floor(bitLen / 0x100000000);
  bytes.push((hi >>> 24) & 255, (hi >>> 16) & 255, (hi >>> 8) & 255, hi & 255);
  bytes.push((bitLen >>> 24) & 255, (bitLen >>> 16) & 255, (bitLen >>> 8) & 255, bitLen & 255);
  let H = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];
  const w = new Array(64);
  for (let off = 0; off < bytes.length; off += 64) {
    for (let i = 0; i < 16; i++) {
      w[i] = ((bytes[off + i * 4] << 24) | (bytes[off + i * 4 + 1] << 16) | (bytes[off + i * 4 + 2] << 8) | bytes[off + i * 4 + 3]) >>> 0;
    }
    for (let i = 16; i < 64; i++) {
      const s0 = rr(w[i - 15], 7) ^ rr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rr(w[i - 2], 17) ^ rr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let a = H[0], b = H[1], c = H[2], d = H[3], e = H[4], f = H[5], g = H[6], h = H[7];
    for (let i = 0; i < 64; i++) {
      const S1 = rr(e, 6) ^ rr(e, 11) ^ rr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const t1 = (h + S1 + ch + K[i] + w[i]) >>> 0;
      const S0 = rr(a, 2) ^ rr(a, 13) ^ rr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (S0 + maj) >>> 0;
      h = g; g = f; f = e; e = (d + t1) >>> 0;
      d = c; c = b; b = a; a = (t1 + t2) >>> 0;
    }
    H = [
      (H[0] + a) >>> 0, (H[1] + b) >>> 0, (H[2] + c) >>> 0, (H[3] + d) >>> 0,
      (H[4] + e) >>> 0, (H[5] + f) >>> 0, (H[6] + g) >>> 0, (H[7] + h) >>> 0
    ];
  }
  return H.map(x => x.toString(16).padStart(8, '0')).join('');
}

function initGate() {
  const gate = $('lock-gate');
  const shell = document.querySelector('.app-shell');
  const input = $('lock-input');
  const errEl = $('lock-error');
  const btn = $('lock-submit');

  function lock() {
    document.body.style.overflow = 'hidden';
    shell.style.visibility = 'hidden';
    const intakeView = $('view-intake');
    if (intakeView) intakeView.classList.add('hidden');
    gate.classList.remove('hidden');
    input.value = '';
    errEl.textContent = '';
    setTimeout(() => { try { input.focus(); } catch (e) {} }, 60);
  }
  function unlock() {
    document.body.style.overflow = '';
    shell.style.visibility = '';
    gate.classList.add('hidden');
  }
  function tryUnlock() {
    const val = input.value.trim();
    if (!val) { errEl.textContent = '请输入密码'; return; }
    if (sha256Hex(val) === GATE_HASH) {
      try { localStorage.setItem(KEYS.GATE, GATE_HASH); } catch (e) {}
      // 解锁密码同时作为 Worker 中转的 X-Access-Pin
      setAccessPin(val);
      unlock();
    } else {
      errEl.textContent = '密码错误，请重试';
      input.select();
    }
  }

  btn.addEventListener('click', tryUnlock);
  input.addEventListener('keydown', e => { if (e.key === 'Enter') tryUnlock(); });
  $('btn-lock-gate').addEventListener('click', () => {
    try { localStorage.removeItem(KEYS.GATE); } catch (e) {}
    setAccessPin('');
    lock();
  });

  let unlocked = false;
  try { unlocked = localStorage.getItem(KEYS.GATE) === GATE_HASH; } catch (e) {}
  // 已记住解锁但缺少访问口令（例如首次升级）时，要求再输入一次以同步口令
  if (unlocked && getAccessPin()) unlock();
  else lock();
}

/* ------------------------------ Tab 路由 ------------------------------ */
function switchTab(tabName) {
  state.activeTab = tabName;
  ['train', 'stats', 'settings'].forEach(t => {
    $(`tab-${t}`).classList.toggle('hidden', t !== tabName);
  });
  document.querySelectorAll('.nav-item').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.tab === tabName);
  });
  if (tabName === 'train') renderTrainTab();
  if (tabName === 'stats') renderStatsTab();
  if (tabName === 'settings') { renderSettingsTab(); renderApiConfig(); }
}

/* ------------------------------ 首页渲染 ------------------------------ */
function computeStreak(dateSet) {
  let streak = 0;
  const d = new Date();
  if (!dateSet.has(formatDateKey(d))) d.setDate(d.getDate() - 1);
  while (dateSet.has(formatDateKey(d))) {
    streak++;
    d.setDate(d.getDate() - 1);
  }
  return streak;
}

function checkFatigueWarning() {
  const logs = loadLogs();
  const nonRest = logs.filter(l => l.workoutId !== 'REST');
  if (nonRest.length < 3) return false;
  const last3 = nonRest.slice(-3);
  return last3.every(l => Number(l.rpe) >= 9);
}

function getRpeBadgeClass(rpe) {
  const n = Number(rpe);
  if (n <= 6) return 'badge-sky';
  if (n <= 8) return 'badge-emerald';
  if (n === 9) return 'badge-amber';
  return 'badge-coral';
}

function renderTrainTab() {
  state.plan = loadPlan();
  const logs = loadLogs();
  state.logs = logs;
  const workouts = state.plan.workouts || [];

  const now = new Date();
  const weekNames = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
  const todayKey = formatDateKey(now);
  const todayDow = now.getDay();

  $('today-date-label').textContent = `${now.getMonth() + 1}月${now.getDate()}日 · ${weekNames[todayDow]}`;

  const dateSet = new Set(logs.map(l => l.date));
  $('stat-streak').textContent = computeStreak(dateSet);
  $('stat-total').textContent = dateSet.size;

  const statusBadge = $('today-status-badge');
  if (dateSet.has(todayKey)) {
    statusBadge.textContent = '今日已打卡';
    statusBadge.className = 'badge badge-emerald';
  } else {
    statusBadge.textContent = '今日待练';
    statusBadge.className = 'badge badge-neutral';
  }

  // 本周圆点
  const dotsEl = $('week-dots');
  dotsEl.innerHTML = '';
  const labels = ['一', '二', '三', '四', '五', '六', '日'];
  const diffMon = todayDow === 0 ? -6 : 1 - todayDow;
  const mon = new Date(now);
  mon.setDate(now.getDate() + diffMon);
  for (let i = 0; i < 7; i++) {
    const d = new Date(mon);
    d.setDate(mon.getDate() + i);
    const k = formatDateKey(d);
    const col = document.createElement('div');
    col.className = `day-col${k === todayKey ? ' is-today' : ''}${dateSet.has(k) ? ' is-done' : ''}`;
    col.innerHTML = `<span class="day-label">${labels[i]}</span><div class="day-dot">${dateSet.has(k) ? '✓' : ''}</div>`;
    dotsEl.appendChild(col);
  }

  // 疲劳预警横幅
  const fatigued = checkFatigueWarning();
  $('fatigue-banner').classList.toggle('hidden', !fatigued || state.deloadMode);

  // 减载开关状态
  $('btn-toggle-deload').classList.toggle('on', state.deloadMode);
  $('deload-card').classList.toggle('active', state.deloadMode);

  // 课表卡片
  const cardsEl = $('workout-cards');
  cardsEl.innerHTML = '';
  workouts.forEach(w => {
    const isRec = Array.isArray(w.recDays) && w.recDays.includes(todayDow);
    const lastLog = [...logs].reverse().find(l => l.workoutId === w.id);

    const card = document.createElement('div');
    card.className = `workout-card${isRec ? ' is-rec' : ''}`;

    const previewRows = (w.exercises || []).map(ex => {
      const effSets = (state.deloadMode && ex.variant === 'strength')
        ? Math.max(2, Math.floor((Number(ex.sets) || 2) / 2))
        : ex.sets;
      const lvStr = ex.variant === 'strength' ? `Lv.${ex.level || 1} ` : '';
      return `
        <div class="wc-ex-row">
          <span class="wc-ex-name">${escapeHtml(ex.name)}</span>
          <span class="wc-ex-meta">${lvStr}${effSets}×${escapeHtml(targetLabel(ex))} · 休${ex.restSec}s</span>
        </div>
      `;
    }).join('');

    card.innerHTML = `
      <div class="wc-top">
        <div>
          <div class="wc-title-row">
            <span class="wc-code">${escapeHtml(w.code)}</span>
            ${isRec ? '<span class="badge badge-emerald">今日推荐</span>' : ''}
          </div>
          <div class="wc-name">${escapeHtml(w.name)}${w.recLabel ? ` · ${escapeHtml(w.recLabel)}` : ''}</div>
        </div>
        ${lastLog ? `<span class="badge ${getRpeBadgeClass(lastLog.rpe)}">上次 ${Number(lastLog.rpe) || 0}分</span>` : ''}
      </div>
      <div class="wc-preview">${previewRows}</div>
      <div class="wc-actions">
        <button class="btn-start-card${state.deloadMode ? ' deload' : ''}" data-start="${escapeHtml(w.id)}">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor"><polygon points="6 4 20 12 6 20 6 4"/></svg>
          <span>${state.deloadMode ? '以减载模式开练' : '开始训练'}</span>
        </button>
        <button class="btn-edit-card" data-edit="${escapeHtml(w.id)}">编辑</button>
      </div>
    `;
    cardsEl.appendChild(card);
  });
}

/* ------------------------------ 统计页 ------------------------------ */
function renderSrpeChart(logs) {
  const container = $('srpe-chart-container');
  const recent = logs.slice(-14);

  if (!recent.length) {
    container.innerHTML = '<div style="height:150px;display:flex;align-items:center;justify-content:center;color:var(--text-muted);font-size:13px;">完成训练后自动生成 sRPE 强度曲线</div>';
    return;
  }

  const W = 340, H = 165;
  const padL = 26, padR = 14, padT = 14, padB = 24;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;

  const scoreOf = l => {
    const v = l.feedback && l.feedback.srpe !== undefined ? l.feedback.srpe : l.rpe;
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? Math.max(1, Math.min(10, n)) : 7;
  };

  const yFor = val => padT + plotH * (1 - (val - 1) / 9);
  const xFor = idx => recent.length === 1
    ? padL + plotW / 2
    : padL + (plotW / (recent.length - 1)) * idx;

  // 7~8 分淡翠绿黄金带
  const y8 = yFor(8);
  const y7 = yFor(7);

  let gridLines = '';
  [2, 4, 6, 8, 10].forEach(v => {
    const y = yFor(v).toFixed(1);
    gridLines += `<line x1="${padL}" y1="${y}" x2="${W - padR}" y2="${y}" stroke="rgba(255,255,255,0.06)" stroke-width="1"/>`;
    gridLines += `<text x="${padL - 6}" y="${Number(y) + 3}" text-anchor="end" fill="#64748B" font-size="9">${v}</text>`;
  });

  const pts = recent.map((l, i) => `${xFor(i).toFixed(1)},${yFor(scoreOf(l)).toFixed(1)}`).join(' ');
  const dots = recent.map((l, i) => {
    const score = scoreOf(l);
    const cx = xFor(i).toFixed(1);
    const cy = yFor(score).toFixed(1);
    const color = score <= 6 ? '#38BDF8' : (score <= 8 ? '#22C55E' : (score === 9 ? '#F59E0B' : '#F43F5E'));
    const showLabel = i === 0 || i === recent.length - 1 || i % 3 === 0;
    const dateShort = String(l.date || '').slice(5);
    return `
      <circle cx="${cx}" cy="${cy}" r="4" fill="${color}" stroke="#0D0F12" stroke-width="1.5"/>
      ${showLabel ? `<text x="${cx}" y="${H - 6}" text-anchor="middle" fill="#64748B" font-size="8.5">${escapeHtml(dateShort)}</text>` : ''}
    `;
  }).join('');

  container.innerHTML = `
    <svg viewBox="0 0 ${W} ${H}" style="width:100%;height:auto;display:block;">
      <rect x="${padL}" y="${y8.toFixed(1)}" width="${plotW}" height="${(y7 - y8).toFixed(1)}" fill="rgba(34, 197, 94, 0.16)" rx="3"/>
      ${gridLines}
      ${recent.length > 1 ? `<polyline fill="none" stroke="#94A3B8" stroke-width="2" stroke-linejoin="round" points="${pts}"/>` : ''}
      ${dots}
    </svg>
  `;
}

const FIELD_LABELS = { sets: '组数', target: '目标', restSec: '组间休息(秒)', tempo: '节奏' };

function summarizeAppliedChange(ch) {
  if (!ch) return '';
  if (ch.type === 'replace_exercise') {
    return `替换动作 ${ch.exerciseName || ''}：${ch.before || ''} → ${ch.after || ''}`;
  }
  const field = FIELD_LABELS[ch.field] || ch.field || '';
  return `${ch.exerciseName || ''} · ${field}：${ch.before} → ${ch.after}`;
}

function renderHistoryDetail(log) {
  const fb = log.feedback || {};
  const parts = [];
  parts.push(`<div class="hd-block"><b>多维反馈：</b>sRPE ${escapeHtml(fb.srpe)} · 呼吸：${escapeHtml(fb.breathing || '—')} · 肌群：${escapeHtml(fb.muscleFeel || '—')} · 神经：${escapeHtml(fb.neuralEnergy || '—')} · 关节：${escapeHtml((fb.jointFlags && fb.jointFlags.length) ? fb.jointFlags.join('、') : '全部正常')}</div>`);
  if (fb.note) parts.push(`<div class="hd-block"><b>备注：</b>${escapeHtml(fb.note)}</div>`);
  if (log.aiDiagnosis) {
    const modeText = log.mode === 'offline_rule' ? '离线规则诊断' : (log.mode === 'ai' ? 'AI 诊断' : '历史诊断');
    parts.push(`<div class="hd-block"><b>${modeText}：</b>${escapeHtml(log.aiDiagnosis)}</div>`);
  }
  const applied = Array.isArray(log.appliedChanges) ? log.appliedChanges : [];
  if (applied.length) {
    parts.push(`<div class="hd-block"><b>已采纳改动（${applied.length}）：</b>${applied.map(ch =>
      `<div class="hd-change">· ${escapeHtml(summarizeAppliedChange(ch))}</div>`).join('')}</div>`);
  } else {
    parts.push('<div class="hd-block"><b>已采纳改动：</b>无（维持原计划）</div>');
  }
  return parts.join('');
}

function renderStatsTab() {
  const logs = loadLogs();
  state.logs = logs;
  renderSrpeChart(logs);

  const listEl = $('history-list');
  listEl.innerHTML = '';
  if (!logs.length) {
    listEl.innerHTML = '<div class="card" style="text-align:center;color:var(--text-muted);font-size:13px;">暂无训练记录，完成首次训练后将在这里展示。</div>';
    return;
  }

  [...logs].reverse().slice(0, 30).forEach((log, idx) => {
    const score = Number(log.rpe) || 7;
    const scoreStyle = score <= 6
      ? 'background:var(--sky-bg);color:var(--sky);'
      : (score <= 8 ? 'background:var(--emerald-bg);color:var(--emerald);'
        : (score === 9 ? 'background:var(--amber-bg);color:var(--amber);' : 'background:var(--coral-bg);color:var(--coral);'));

    const wrap = document.createElement('div');
    wrap.className = 'history-card';
    wrap.innerHTML = `
      <div class="history-item" data-log-idx="${idx}">
        <div class="hi-left">
          <div class="hi-title">
            <span>${escapeHtml(log.workoutCode)}</span>
            <span class="badge badge-neutral">${escapeHtml(log.date)}</span>
            ${log.deload ? '<span class="badge badge-amber">减载</span>' : ''}
            ${log.mode === 'offline_rule' ? '<span class="badge badge-amber">离线规则</span>' : ''}
          </div>
          <div class="hi-sub">
            用时：${formatSec(log.durationSec || 0)} ·
            ${log.adopted ? '已采纳调节' : '维持原计划'} · 点击查看详情
          </div>
        </div>
        <div class="hi-score" style="${scoreStyle}">
          ${score}<span>sRPE</span>
        </div>
      </div>
      <div class="history-detail hidden" data-detail-idx="${idx}">${renderHistoryDetail(log)}</div>
    `;
    listEl.appendChild(wrap);
  });
}

/* ------------------------------ 设置页：AI 接口配置 ------------------------------ */
function setApiStatus(text, cls) {
  const el = $('api-test-status');
  el.textContent = text || '';
  el.className = `api-test-status${cls ? ' ' + cls : ''}`;
}

function applyApiModeUI(mode) {
  state.apiMode = mode === 'custom' ? 'custom' : 'worker_proxy';
  document.querySelectorAll('[data-api-mode]').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.apiMode === state.apiMode);
  });
  $('api-worker-panel').classList.toggle('hidden', state.apiMode !== 'worker_proxy');
  $('api-custom-panel').classList.toggle('hidden', state.apiMode !== 'custom');
}

function renderApiConfig() {
  const cfg = loadConfig();
  applyApiModeUI(isCustomMode(cfg) ? 'custom' : 'worker_proxy');
  $('api-worker-url').value = cfg.workerUrl || '';
  $('api-custom-base').value = cfg.customBaseUrl || '';
  $('api-custom-key').value = cfg.customApiKey || '';
  $('api-fast-model').value = cfg.fastModel || '';
  $('api-reasoning-model').value = cfg.reasoningModel || '';
  if (isLLMConfigured(cfg)) {
    setApiStatus('当前接口已配置，可点击“测试连接”验证。', '');
  } else {
    setApiStatus('尚未配置 AI 接口：问诊与复盘将自动使用本地规则模式。', 'warn');
  }
}

function collectApiConfig() {
  return {
    mode: state.apiMode,
    workerUrl: $('api-worker-url').value.trim(),
    customBaseUrl: $('api-custom-base').value.trim() || 'https://api.deepseek.com/v1',
    customApiKey: $('api-custom-key').value.trim(),
    fastModel: $('api-fast-model').value.trim() || 'deepseek-flash',
    reasoningModel: $('api-reasoning-model').value.trim() || 'deepseek-v4-pro'
  };
}

function saveApiConfigFromForm() {
  const cfg = saveConfig(collectApiConfig());
  renderApiConfig();
  showToast('接口配置已保存');
  return cfg;
}

async function testApiConnection() {
  if (state.testing) return;
  const cfg = collectApiConfig();
  if (!isLLMConfigured(cfg)) {
    setApiStatus('请先填写 Worker URL（或自定义 Base URL 与 API Key）再测试。', 'warn');
    return;
  }
  state.testing = true;
  const btn = $('btn-test-connection');
  btn.disabled = true;
  setApiStatus('正在测试连接…', '');
  try {
    const res = await testConnection(cfg);
    setApiStatus(res.message || '连接成功', 'ok');
  } catch (err) {
    const msg = describeError(err, cfg);
    const cls = err && (err.code === 'not_configured' || err.code === 'parse') ? 'warn' : 'err';
    setApiStatus(msg, cls);
  } finally {
    state.testing = false;
    btn.disabled = false;
  }
}

/* ------------------------------ 设置页：课表编辑器 ------------------------------ */
function openSettingsForWorkout(workoutId) {
  state.editingWorkoutId = workoutId;
  switchTab('settings');
}

function renderSettingsTab() {
  state.plan = loadPlan();
  const workouts = state.plan.workouts || [];
  if (!workouts.some(w => w.id === state.editingWorkoutId) && workouts.length) {
    state.editingWorkoutId = workouts[0].id;
  }
  const tabsEl = $('settings-workout-tabs');
  tabsEl.innerHTML = '';
  workouts.forEach(w => {
    const btn = document.createElement('button');
    btn.className = `seg-btn${w.id === state.editingWorkoutId ? ' active' : ''}`;
    btn.textContent = w.code;
    btn.addEventListener('click', () => {
      state.editingWorkoutId = w.id;
      loadEditorDraft();
      renderSettingsTab();
    });
    tabsEl.appendChild(btn);
  });

  loadEditorDraft();
  renderEditorCards();
}

function loadEditorDraft() {
  const w = (state.plan.workouts || []).find(item => item.id === state.editingWorkoutId)
    || (state.plan.workouts || [])[0];
  state.editingDraft = w ? clone(w.exercises || []) : [];
}

function renderEditorCards() {
  const listEl = $('editor-list');
  listEl.innerHTML = '';

  state.editingDraft.forEach((ex, idx) => {
    const isT = isTimerExercise(ex);
    const card = document.createElement('div');
    card.className = 'edit-card';
    card.innerHTML = `
      <div class="edit-top">
        <span class="badge badge-neutral">动作 ${idx + 1} · Lv.${ex.level || 1}</span>
        <div style="display:flex;gap:5px;">
          <button class="mini-btn" data-act="up" data-idx="${idx}" ${idx === 0 ? 'disabled style="opacity:0.35"' : ''}>上移</button>
          <button class="mini-btn" data-act="down" data-idx="${idx}" ${idx === state.editingDraft.length - 1 ? 'disabled style="opacity:0.35"' : ''}>下移</button>
          <button class="mini-btn danger" data-act="del" data-idx="${idx}">删除</button>
        </div>
      </div>
      <div class="field-group">
        <label class="field-label">动作名称</label>
        <input class="field-input" type="text" data-field="name" data-idx="${idx}" value="${escapeHtml(ex.name)}">
      </div>
      <div class="field-grid-3">
        <div class="field-group">
          <label class="field-label">模式</label>
          <select class="field-select" data-field="mode" data-idx="${idx}">
            <option value="reps" ${ex.mode === 'reps' ? 'selected' : ''}>计次</option>
            <option value="timer" ${ex.mode === 'timer' ? 'selected' : ''}>计时</option>
          </select>
        </div>
        <div class="field-group">
          <label class="field-label">类型</label>
          <select class="field-select" data-field="variant" data-idx="${idx}">
            <option value="strength" ${ex.variant === 'strength' ? 'selected' : ''}>力量/爆发</option>
            <option value="cardio" ${ex.variant === 'cardio' ? 'selected' : ''}>有氧间歇</option>
            <option value="mobility" ${ex.variant === 'mobility' ? 'selected' : ''}>柔韧放松</option>
          </select>
        </div>
        <div class="field-group">
          <label class="field-label">组数</label>
          <input class="field-input" type="number" min="1" max="20" data-field="sets" data-idx="${idx}" value="${ex.sets}">
        </div>
      </div>
      <div class="field-grid-3">
        <div class="field-group">
          <label class="field-label">${isT ? '时长(秒/单侧)' : '目标次数'}</label>
          <input class="field-input" type="number" min="0" max="3600" data-field="target" data-idx="${idx}" value="${ex.target}">
        </div>
        <div class="field-group">
          <label class="field-label">间歇(秒)</label>
          <input class="field-input" type="number" min="0" max="300" data-field="restSec" data-idx="${idx}" value="${ex.restSec}">
        </div>
        <div class="field-group">
          <label class="field-label">等级 (Lv)</label>
          <input class="field-input" type="number" min="1" max="99" data-field="level" data-idx="${idx}" value="${ex.level || 1}">
        </div>
      </div>
      <div class="field-grid-3">
        <div class="field-group">
          <label class="field-label">封顶值</label>
          <input class="field-input" type="number" min="1" data-field="cap" data-idx="${idx}" value="${ex.cap}">
        </div>
        <div class="field-group">
          <label class="field-label">升级重置值</label>
          <input class="field-input" type="number" min="1" data-field="reset" data-idx="${idx}" value="${ex.reset}">
        </div>
        <div class="field-group">
          <label class="field-label">节奏</label>
          <input class="field-input" type="text" data-field="tempo" data-idx="${idx}" value="${escapeHtml(ex.tempo || '')}">
        </div>
      </div>
      <label style="display:flex;align-items:center;gap:8px;font-size:12px;color:var(--text-secondary);margin:2px 0 6px;">
        <input type="checkbox" data-field="perSide" data-idx="${idx}" ${ex.perSide ? 'checked' : ''}>
        单侧动作（左右各做一遍：计时自动翻倍，中途提示换边）
      </label>
      <div class="field-group">
        <label class="field-label">动作要点提示</label>
        <textarea class="field-textarea" data-field="cues" data-idx="${idx}">${escapeHtml(ex.cues || '')}</textarea>
      </div>
    `;
    listEl.appendChild(card);
  });
}

/* ------------------------------ 事件绑定 ------------------------------ */
function bindEvents() {
  document.querySelectorAll('.nav-item').forEach(btn => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
  });

  // 减载开关
  $('btn-toggle-deload').addEventListener('click', () => {
    state.deloadMode = !state.deloadMode;
    renderTrainTab();
    showToast(state.deloadMode ? '已开启减载模式（组数减半）' : '已关闭减载模式');
  });
  $('btn-enable-deload-banner').addEventListener('click', () => {
    state.deloadMode = true;
    renderTrainTab();
    showToast('已开启今日减载模式');
  });

  // 首页课表卡片事件委托
  $('workout-cards').addEventListener('click', e => {
    const startBtn = e.target.closest('[data-start]');
    if (startBtn) { startWorkout(startBtn.dataset.start, { deload: state.deloadMode }); return; }
    const editBtn = e.target.closest('[data-edit]');
    if (editBtn) openSettingsForWorkout(editBtn.dataset.edit);
  });

  // 统计页历史项展开/收起
  $('history-list').addEventListener('click', e => {
    const item = e.target.closest('[data-log-idx]');
    if (!item) return;
    const idx = item.dataset.logIdx;
    const detail = $('history-list').querySelector(`[data-detail-idx="${idx}"]`);
    if (detail) detail.classList.toggle('hidden');
  });

  // AI 接口配置
  $('api-mode-tabs').addEventListener('click', e => {
    const btn = e.target.closest('[data-api-mode]');
    if (!btn) return;
    applyApiModeUI(btn.dataset.apiMode);
    setApiStatus('', '');
  });
  $('btn-save-api-config').addEventListener('click', saveApiConfigFromForm);
  $('btn-test-connection').addEventListener('click', testApiConnection);

  // 课表编辑器
  const editorList = $('editor-list');
  editorList.addEventListener('input', e => {
    const t = e.target;
    const idx = Number(t.dataset.idx);
    const f = t.dataset.field;
    if (isNaN(idx) || !f || !state.editingDraft[idx]) return;
    if (f === 'perSide') {
      state.editingDraft[idx].perSide = Boolean(t.checked);
    } else if (['sets', 'target', 'restSec', 'cap', 'reset', 'level'].includes(f)) {
      state.editingDraft[idx][f] = Math.max(0, Number(t.value) || 0);
    } else {
      state.editingDraft[idx][f] = t.value;
    }
  });
  editorList.addEventListener('change', e => {
    const f = e.target.dataset.field;
    if (f === 'mode' || f === 'variant') {
      const idx = Number(e.target.dataset.idx);
      if (!state.editingDraft[idx]) return;
      state.editingDraft[idx][f] = e.target.value;
      renderEditorCards();
    }
  });
  editorList.addEventListener('click', e => {
    const btn = e.target.closest('button[data-act]');
    if (!btn) return;
    const act = btn.dataset.act;
    const idx = Number(btn.dataset.idx);
    if (act === 'up' && idx > 0) {
      [state.editingDraft[idx - 1], state.editingDraft[idx]] = [state.editingDraft[idx], state.editingDraft[idx - 1]];
      renderEditorCards();
    } else if (act === 'down' && idx < state.editingDraft.length - 1) {
      [state.editingDraft[idx + 1], state.editingDraft[idx]] = [state.editingDraft[idx], state.editingDraft[idx + 1]];
      renderEditorCards();
    } else if (act === 'del') {
      state.editingDraft.splice(idx, 1);
      renderEditorCards();
    }
  });

  $('btn-add-ex').addEventListener('click', () => {
    state.editingDraft.push({
      id: genId('ex'),
      name: '新动作',
      mode: 'reps',
      variant: 'strength',
      perSide: false,
      level: 1,
      sets: 3,
      target: 8,
      cap: 12,
      reset: 6,
      restSec: 90,
      tempo: '',
      cues: ''
    });
    renderEditorCards();
  });

  $('btn-save-editor').addEventListener('click', () => {
    const plan = loadPlan();
    const w = (plan.workouts || []).find(item => item.id === state.editingWorkoutId);
    if (!w) return;
    w.exercises = clone(state.editingDraft);
    const saved = savePlan(plan);
    state.plan = saved;
    showToast(`${w.code} 已保存`);
    loadEditorDraft();
    renderEditorCards();
  });

  $('btn-reset-all').addEventListener('click', () => {
    openConfirm('重置为初始高阶课表？', '所有自定义动作参数将恢复为高阶体能初始值（历史打卡记录保留）。', () => {
      state.plan = savePlan(defaultPlan());
      state.editingWorkoutId = state.plan.workouts[0] ? state.plan.workouts[0].id : 'A';
      renderSettingsTab();
      renderTrainTab();
      showToast('已重置为初始高阶课表');
    });
  });

  // JSON 备份弹窗（默认脱敏导出）
  $('btn-open-backup').addEventListener('click', () => {
    $('backup-textarea').value = exportBackup({ desensitize: true });
    $('modal-backup').classList.remove('hidden');
  });
  $('btn-close-backup').addEventListener('click', () => {
    $('modal-backup').classList.add('hidden');
  });
  $('btn-copy-json').addEventListener('click', () => {
    const ta = $('backup-textarea');
    ta.select();
    ta.setSelectionRange(0, 999999);
    try {
      document.execCommand('copy');
      showToast('已复制 JSON 到剪贴板');
    } catch (e) {
      showToast('请手动全选复制');
    }
  });
  $('btn-import-json').addEventListener('click', () => {
    try {
      importBackup($('backup-textarea').value);
      state.plan = loadPlan();
      $('modal-backup').classList.add('hidden');
      renderSettingsTab();
      renderApiConfig();
      renderTrainTab();
      refreshIntakeEntry();
      showToast('数据恢复成功');
    } catch (e) {
      showToast('JSON 格式无效，请检查内容');
    }
  });

  // 通用确认弹窗
  $('btn-confirm-cancel').addEventListener('click', () => {
    $('modal-confirm').classList.add('hidden');
    confirmCb = null;
  });
  $('btn-confirm-ok').addEventListener('click', () => {
    $('modal-confirm').classList.add('hidden');
    if (typeof confirmCb === 'function') confirmCb();
    confirmCb = null;
  });
}

/* ------------------------------ 启动 ------------------------------ */
function boot() {
  migrateLegacy();
  state.plan = loadPlan();

  bindEvents();
  initGate();

  initPlayer({
    showToast,
    confirm: openConfirm,
    onExit: () => { renderTrainTab(); },
    onFinish: info => {
      openReview(info, {
        onDone: () => {
          renderTrainTab();
          renderStatsTab();
          refreshIntakeEntry();
        }
      });
    }
  });

  initReview({
    showToast,
    setDeloadMode: v => { state.deloadMode = Boolean(v); }
  });

  initIntake({
    showToast,
    onApplied: saved => {
      state.plan = saved || loadPlan();
      const iv = $('view-intake');
      if (iv) iv.classList.add('hidden');
      renderTrainTab();
      refreshIntakeEntry();
    }
  });

  renderTrainTab();
  renderApiConfig();
  refreshIntakeEntry();
}

boot();
