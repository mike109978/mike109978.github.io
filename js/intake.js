// @ts-nocheck
/* ==========================================================================
   intake.js —— 6 维度深度问诊状态机 UI 与体能档案构建
   · 进度条 + 6 维度状态胶囊
   · 对话（快捷回复胶囊 / 自由输入），模型严格返回 JSON
   · ready_to_generate 后生成专属训练方案预览并确认覆盖生效课表
   ========================================================================== */

import {
  loadProfile, saveProfile, normalizePlan, savePlan,
  escapeHtml, targetLabel, PROFILE_DIMENSIONS, clone
} from './storage.js?v=20261216a';
import { callChatJSON, isLLMConfigured, describeError } from './llm.js?v=20261216a';
import { buildIntakeMessages, buildPlanMessages } from './prompts.js?v=20261216a';

const DIM_KEYS = PROFILE_DIMENSIONS.map(d => d.key);

const intake = {
  messages: [],
  quickReplies: [],
  busy: false,
  ready: false,
  pendingPlan: null,
  profile: null
};

let deps = {
  showToast: null,
  onApplied: null
};

function $(id) { return document.getElementById(id); }

function isPlainObject(v) {
  return v && typeof v === 'object' && !Array.isArray(v);
}

function deepMerge(target, patch) {
  if (!isPlainObject(patch)) return target;
  Object.keys(patch).forEach(k => {
    const pv = patch[k];
    if (isPlainObject(pv) && isPlainObject(target[k])) {
      deepMerge(target[k], pv);
    } else if (pv !== undefined && pv !== null) {
      target[k] = Array.isArray(pv) ? pv.slice() : (isPlainObject(pv) ? clone(pv) : pv);
    }
  });
  return target;
}

function dimFilled(key) {
  const v = intake.profile && intake.profile[key];
  if (Array.isArray(v)) return v.length > 0;
  return isPlainObject(v) && Object.keys(v).length > 0;
}

function localCompleteness() {
  const filled = DIM_KEYS.filter(dimFilled).length;
  return Math.round((filled / DIM_KEYS.length) * 100);
}

function ensureProfile() {
  intake.profile = loadProfile();
  if (!intake.profile.completeness) {
    intake.profile.completeness = localCompleteness();
  }
}

function renderProgress() {
  const pct = Math.max(0, Math.min(100, Number(intake.profile.completeness) || 0));
  $('intake-pct').textContent = `${pct}%`;
  $('intake-progress-fill').style.width = `${pct}%`;
  const dimsEl = $('intake-dims');
  dimsEl.innerHTML = PROFILE_DIMENSIONS.map(d => {
    const done = dimFilled(d.key);
    return `<span class="dim-chip${done ? ' done' : ''}">${done ? '✓ ' : ''}${escapeHtml(d.label)}</span>`;
  }).join('');
}

function renderChat() {
  const chatEl = $('intake-chat');
  const rows = [];
  intake.messages.forEach(m => {
    const role = m.role === 'user' ? 'user' : 'assistant';
    rows.push(`<div class="chat-bubble ${role}">${escapeHtml(m.content)}</div>`);
    if (m.role === 'assistant' && m.reasoning) {
      rows.push(`<details class="thinking-block chat-thinking" open>
        <summary>教练思考过程</summary>
        <div class="thinking-content">${escapeHtml(m.reasoning)}</div>
      </details>`);
    }
  });
  if (intake.busy) {
    rows.push('<div class="chat-bubble assistant pending">教练正在深度思考（可能需要 1~2 分钟），请稍候…</div>');
  }
  chatEl.innerHTML = rows.join('');
  chatEl.scrollTop = chatEl.scrollHeight;
}

function renderQuick() {
  const el = $('intake-quick');
  if (intake.busy || !intake.quickReplies.length) {
    el.innerHTML = '';
    return;
  }
  el.innerHTML = intake.quickReplies.map((q, i) =>
    `<button class="quick-chip" data-quick="${i}">${escapeHtml(q)}</button>`
  ).join('');
}

function renderGenerateState() {
  const btn = $('btn-intake-generate');
  btn.disabled = !(intake.ready && !intake.busy);
  $('btn-intake-send').disabled = intake.busy;
}

function renderAll() {
  renderProgress();
  renderChat();
  renderQuick();
  renderGenerateState();
}

function resetConversation() {
  intake.messages = [];
  intake.quickReplies = [];
  intake.ready = false;
  intake.pendingPlan = null;
  $('intake-plan-box').classList.add('hidden');
  // 如果档案已存在且完整度较高，先给一句欢迎
  const pct = Number(intake.profile.completeness) || 0;
  if (pct >= 85) {
    intake.messages.push({
      role: 'assistant',
      content: `欢迎回来！你的体能档案完成度 ${pct}%，可以直接点击下方「生成专属训练方案」，也可以继续补充或修改信息。`
    });
    intake.ready = true;
  } else if (pct > 0) {
    intake.messages.push({
      role: 'assistant',
      content: `欢迎回来！我们继续完善你的体能档案（当前完成度 ${pct}%）。请告诉我最近的情况变化，或补充上次没说完的信息。`
    });
  } else {
    intake.messages.push({
      role: 'assistant',
      content: '你好，我是你的私人运动科学教练。为了给你排出真正适合的方案，我需要先了解你的目标、真实体能水平、器械条件、关节情况和恢复作息。先说说：你现在的核心训练目标是什么？'
    });
    intake.quickReplies = ['增肌塑形，改善体态', '提升力量与爆发力', '减脂 + 提高体能', '先打好基础、恢复运动习惯'];
  }
  renderAll();
}

function openIntake() {
  ensureProfile();
  if (!isLLMConfigured() && !intake.messages.length) {
    resetConversation();
    intake.messages.push({
      role: 'assistant',
      content: '提示：尚未配置 AI 接口。请先到「设置 → AI 教练接口配置」填写 Worker URL 并测试连接，再回来开始深度问诊。'
    });
    renderChat();
  } else if (!intake.messages.length) {
    resetConversation();
  } else {
    renderAll();
  }
  $('view-intake').classList.remove('hidden');
  window.scrollTo(0, 0);
}

function closeIntake() {
  $('view-intake').classList.add('hidden');
}

async function sendMessage(text) {
  const val = String(text || '').trim();
  if (!val || intake.busy) return;
  if (!isLLMConfigured()) {
    if (deps.showToast) deps.showToast('请先在设置页配置 AI 接口（Worker URL）');
    return;
  }
  ensureProfile();
  intake.messages.push({ role: 'user', content: val });
  intake.quickReplies = [];
  intake.busy = true;
  renderAll();

  try {
    const res = await callChatJSON({
      scene: 'intake',
      messages: buildIntakeMessages(intake.messages, intake.profile)
    });
    const d = res.data || {};

    if (d.profile_patch && typeof d.profile_patch === 'object') {
      DIM_KEYS.forEach(k => {
        if (d.profile_patch[k]) deepMerge(intake.profile[k], d.profile_patch[k]);
      });
    }
    if (typeof d.completeness_pct === 'number' && Number.isFinite(d.completeness_pct)) {
      intake.profile.completeness = Math.max(0, Math.min(100, Math.round(d.completeness_pct)));
    } else {
      intake.profile.completeness = localCompleteness();
    }
    saveProfile(intake.profile);

    const reply = String(d.coach_reply || '我已经记录下这些信息，请继续告诉我更多细节。');
    const reasoning = String(res.reasoning || '').trim();
    intake.messages.push({ role: 'assistant', content: reply, reasoning });
    intake.quickReplies = Array.isArray(d.quick_replies)
      ? d.quick_replies.map(String).filter(Boolean).slice(0, 4)
      : [];
    intake.ready = Boolean(d.ready_to_generate) || Number(intake.profile.completeness) >= 85;
  } catch (err) {
    intake.messages.push({
      role: 'assistant',
      content: `调用教练失败：${describeError(err)}。你可以检查设置页的接口配置，或稍后重试。`
    });
  } finally {
    intake.busy = false;
    renderAll();
  }
}

function renderPlanPreview(plan, reasoning) {
  const el = $('intake-plan-preview');
  const think = reasoning
    ? `<details class="thinking-block" open><summary>教练排课思考过程</summary><div class="thinking-content">${escapeHtml(reasoning)}</div></details>`
    : '';
  const summary = plan.planSummary
    ? `<p class="modal-desc">${escapeHtml(plan.planSummary)}</p>` : '';
  const days = (plan.workouts || []).map(w => {
    const rows = (w.exercises || []).map(ex =>
      `<div class="plan-preview-ex">
         <span>${escapeHtml(ex.name)}</span>
         <span>${ex.sets}×${escapeHtml(targetLabel(ex))} · 休${ex.restSec}s</span>
       </div>`).join('');
    return `<div class="plan-preview-day">
      <div class="plan-preview-day-title">${escapeHtml(w.code)} · ${escapeHtml(w.name)}（${escapeHtml(w.recLabel)}）</div>
      ${rows}
    </div>`;
  }).join('');
  el.innerHTML = think + summary + days;
}

function exercisesOf(w) {
  if (!isPlainObject(w)) return [];
  if (Array.isArray(w.exercises)) return w.exercises;
  if (Array.isArray(w.items)) return w.items;
  if (Array.isArray(w.actions)) return w.actions;
  if (Array.isArray(w.moves)) return w.moves;
  return [];
}

function isWorkoutLike(w) {
  return exercisesOf(w).length > 0;
}

function canonicalWorkout(w) {
  return Object.assign({}, w, { exercises: exercisesOf(w) });
}

/** 从模型返回的 JSON 中尽可能提取课表数组（兼容 workouts 被包在其他键/对象映射里的情况） */
export function extractPlanWorkouts(raw) {
  const root = (raw && typeof raw === 'object') ? raw : null;
  if (!root) return { workouts: [], planSummary: '' };
  const arrays = [];
  const seen = new Set();
  const walk = (node, depth) => {
    if (!node || typeof node !== 'object' || depth > 5 || seen.has(node)) return;
    seen.add(node);
    if (Array.isArray(node)) {
      if (node.length && node.some(isWorkoutLike)) arrays.push(node);
      else node.forEach(v => walk(v, depth + 1));
      return;
    }
    if (isWorkoutLike(node)) {
      arrays.push([node]);
      return;
    }
    const vals = Object.values(node);
    if (!isWorkoutLike(node) && vals.some(isWorkoutLike)) {
      arrays.push(vals.filter(isWorkoutLike));
      return;
    }
    vals.forEach(v => walk(v, depth + 1));
  };
  walk(root, 0);
  const workouts = arrays.length ? arrays[0].filter(isWorkoutLike).map(canonicalWorkout) : [];
  const plan = isPlainObject(root.plan) ? root.plan : {};
  const planSummary = String(
    root.plan_summary || root.planSummary || root.summary ||
    plan.plan_summary || plan.planSummary || plan.summary || ''
  );
  return { workouts, planSummary };
}

async function generatePlan() {
  if (intake.busy) return;
  if (!isLLMConfigured()) {
    if (deps.showToast) deps.showToast('请先在设置页配置 AI 接口（Worker URL）');
    return;
  }
  ensureProfile();
  intake.busy = true;
  renderAll();

  try {
    let res = await callChatJSON({
      scene: 'plan',
      messages: buildPlanMessages(intake.profile)
    });
    let d = res.data || {};
    let found = extractPlanWorkouts(d);

    // 结构不符时补一次纠正重试（仅 1 次）
    if (!found.workouts.length) {
      try {
        const retryMsgs = buildPlanMessages(intake.profile);
        if (res.content) retryMsgs.push({ role: 'assistant', content: String(res.content).slice(0, 8000) });
        retryMsgs.push({
          role: 'user',
          content: '你上一次输出的 JSON 缺少非空的 workouts 数组（或格式不符）。请严格只输出一个合法 JSON 对象，顶层必须包含非空数组字段 "workouts"；每个课表对象包含 id、code、name、recLabel、recDays、exercises（非空数组）；不要 markdown、不要任何解释。'
        });
        const res2 = await callChatJSON({ scene: 'plan', messages: retryMsgs });
        const found2 = extractPlanWorkouts(res2.data || {});
        if (found2.workouts.length) {
          res = res2;
          d = res2.data || {};
          found = found2;
        }
      } catch (e) { /* 保留首次失败信息 */ }
    }

    if (!found.workouts.length) {
      const keys = Object.keys(d || {}).slice(0, 12).join('、');
      throw new Error(`模型未返回有效课表（workouts 为空${keys ? '，顶层字段：' + keys : ''}）`);
    }
    const plan = normalizePlan({ workouts: found.workouts, planSummary: found.planSummary });
    intake.pendingPlan = plan;
    const planReasoning = String(res.reasoning || '').trim();
    renderPlanPreview(plan, planReasoning);
    $('intake-plan-box').classList.remove('hidden');
    const planBox = $('intake-plan-box');
    try { planBox.scrollIntoView({ behavior: 'smooth', block: 'start' }); } catch (e) { /* ignore */ }
    intake.messages.push({
      role: 'assistant',
      content: '我已根据你的体能档案生成了一套专属训练方案，请查看下方预览卡片，确认无误后点击「确认并覆盖生效课表」。'
    });
  } catch (err) {
    const msg = err && err.message && !err.code ? err.message : describeError(err);
    intake.messages.push({ role: 'assistant', content: `生成方案失败：${msg}` });
  } finally {
    intake.busy = false;
    renderAll();
  }
}

function applyPendingPlan() {
  if (!intake.pendingPlan) return;
  const saved = savePlan(intake.pendingPlan);
  intake.pendingPlan = null;
  $('intake-plan-box').classList.add('hidden');
  intake.messages.push({ role: 'assistant', content: '方案已生效！回到首页即可开始今天的训练。' });
  renderAll();
  if (deps.showToast) deps.showToast('专属训练方案已生效');
  if (deps.onApplied) deps.onApplied(saved);
}

export function resetIntakeState() {
  intake.messages = [];
  intake.quickReplies = [];
  intake.ready = false;
  intake.pendingPlan = null;
  intake.busy = false;
  const box = document.getElementById('intake-plan-box');
  if (box) box.classList.add('hidden');
}

export function refreshIntakeEntry() {
  const sub = document.getElementById('intake-entry-sub');
  if (!sub) return;
  const p = loadProfile();
  const pct = Number(p.completeness) || 0;
  sub.textContent = pct > 0
    ? `体能档案完成度 ${pct}% · 补全后可生成专属方案`
    : '6 维度深度问诊 · 生成专属训练方案';
}

export function initIntake(dependencies) {
  deps = Object.assign(deps, dependencies || {});
  ensureProfile();
  refreshIntakeEntry();

  document.getElementById('btn-open-intake').addEventListener('click', openIntake);
  document.getElementById('btn-intake-back').addEventListener('click', closeIntake);
  document.getElementById('btn-intake-send').addEventListener('click', () => {
    const input = $('intake-input');
    const v = input.value;
    input.value = '';
    sendMessage(v);
  });
  $('intake-input').addEventListener('keydown', e => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      $('btn-intake-send').click();
    }
  });
  $('intake-quick').addEventListener('click', e => {
    const btn = e.target.closest('[data-quick]');
    if (!btn) return;
    const idx = Number(btn.dataset.quick);
    if (intake.quickReplies[idx]) sendMessage(intake.quickReplies[idx]);
  });
  document.getElementById('btn-intake-generate').addEventListener('click', generatePlan);
  document.getElementById('btn-intake-plan-apply').addEventListener('click', applyPendingPlan);
  document.getElementById('btn-intake-plan-cancel').addEventListener('click', () => {
    intake.pendingPlan = null;
    $('intake-plan-box').classList.add('hidden');
  });
}
