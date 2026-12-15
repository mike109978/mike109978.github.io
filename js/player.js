// @ts-nocheck
/* ==========================================================================
   player.js —— 沉浸式双模式训练播放器
   · 计次 / 计时双模式 · 单侧动作自动双倍时长与中途换边提示
   · Web Audio 提示音 · 中文语音播报 · Wake Lock 防息屏
   · 减载模式（组数减半）· 休间增减 15s / 计时 +10s / 上一步下一步
   ========================================================================== */

import {
  loadPlan, loadSettings, saveSettings, clone, formatSec, isTimerExercise,
  effectiveDuration, targetLabel, modeLabel, cueText
} from './storage.js?v=20261215f';

const RING_CIRC = 2 * Math.PI * 106;

const player = {
  active: false,
  workoutId: '',
  workoutCode: '',
  exercises: [],
  deload: false,
  exIndex: 0,
  setIndex: 1,
  phase: 'prep',
  timeLeft: 0,
  totalTime: 0,
  elapsedWork: 0,
  paused: false,
  sideSwitched: true,
  intervalId: null,
  sessionStartMs: 0,
  wakeLock: null
};

let deps = {
  onFinish: null,
  onExit: null,
  confirm: null,
  showToast: null
};

/* ------------------------------ 音频与语音 ------------------------------ */
let audioCtx = null;

function unlockAudio() {
  try {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return;
    if (!audioCtx) audioCtx = new AC();
    if (audioCtx.state === 'suspended') audioCtx.resume();
  } catch (e) {}
}

function playBeep(freq, durMs, delayMs) {
  if (!loadSettings().sound || !audioCtx) return;
  try {
    const t = audioCtx.currentTime + (delayMs || 0) / 1000;
    const osc = audioCtx.createOscillator();
    const gain = audioCtx.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(freq, t);
    gain.gain.setValueAtTime(0.001, t);
    gain.gain.exponentialRampToValueAtTime(0.22, t + 0.015);
    gain.gain.exponentialRampToValueAtTime(0.001, t + durMs / 1000);
    osc.connect(gain);
    gain.connect(audioCtx.destination);
    osc.start(t);
    osc.stop(t + durMs / 1000 + 0.02);
  } catch (e) {}
}

function playTick() { playBeep(880, 100, 0); }
function playChime() { playBeep(660, 120, 0); playBeep(990, 200, 130); }
function playFanfare() { playBeep(523.25, 130, 0); playBeep(659.25, 130, 140); playBeep(783.99, 260, 280); }

function speak(text) {
  if (!loadSettings().voice || !('speechSynthesis' in window)) return;
  try {
    window.speechSynthesis.cancel();
    const u = new SpeechSynthesisUtterance(text);
    u.lang = 'zh-CN';
    u.rate = 1.05;
    window.speechSynthesis.speak(u);
  } catch (e) {}
}

async function requestWakeLock() {
  if (!('wakeLock' in navigator)) return;
  try { player.wakeLock = await navigator.wakeLock.request('screen'); } catch (e) {}
}

async function releaseWakeLock() {
  if (player.wakeLock) {
    try { await player.wakeLock.release(); } catch (e) {}
    player.wakeLock = null;
  }
}

function updateAudioButtons() {
  const s = loadSettings();
  document.getElementById('btn-sound').classList.toggle('active', s.sound);
  document.getElementById('btn-voice').classList.toggle('active', s.voice);
}

/* ------------------------------ 播放控制 ------------------------------ */
function clearTimer() {
  if (player.intervalId) {
    clearInterval(player.intervalId);
    player.intervalId = null;
  }
}

function playerCue(ex, fallback) {
  const parts = [];
  if (ex.tempo) parts.push(`节奏：${ex.tempo}`);
  parts.push(cueText(ex, fallback));
  return parts.join('　｜　');
}

function enterSet() {
  clearTimer();
  const ex = player.exercises[player.exIndex];
  player.paused = false;

  if (isTimerExercise(ex)) {
    player.phase = 'prep';
    player.timeLeft = 5;
    player.totalTime = 5;
    renderPlayer();
    speak(`准备，${ex.name.split('（')[0]}，第${player.setIndex}组`);
    startLoop();
  } else {
    player.phase = 'work';
    player.elapsedWork = 0;
    renderPlayer();
    playChime();
    speak(`开始，${ex.name.split('（')[0]}，第${player.setIndex}组，目标${ex.target}次`);
    startLoop();
  }
}

function enterTimerWork() {
  clearTimer();
  const ex = player.exercises[player.exIndex];
  player.phase = 'work';
  player.timeLeft = effectiveDuration(ex);
  player.totalTime = player.timeLeft;
  player.sideSwitched = !ex.perSide;
  player.paused = false;
  renderPlayer();
  playChime();
  speak(ex.perSide ? '开始，先做第一侧' : '开始');
  startLoop();
}

function finishSet() {
  clearTimer();
  const ex = player.exercises[player.exIndex];
  const isLastSet = player.setIndex >= ex.sets;
  const isLastEx = player.exIndex >= player.exercises.length - 1;

  if (isLastSet && isLastEx) {
    finishWorkoutSession();
    return;
  }

  const restSec = Math.max(0, Number(ex.restSec) || 0);
  if (restSec > 0) {
    player.phase = 'rest';
    player.timeLeft = restSec;
    player.totalTime = restSec;
    player.paused = false;
    renderPlayer();
    playChime();
    const next = getNextPreview();
    speak(`休息${restSec}秒，接下来${next.spoken}`);
    startLoop();
  } else {
    advanceStep();
  }
}

function advanceStep() {
  const ex = player.exercises[player.exIndex];
  if (player.setIndex < ex.sets) {
    player.setIndex++;
    enterSet();
  } else if (player.exIndex < player.exercises.length - 1) {
    player.exIndex++;
    player.setIndex = 1;
    enterSet();
  } else {
    finishWorkoutSession();
  }
}

function prevStep() {
  clearTimer();
  if (player.phase === 'rest') {
    enterSet();
    return;
  }
  if (player.setIndex > 1) {
    player.setIndex--;
    enterSet();
  } else if (player.exIndex > 0) {
    player.exIndex--;
    player.setIndex = player.exercises[player.exIndex].sets;
    enterSet();
  } else {
    enterSet();
  }
}

function getNextPreview() {
  const ex = player.exercises[player.exIndex];
  if (player.setIndex < ex.sets) {
    return {
      name: `${ex.name}（第 ${player.setIndex + 1}/${ex.sets} 组）`,
      sub: isTimerExercise(ex)
        ? `计时 ${ex.perSide ? `每侧${ex.target}秒（共${ex.target * 2}秒）` : `${ex.target} 秒`}`
        : `目标 ${ex.perSide ? `每侧${ex.target} 次` : `${ex.target} 次`}`,
      spoken: `${ex.name.split('（')[0]}第${player.setIndex + 1}组`
    };
  }
  const nx = player.exercises[player.exIndex + 1];
  if (nx) {
    return {
      name: `下一动作：${nx.name}`,
      sub: `${nx.sets} 组 · ${targetLabel(nx)}`,
      spoken: `下一个动作${nx.name.split('（')[0]}`
    };
  }
  return { name: '即将完成训练', sub: '', spoken: '即将完成' };
}

function startLoop() {
  clearTimer();
  player.intervalId = setInterval(() => {
    if (player.paused) return;
    const ex = player.exercises[player.exIndex];

    if (player.phase === 'work' && !isTimerExercise(ex)) {
      player.elapsedWork++;
      document.getElementById('player-reps-elapsed').textContent = `本组已用时 ${formatSec(player.elapsedWork)}`;
      return;
    }

    player.timeLeft--;
    if (player.phase === 'work' && isTimerExercise(ex) && ex.perSide && !player.sideSwitched
      && player.timeLeft <= (Number(ex.target) || 0)) {
      player.sideSwitched = true;
      playChime();
      speak('换边');
      if (deps.showToast) deps.showToast('换边：另一侧开始');
    }
    if (player.timeLeft > 0 && player.timeLeft <= 3) playTick();

    if (player.timeLeft <= 0) {
      if (player.phase === 'prep') enterTimerWork();
      else if (player.phase === 'work') finishSet();
      else if (player.phase === 'rest') advanceStep();
    } else {
      updateRing();
    }
  }, 1000);
}

function updateRing() {
  const digits = document.getElementById('player-digits');
  const fg = document.getElementById('player-ring-fg');
  digits.textContent = player.phase === 'prep' ? String(player.timeLeft) : formatSec(player.timeLeft);
  const ratio = player.totalTime > 0 ? Math.max(0, player.timeLeft / player.totalTime) : 0;
  fg.style.strokeDasharray = RING_CIRC;
  fg.style.strokeDashoffset = RING_CIRC * (1 - ratio);
}

function renderPlayer() {
  const ex = player.exercises[player.exIndex];
  let totalSets = 0, doneSets = 0;
  player.exercises.forEach((item, i) => {
    totalSets += item.sets;
    if (i < player.exIndex) doneSets += item.sets;
    else if (i === player.exIndex) doneSets += (player.setIndex - 1) + (player.phase === 'rest' ? 1 : 0);
  });

  const pct = totalSets > 0 ? Math.min(100, (doneSets / totalSets) * 100) : 0;
  const fill = document.getElementById('player-progress-fill');
  fill.style.width = `${pct}%`;

  document.getElementById('player-ex-idx').textContent = `动作 ${player.exIndex + 1} / ${player.exercises.length}`;
  document.getElementById('player-set-idx').textContent = `第 ${player.setIndex} / ${ex.sets} 组`;

  const phaseBadge = document.getElementById('player-phase-badge');
  const lvBadge = document.getElementById('player-lv-badge');
  const nameEl = document.getElementById('player-ex-name');
  const ringWrap = document.getElementById('player-ring-wrap');
  const repsWrap = document.getElementById('player-reps-wrap');
  const cueBox = document.getElementById('player-cue-box');
  const nextBox = document.getElementById('player-next-box');
  const ringFg = document.getElementById('player-ring-fg');

  lvBadge.textContent = `Lv.${ex.level || 1}`;
  lvBadge.classList.toggle('hidden', ex.variant === 'mobility');

  ['ctrl-reps', 'ctrl-prep', 'ctrl-timer', 'ctrl-rest'].forEach(id => {
    document.getElementById(id).classList.add('hidden');
  });

  if (player.phase === 'prep') {
    phaseBadge.textContent = '准备就位';
    phaseBadge.className = 'badge badge-amber';
    fill.style.backgroundColor = 'var(--amber)';
    ringFg.style.stroke = 'var(--amber)';
    nameEl.textContent = ex.name;
    ringWrap.classList.remove('hidden');
    repsWrap.classList.add('hidden');
    cueBox.classList.remove('hidden');
    nextBox.classList.add('hidden');
    cueBox.textContent = playerCue(ex, '调整呼吸与姿态，准备开始。');
    document.getElementById('ctrl-prep').classList.remove('hidden');
    updateRing();
  } else if (player.phase === 'work') {
    phaseBadge.textContent = modeLabel(ex);
    phaseBadge.className = 'badge badge-emerald';
    fill.style.backgroundColor = 'var(--emerald)';
    ringFg.style.stroke = 'var(--emerald)';
    nameEl.textContent = ex.name;
    cueBox.classList.remove('hidden');
    nextBox.classList.add('hidden');
    cueBox.textContent = playerCue(ex, '专注动作控制与节奏。');

    if (isTimerExercise(ex)) {
      ringWrap.classList.remove('hidden');
      repsWrap.classList.add('hidden');
      document.getElementById('ctrl-timer').classList.remove('hidden');
      document.getElementById('btn-timer-pause').textContent = player.paused ? '继续' : '暂停';
      updateRing();
    } else {
      ringWrap.classList.add('hidden');
      repsWrap.classList.remove('hidden');
      document.getElementById('player-reps-val').textContent = `${ex.perSide ? `每侧${ex.target}` : `${ex.target}`} 次`;
      document.getElementById('player-reps-elapsed').textContent = `本组已用时 ${formatSec(player.elapsedWork)}`;
      const isLast = player.setIndex >= ex.sets && player.exIndex >= player.exercises.length - 1;
      document.getElementById('btn-reps-done').textContent = isLast ? '完成最后一组 · 进入打分' : '完成本组，进入休息';
      document.getElementById('ctrl-reps').classList.remove('hidden');
    }
  } else if (player.phase === 'rest') {
    phaseBadge.textContent = '组间休息';
    phaseBadge.className = 'badge badge-sky';
    fill.style.backgroundColor = 'var(--sky)';
    ringFg.style.stroke = 'var(--sky)';
    nameEl.textContent = '放松回血';
    ringWrap.classList.remove('hidden');
    repsWrap.classList.add('hidden');
    cueBox.classList.add('hidden');
    nextBox.classList.remove('hidden');
    const nx = getNextPreview();
    document.getElementById('player-next-name').textContent = nx.name;
    document.getElementById('player-next-sub').textContent = nx.sub;
    document.getElementById('ctrl-rest').classList.remove('hidden');
    updateRing();
  }
}

function exitPlayerOnly() {
  clearTimer();
  player.active = false;
  releaseWakeLock();
  if ('speechSynthesis' in window) { try { window.speechSynthesis.cancel(); } catch (e) {} }
  document.getElementById('view-player').classList.add('hidden');
}

function finishWorkoutSession() {
  const durSec = Math.max(1, Math.round((Date.now() - player.sessionStartMs) / 1000));
  const info = {
    workoutId: player.workoutId,
    workoutCode: player.workoutCode,
    durationSec: durSec,
    deload: player.deload
  };
  exitPlayerOnly();
  playFanfare();
  speak('训练完成，请填写练后反馈');
  if (deps.onFinish) deps.onFinish(info);
}

/* ------------------------------ 对外接口 ------------------------------ */
export function startWorkout(workoutId, options) {
  const plan = loadPlan();
  const w = (plan.workouts || []).find(item => item.id === workoutId);
  if (!w || !w.exercises || !w.exercises.length) {
    if (deps.showToast) deps.showToast('当前课表为空，请先在设置中添加动作');
    return;
  }
  const deloadMode = Boolean(options && options.deload);

  unlockAudio();
  requestWakeLock();

  // 减载模式：力量动作（非有氧/非柔韧）组数减半，至少 2 组
  const runExercises = clone(w.exercises).map(ex => {
    if (deloadMode && ex.variant !== 'cardio' && ex.variant !== 'mobility') {
      ex.sets = Math.max(2, Math.floor((Number(ex.sets) || 2) / 2));
    }
    return ex;
  });

  player.active = true;
  player.workoutId = w.id;
  player.workoutCode = w.code;
  player.exercises = runExercises;
  player.deload = deloadMode;
  player.exIndex = 0;
  player.setIndex = 1;
  player.paused = false;
  player.sessionStartMs = Date.now();

  document.getElementById('view-player').classList.remove('hidden');
  document.getElementById('player-deload-badge').classList.toggle('hidden', !player.deload);
  updateAudioButtons();

  enterSet();
}

export function initPlayer(dependencies) {
  deps = Object.assign(deps, dependencies || {});

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && player.active) requestWakeLock();
  });

  document.getElementById('btn-sound').addEventListener('click', () => {
    const s = loadSettings();
    s.sound = !s.sound;
    saveSettings(s);
    updateAudioButtons();
    if (deps.showToast) deps.showToast(s.sound ? '提示音已开启' : '提示音已关闭');
  });

  document.getElementById('btn-voice').addEventListener('click', () => {
    const s = loadSettings();
    s.voice = !s.voice;
    saveSettings(s);
    updateAudioButtons();
    if (deps.showToast) deps.showToast(s.voice ? '语音播报已开启' : '语音播报已关闭');
  });

  document.getElementById('btn-exit-player').addEventListener('click', () => {
    const doExit = () => {
      exitPlayerOnly();
      if (deps.onExit) deps.onExit();
    };
    if (deps.confirm) {
      deps.confirm('退出本次训练？', '直接退出不会记录打卡；如需记录请点击“提前结束并打分”。', doExit);
    } else {
      doExit();
    }
  });

  document.getElementById('btn-reps-done').addEventListener('click', finishSet);
  document.getElementById('btn-prep-skip').addEventListener('click', enterTimerWork);
  document.getElementById('btn-timer-skip').addEventListener('click', finishSet);
  document.getElementById('btn-timer-pause').addEventListener('click', () => {
    player.paused = !player.paused;
    document.getElementById('btn-timer-pause').textContent = player.paused ? '继续' : '暂停';
  });
  document.getElementById('btn-timer-add10').addEventListener('click', () => {
    player.timeLeft += 10;
    player.totalTime += 10;
    updateRing();
  });
  document.getElementById('btn-rest-sub15').addEventListener('click', () => {
    player.timeLeft = Math.max(1, player.timeLeft - 15);
    updateRing();
  });
  document.getElementById('btn-rest-add15').addEventListener('click', () => {
    player.timeLeft += 15;
    player.totalTime += 15;
    updateRing();
  });
  document.getElementById('btn-rest-skip').addEventListener('click', advanceStep);
  document.getElementById('btn-step-prev').addEventListener('click', prevStep);
  document.getElementById('btn-step-next').addEventListener('click', () => {
    if (player.phase === 'prep') enterTimerWork();
    else if (player.phase === 'work') finishSet();
    else advanceStep();
  });
  document.getElementById('btn-finish-early').addEventListener('click', () => {
    if (deps.confirm) {
      deps.confirm('提前结束并打分？', '将立即结束当前训练并进入练后反馈页。', finishWorkoutSession);
    } else {
      finishWorkoutSession();
    }
  });
}

export function isPlayerActive() {
  return player.active;
}
