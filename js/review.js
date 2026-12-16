// @ts-nocheck
/* ==========================================================================
   review.js —— 多维练后复盘弹窗、AI 诊断 + Diff 对比确认、离线规则降级引擎
   ========================================================================== */

import {
  loadPlan, savePlan, loadProfile, loadLogs, addLog,
  normalizeExercise, formatDateKey, formatSec, escapeHtml, clone
} from './storage.js?v=20261216b';
import { callChatJSON, isLLMConfigured, describeError, isCustomMode } from './llm.js?v=20261216b';
import { buildReviewMessages } from './prompts.js?v=20261216b';

const BREATHING_OPTIONS = ['平缓无喘', '明显急促', '喘不过气'];
const MUSCLE_OPTIONS = ['几乎无感', '微胀偏轻', '充血发抖黄金区', '完全力竭'];
const NEURAL_OPTIONS = ['越练越精神', '正常疲惫', '被掏空恢复慢'];
const JOINT_OPTIONS = ['肩', '肘', '腕', '腰', '膝', '踝'];
const FIELD_LABELS = {
  sets: '组数',
  target: '目标次数/时长',
  restSec: '组间休息(秒)',
  tempo: '节奏'
};
const NUMERIC_FIELDS = ['sets', 'target', 'restSec'];

const review = {
  ctx: null,
  srpe: 7,
  breathing: BREATHING_OPTIONS[0],
  muscleFeel: MUSCLE_OPTIONS[2],
  neuralEnergy: NEURAL_OPTIONS[1],
  jointFlags: [],
  note: '',
  proposal: null,
  checked: [],
  busy: false
};

let deps = {
  showToast: null,
  setDeloadMode: null
};

function $(id) { return document.getElementById(id); }

/* ------------------------------ 表单 UI ------------------------------ */
function getZoneMeta(score) {
  if (score <= 4) return { cls: 'z-low', text: `${score} 分 · 偏轻（刺激不足，建议小步快进）`, color: 'var(--sky)' };
  if (score <= 6) return { cls: 'z-low', text: `${score} 分 · 顺手（身体已适应当前难度）`, color: 'var(--sky)' };
  if (score <= 8) return { cls: 'z-gold', text: `${score} 分 · 黄金区（最佳增力区间，保持高质量）`, color: 'var(--emerald)' };
  if (score === 9) return { cls: 'z-high', text: `${score} 分 · 吃力（接近过载，优先拉长间歇）`, color: 'var(--amber)' };
  return { cls: 'z-max', text: `${score} 分 · 透支（明显超负荷，触发保护性减量）`, color: 'var(--coral)' };
}

function renderRpeGrid() {
  const grid = $('review-rpe-grid');
  grid.innerHTML = '';
  for (let i = 1; i <= 10; i++) {
    const btn = document.createElement('button');
    const meta = getZoneMeta(i);
    btn.className = `rpe-btn${(i === 7 || i === 8) ? ' zone-golden' : ''}${review.srpe === i ? ` selected ${meta.cls}` : ''}`;
    btn.textContent = i;
    btn.addEventListener('click', () => {
      review.srpe = i;
      renderRpeGrid();
    });
    grid.appendChild(btn);
  }
  const meta = getZoneMeta(review.srpe);
  const desc = $('review-rpe-desc');
  desc.textContent = meta.text;
  desc.style.color = meta.color;
}

function renderChoiceRow(containerId, options, selectedValues, onClick) {
  const el = $(containerId);
  el.innerHTML = options.map(opt => {
    const selected = Array.isArray(selectedValues) ? selectedValues.includes(opt) : selectedValues === opt;
    const cls = opt === '全部正常' ? '' : (JOINT_OPTIONS.includes(opt) ? ' danger' : '');
    return `<button class="choice-chip${cls}${selected ? ' selected' : ''}" data-value="${escapeHtml(opt)}">${escapeHtml(opt)}</button>`;
  }).join('');
  el.onclick = e => {
    const btn = e.target.closest('[data-value]');
    if (!btn) return;
    onClick(btn.dataset.value);
  };
}

function renderChoiceRows() {
  renderChoiceRow('review-breathing', BREATHING_OPTIONS, review.breathing, v => {
    review.breathing = v;
    renderChoiceRows();
  });
  renderChoiceRow('review-muscle', MUSCLE_OPTIONS, review.muscleFeel, v => {
    review.muscleFeel = v;
    renderChoiceRows();
  });
  renderChoiceRow('review-neural', NEURAL_OPTIONS, review.neuralEnergy, v => {
    review.neuralEnergy = v;
    renderChoiceRows();
  });

  const jointDisplay = review.jointFlags.length ? review.jointFlags : ['全部正常'];
  renderChoiceRow('review-joints', ['全部正常', ...JOINT_OPTIONS], jointDisplay, v => {
    if (v === '全部正常') {
      review.jointFlags = [];
    } else {
      const idx = review.jointFlags.indexOf(v);
      if (idx >= 0) review.jointFlags.splice(idx, 1);
      else review.jointFlags.push(v);
    }
    renderChoiceRows();
  });
}

function renderStep1(skipNote) {
  $('review-step-1').classList.remove('hidden');
  $('review-step-2').classList.add('hidden');
  const ctx = review.ctx || {};
  $('review-summary').textContent = `已完成 ${ctx.workoutCode || ''}（用时 ${formatSec(ctx.durationSec || 0)}）。10 秒点选你的身体反馈，生成下次调参建议。`;
  renderRpeGrid();
  renderChoiceRows();
  $('review-note').value = review.note || '';
}

export function openReview(ctx, options) {
  review.ctx = Object.assign({}, ctx, options && options.onDone ? { onDone: options.onDone } : {});
  review.srpe = 7;
  review.breathing = BREATHING_OPTIONS[0];
  review.muscleFeel = MUSCLE_OPTIONS[2];
  review.neuralEnergy = NEURAL_OPTIONS[1];
  review.jointFlags = [];
  review.note = '';
  review.proposal = null;
  review.checked = [];
  review.busy = false;
  renderStep1();
  $('modal-review').classList.remove('hidden');
}

/* ------------------------------ 离线规则引擎 ------------------------------ */
function localRuleEngine(feedback, plan, workoutId) {
  const workout = (plan.workouts || []).find(w => w.id === workoutId);
  if (!workout || workout.id === 'REST') {
    return {
      diagnosis: '恢复日仅记录打卡与体感，不调整训练参数。',
      safety_alert: '',
      deload_recommended: false,
      proposed_changes: [],
      offline: true,
      reasoning: ''
    };
  }

  const score = Number(feedback.srpe) || 7;
  const joints = Array.isArray(feedback.jointFlags) ? feedback.jointFlags : [];
  const hasJoint = joints.length > 0;
  const tired = feedback.neuralEnergy === '被掏空恢复慢';

  const logs = loadLogs();
  const prevSameLog = [...logs].reverse().find(l => (l.workoutId || l.dayKey) === workout.id);

  let actionType = 'maintain';
  let diagnosis = '';
  let safetyAlert = '';

  if (hasJoint) {
    actionType = 'safety_reduce';
    safetyAlert = `本次标记了关节不适（${joints.join('、')}）：已禁止相关部位加量，建议替换为关节友好动作或减量；若持续疼痛或伴有刺痛/弹响，请咨询专业医生或物理治疗师（本工具不做医疗诊断）。`;
    diagnosis = '⚠️ 触发安全阀（关节不适）：锁定加量，本次按保护性减量处理并拉长组间休息。';
  } else if (score <= 4) {
    actionType = 'fast_up';
    diagnosis = '体感偏轻（≤4分），刺激不足：下次建议小步快进，提升次数/时长或压缩有氧间歇。';
  } else if (score <= 6) {
    if (prevSameLog && Number(prevSameLog.feedback.srpe) <= 6 && (prevSameLog.feedback.jointFlags || []).length === 0) {
      actionType = 'steady_up';
      diagnosis = `${workout.code} 已连续 2 次体感 ≤6 分，身体完全适应：建议下次稳步进阶。`;
    } else {
      actionType = 'first_easy';
      diagnosis = '首次体感顺手（5–6分）：为防止状态波动误加量，本次暂维持；若下次仍 ≤6 分将自动建议进阶。';
    }
  } else if (score <= 8) {
    actionType = 'maintain';
    diagnosis = '🎯 完美命中 7–8 分最佳增力黄金区：建议保持当前参数，专注动作质量与慢放控制。';
  } else if (score === 9) {
    actionType = 'rest_up';
    diagnosis = '体感 9 分（接近过载）：不砍训练容量，建议下次仅将组间休息拉长 +15 秒让神经充分回血。';
  } else {
    actionType = 'overload_reduce';
    diagnosis = '体感 10 分（明显透支）：建议下次执行保护性减量并拉长组间休息，避免过度训练。';
  }
  if (tired && score >= 9) {
    diagnosis += '（神经精力被掏空恢复慢，优先保证睡眠与恢复）';
  }

  const changes = [];
  (workout.exercises || []).forEach(ex => {
    if (ex.variant === 'mobility') return;
    if (ex.mode === 'reps') {
      if (actionType === 'fast_up' || actionType === 'steady_up') {
        const delta = actionType === 'fast_up' ? 2 : 1;
        const proposed = ex.target + delta;
        const after = ex.cap && proposed > ex.cap ? ex.cap : proposed;
        if (after !== ex.target) {
          changes.push({
            type: 'update_field', workoutId: workout.id, exerciseId: ex.id, exerciseName: ex.name,
            field: 'target', before: ex.target, after,
            reason: ex.cap && proposed > ex.cap ? '接近封顶，先加至封顶值；再轻松请升级动作变式或加负重' : `sRPE ${score} 分，建议渐进加量`
          });
        }
        if (ex.cap && proposed > ex.cap) {
          diagnosis += ' 部分动作已达封顶，建议下次手动升级难度/加负重。';
        }
      } else if (actionType === 'rest_up') {
        const after = Math.min(180, ex.restSec + 15);
        if (after !== ex.restSec) changes.push({
          type: 'update_field', workoutId: workout.id, exerciseId: ex.id, exerciseName: ex.name,
          field: 'restSec', before: ex.restSec, after, reason: '体感接近过载，拉长组间休息'
        });
      } else if (actionType === 'safety_reduce' || actionType === 'overload_reduce') {
        const dec = Math.max(1, Math.round(ex.target * 0.15));
        const after = Math.max(3, ex.target - dec);
        if (after !== ex.target) changes.push({
          type: 'update_field', workoutId: workout.id, exerciseId: ex.id, exerciseName: ex.name,
          field: 'target', before: ex.target, after,
          reason: actionType === 'safety_reduce' ? '安全阀触发，保护性减量' : '体感透支，保护性减量'
        });
      }
    } else if (ex.mode === 'timer' && ex.variant === 'strength') {
      if (actionType === 'fast_up' || actionType === 'steady_up') {
        const delta = actionType === 'fast_up' ? 10 : 5;
        const proposed = ex.target + delta;
        const after = ex.cap && proposed > ex.cap ? ex.cap : proposed;
        if (after !== ex.target) {
          changes.push({
            type: 'update_field', workoutId: workout.id, exerciseId: ex.id, exerciseName: ex.name,
            field: 'target', before: ex.target, after,
            reason: ex.cap && proposed > ex.cap ? '接近封顶，先加至封顶值；再轻松请升级动作变式' : `sRPE ${score} 分，建议渐进加量`
          });
        }
        if (ex.cap && proposed > ex.cap) {
          diagnosis += ' 部分动作已达封顶，建议下次手动升级难度/加负重。';
        }
      } else if (actionType === 'rest_up') {
        const after = Math.min(180, ex.restSec + 15);
        if (after !== ex.restSec) changes.push({
          type: 'update_field', workoutId: workout.id, exerciseId: ex.id, exerciseName: ex.name,
          field: 'restSec', before: ex.restSec, after, reason: '体感接近过载，拉长组间休息'
        });
      } else if (actionType === 'safety_reduce' || actionType === 'overload_reduce') {
        const after = Math.max(15, ex.target - 10);
        if (after !== ex.target) changes.push({
          type: 'update_field', workoutId: workout.id, exerciseId: ex.id, exerciseName: ex.name,
          field: 'target', before: ex.target, after,
          reason: actionType === 'safety_reduce' ? '安全阀触发，保护性减量' : '体感透支，保护性减量'
        });
      }
    } else if (ex.variant === 'cardio') {
      const minRest = ex.minRest || 20;
      if (actionType === 'fast_up' || actionType === 'steady_up') {
        if (ex.restSec > minRest) {
          changes.push({
            type: 'update_field', workoutId: workout.id, exerciseId: ex.id, exerciseName: ex.name,
            field: 'restSec', before: ex.restSec, after: Math.max(minRest, ex.restSec - 5), reason: '有氧间歇恢复能力提升，缩短休息'
          });
        } else if (!ex.cap || ex.sets < ex.cap) {
          changes.push({
            type: 'update_field', workoutId: workout.id, exerciseId: ex.id, exerciseName: ex.name,
            field: 'sets', before: ex.sets, after: ex.sets + 1, reason: '有氧间歇适应良好，增加一组'
          });
        }
      } else if (actionType === 'rest_up') {
        const after = Math.min(90, ex.restSec + 15);
        if (after !== ex.restSec) changes.push({
          type: 'update_field', workoutId: workout.id, exerciseId: ex.id, exerciseName: ex.name,
          field: 'restSec', before: ex.restSec, after, reason: '体感接近过载，拉长间歇'
        });
      } else if (actionType === 'safety_reduce' || actionType === 'overload_reduce') {
        const after = Math.max(4, ex.sets - 1);
        if (after !== ex.sets) changes.push({
          type: 'update_field', workoutId: workout.id, exerciseId: ex.id, exerciseName: ex.name,
          field: 'sets', before: ex.sets, after, reason: '保护性减量，减少间歇组数'
        });
      }
    }
  });

  return {
    diagnosis,
    safety_alert: safetyAlert,
    deload_recommended: hasJoint || score >= 10,
    proposed_changes: changes.slice(0, 3),
    offline: true,
    reasoning: ''
  };
}

/* ------------------------------ AI 结果规范化 ------------------------------ */
function findWorkout(plan, workoutId, fallbackId) {
  const list = plan.workouts || [];
  return list.find(w => w.id === workoutId)
    || list.find(w => w.id === fallbackId)
    || null;
}

function findExercise(workout, exerciseId, exerciseName) {
  if (!workout) return null;
  const exs = workout.exercises || [];
  if (exerciseId) {
    const byId = exs.find(e => e.id === exerciseId);
    if (byId) return byId;
  }
  if (exerciseName) {
    const name = String(exerciseName);
    const byName = exs.find(e => e.name === name)
      || exs.find(e => e.name.includes(name) || name.includes(e.name.split('（')[0]));
    if (byName) return byName;
  }
  return null;
}

function normalizeProposal(data, plan, currentWorkoutId) {
  const d = data && typeof data === 'object' ? data : {};
  const out = {
    diagnosis: String(d.diagnosis || '暂无诊断结论。'),
    safety_alert: String(d.safety_alert || ''),
    deload_recommended: Boolean(d.deload_recommended),
    proposed_changes: [],
    offline: false,
    reasoning: String(d.__reasoning || '')
  };
  const raw = Array.isArray(d.proposed_changes) ? d.proposed_changes : [];
  raw.forEach(ch => {
    if (!ch || typeof ch !== 'object') return;
    const type = ch.type === 'replace_exercise' ? 'replace_exercise' : 'update_field';
    const workout = findWorkout(plan, ch.workoutId, currentWorkoutId);
    if (!workout) return;
    const ex = findExercise(workout, ch.exerciseId, ch.exerciseName);
    if (!ex) return;

    if (type === 'update_field') {
      const field = String(ch.field || '');
      if (!['sets', 'target', 'restSec', 'tempo'].includes(field)) return;
      let after = ch.after;
      if (NUMERIC_FIELDS.includes(field)) {
        after = Number(after);
        if (!Number.isFinite(after)) return;
        after = Math.round(after);
        if (field === 'sets' && after < 1) return;
        if (field === 'target' && after < 0) return;
        if (field === 'restSec' && after < 0) return;
      } else {
        after = String(after == null ? '' : after);
      }
      const before = ex[field];
      if (before === after) return;
      out.proposed_changes.push({
        type: 'update_field',
        workoutId: workout.id,
        exerciseId: ex.id,
        exerciseName: ex.name,
        field,
        before,
        after,
        reason: String(ch.reason || '')
      });
    } else {
      const src = ch.after && typeof ch.after === 'object' ? ch.after : null;
      if (!src) return;
      const newEx = normalizeExercise(Object.assign({ name: ex.name }, src), ex.id);
      newEx.id = ex.id;
      if (newEx.name === ex.name && JSON.stringify(newEx) === JSON.stringify(ex)) return;
      out.proposed_changes.push({
        type: 'replace_exercise',
        workoutId: workout.id,
        exerciseId: ex.id,
        exerciseName: ex.name,
        before: ex.name,
        after: newEx,
        reason: String(ch.reason || '')
      });
    }
  });
  out.proposed_changes = out.proposed_changes.slice(0, 3);
  return out;
}

function summarizeChangeValue(val) {
  if (val && typeof val === 'object') {
    return `${val.name}（${val.mode === 'timer' ? '计时' : '计次'} ${val.target} · ${val.sets}组 · 休${val.restSec}s）`;
  }
  return String(val);
}

function renderChangeCard(ch, i) {
  const checked = review.checked[i] ? ' checked' : '';
  let changeLine = '';
  if (ch.type === 'update_field') {
    changeLine = `${FIELD_LABELS[ch.field] || ch.field}：${escapeHtml(summarizeChangeValue(ch.before))} → <strong>${escapeHtml(summarizeChangeValue(ch.after))}</strong>`;
  } else {
    changeLine = `动作替换：${escapeHtml(ch.before)} → <strong>${escapeHtml(summarizeChangeValue(ch.after))}</strong>`;
  }
  return `
    <div class="diff-item">
      <div class="diff-head">
        <input type="checkbox" class="diff-check" data-chg-idx="${i}"${checked}>
        <div style="flex:1;min-width:0;">
          <div class="diff-name">
            <span>${escapeHtml(ch.exerciseName)}</span>
            <span class="badge badge-neutral">${escapeHtml(ch.workoutId)}</span>
          </div>
          <div class="diff-change">${changeLine}</div>
          ${ch.reason ? `<div class="diff-reason">理由：${escapeHtml(ch.reason)}</div>` : ''}
        </div>
      </div>
    </div>
  `;
}

function renderStep2() {
  $('review-step-1').classList.add('hidden');
  $('review-step-2').classList.remove('hidden');
  const body = $('review-step2-body');
  const p = review.proposal;

  let html = '';
  html += `<div class="review-mode-note${p.offline ? ' offline' : ''}">${p.offline
    ? '当前为离线规则模式：AI 接口未配置、当前离线或调用失败，已回退本地 sRPE 规则引擎'
    : 'AI 教练已完成复盘分析'}</div>`;

  if (p.safety_alert) {
    html += `<div class="review-safety-alert">⚠️ ${escapeHtml(p.safety_alert)}</div>`;
  }
  html += `<div class="review-diagnosis">${escapeHtml(p.diagnosis)}</div>`;
  if (p.deload_recommended) {
    html += `<div class="review-mode-note offline">建议近期安排减载恢复（开启减载模式：组数减半、体感控在 6 分）。</div>`;
  }
  if (p.reasoning) {
    html += `<details class="thinking-block" open>
      <summary>教练思考过程</summary>
      <div class="thinking-content">${escapeHtml(p.reasoning)}</div>
    </details>`;
  }
  const changes = p.proposed_changes || [];
  if (!changes.length) {
    html += '<div class="diff-item" style="text-align:center;color:var(--text-secondary);font-size:13px;">本次无需调整参数，继续保持高质量执行。</div>';
  } else {
    html += changes.map((ch, i) => renderChangeCard(ch, i)).join('');
  }
  body.innerHTML = html;

  const adoptBtn = $('btn-review-adopt');
  const skipBtn = $('btn-review-skip');
  adoptBtn.textContent = changes.length ? '采纳所选并更新下次课表' : '完成并打卡';
  skipBtn.textContent = '仅记录，维持原计划';
}

/* ------------------------------ 提交与落盘 ------------------------------ */
function buildFeedback() {
  return {
    srpe: review.srpe,
    breathing: review.breathing,
    muscleFeel: review.muscleFeel,
    neuralEnergy: review.neuralEnergy,
    jointFlags: review.jointFlags.slice(),
    note: (review.note || '').trim()
  };
}

async function submitReview() {
  if (review.busy) return;
  review.busy = true;
  review.note = $('review-note').value || '';

  const feedback = buildFeedback();
  const plan = loadPlan();
  const workoutId = review.ctx.workoutId;

  $('review-step-1').classList.add('hidden');
  $('review-step-2').classList.remove('hidden');
  $('review-step2-body').innerHTML = '<div class="review-loading">AI 教练正在深度分析（可能需要 1~2 分钟），请稍候…</div>';
  $('btn-review-adopt').disabled = true;
  $('btn-review-skip').disabled = true;

  const offlineProposal = err => {
    const local = localRuleEngine(feedback, plan, workoutId);
    local.reasoning = '';
    return local;
  };

  let proposal;
  const online = (typeof navigator === 'undefined' || navigator.onLine !== false);
  if (isLLMConfigured() && online) {
    try {
      const logs = loadLogs();
      const recentLogs = [...logs].sort((a, b) => (a.timestamp || 0) - (b.timestamp || 0)).slice(-8);
      const res = await callChatJSON({
        scene: 'review',
        messages: buildReviewMessages({
          profile: loadProfile(),
          plan,
          logs: recentLogs,
          feedback,
          workoutId
        })
      });
      const data = Object.assign({}, res.data || {}, { __reasoning: res.reasoning || '' });
      proposal = normalizeProposal(data, plan, workoutId);
    } catch (err) {
      if (err && err.code === 'auth' && err.status === 401 && !isCustomMode()) {
        review.busy = false;
        renderStep1();
        if (deps.showToast) deps.showToast('登录已过期，请重新登录后继续提交（已保留填写内容）');
        return;
      }
      proposal = offlineProposal(err);
    }
  } else {
    proposal = offlineProposal(null);
  }

  review.proposal = proposal;
  review.checked = (proposal.proposed_changes || []).map(() => true);
  review.busy = false;
  renderStep2();
  $('btn-review-adopt').disabled = false;
  $('btn-review-skip').disabled = false;
}

function applySelectedChanges(selected) {
  const plan = loadPlan();
  const applied = [];
  selected.forEach(ch => {
    const workout = (plan.workouts || []).find(w => w.id === ch.workoutId)
      || (plan.workouts || []).find(w => w.id === review.ctx.workoutId);
    if (!workout) return;
    const idx = (workout.exercises || []).findIndex(e => e.id === ch.exerciseId);
    if (idx < 0) return;
    const ex = workout.exercises[idx];

    if (ch.type === 'update_field') {
      const before = ex[ch.field];
      ex[ch.field] = ch.after;
      applied.push({
        type: 'update_field',
        workoutId: workout.id,
        exerciseId: ex.id,
        exerciseName: ex.name,
        field: ch.field,
        before,
        after: ch.after,
        reason: ch.reason || ''
      });
    } else if (ch.type === 'replace_exercise') {
      const beforeName = ex.name;
      const newEx = normalizeExercise(ch.after, ex.id);
      newEx.id = ex.id;
      workout.exercises[idx] = newEx;
      applied.push({
        type: 'replace_exercise',
        workoutId: workout.id,
        exerciseId: ex.id,
        exerciseName: ex.name,
        before: beforeName,
        after: newEx.name,
        afterExercise: newEx,
        reason: ch.reason || ''
      });
    }
  });
  if (applied.length) savePlan(plan);
  return applied;
}

function finalizeReview(adopt) {
  const p = review.proposal;
  if (!p) return;
  const feedback = buildFeedback();

  let selected = [];
  if (adopt) {
    const changes = p.proposed_changes || [];
    selected = changes.filter((ch, i) => review.checked[i] !== false);
  }
  const applied = adopt ? applySelectedChanges(selected) : [];

  if (adopt && p.deload_recommended && deps.setDeloadMode) {
    deps.setDeloadMode(true);
  }

  const status = feedback.jointFlags.length
    ? 'joint'
    : (feedback.neuralEnergy === '被掏空恢复慢' ? 'tired' : 'normal');

  addLog({
    id: Date.now(),
    date: formatDateKey(new Date()),
    timestamp: Date.now(),
    dayKey: review.ctx.workoutId,
    workoutId: review.ctx.workoutId,
    workoutCode: review.ctx.workoutCode,
    durationSec: review.ctx.durationSec,
    durationMin: Math.round((review.ctx.durationSec || 0) / 6) / 10,
    feedback,
    aiDiagnosis: p.diagnosis,
    reasoningSummary: p.reasoning ? String(p.reasoning).slice(0, 1200) : '',
    appliedChanges: applied,
    mode: p.offline ? 'offline_rule' : 'ai',
    deload: review.ctx.deload,
    adopted: applied.length > 0,
    status,
    rpe: feedback.srpe
  });

  $('modal-review').classList.add('hidden');
  if (deps.showToast) {
    deps.showToast(applied.length ? '本次训练已记录，并已更新下次课表' : '本次训练已记录');
  }
  if (typeof review.ctx.onDone === 'function') review.ctx.onDone(applied);
}

export function initReview(dependencies) {
  deps = Object.assign(deps, dependencies || {});

  $('btn-review-submit').addEventListener('click', submitReview);
  $('btn-review-adopt').addEventListener('click', () => finalizeReview(true));
  $('btn-review-skip').addEventListener('click', () => finalizeReview(false));

  $('review-step2-body').addEventListener('change', e => {
    const cb = e.target.closest('input[data-chg-idx]');
    if (!cb) return;
    const idx = Number(cb.dataset.chgIdx);
    review.checked[idx] = cb.checked;
  });
}
